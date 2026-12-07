import { existsSync, lstatSync, readdirSync } from "node:fs"
import path from "node:path"
import { git, GitError } from "./git.ts"
import { posix, skipDirectory } from "./manifests.ts"

const succeeds = (root: string, args: readonly string[]): boolean => {
  try {
    git(root, args)
    return true
  } catch (error) {
    if (error instanceof GitError) return false
    throw error
  }
}

const inGit = (root: string): boolean => succeeds(root, ["rev-parse", "--show-toplevel"])

const ignored = (root: string): boolean => succeeds(root, ["check-ignore", "-q", "."])

const present = (file: string): boolean => {
  try {
    lstatSync(file)
    return true
  } catch {
    return false
  }
}

const fromGit = (root: string): string[] =>
  git(root, ["ls-files", "-co", "--exclude-standard", "-z"])
    .split("\0")
    .filter((file) => file !== "" && !file.endsWith("/") && present(path.join(root, file)))

const fromDisk = (root: string, folder = root): string[] =>
  readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(folder, entry.name)
    if (entry.isDirectory())
      return skipDirectory(entry.name) || existsSync(path.join(full, ".git")) ? [] : fromDisk(root, full)
    return entry.isFile() || entry.isSymbolicLink() ? [posix(path.relative(root, full))] : []
  })

type Listing = { readonly files: readonly string[]; readonly fromGit: boolean }

const known = new Map<string, Listing>()

const readListing = (root: string): Listing => {
  const fromGitHere = inGit(root) && !ignored(root)
  const listing = { files: [...new Set((fromGitHere ? fromGit(root) : fromDisk(root)).map(posix))].sort(), fromGit: fromGitHere }
  known.set(root, listing)
  return listing
}

export const listing = (root: string): Listing => known.get(root) ?? readListing(root)

export const trackedFiles = (root: string): readonly string[] => listing(root).files

export const forgetTracked = (): void => known.clear()
