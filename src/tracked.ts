import { existsSync, lstatSync, readdirSync } from "node:fs"
import path from "node:path"
import { git, GitError } from "./git.ts"
import { posix, skipDirectory } from "./manifests.ts"

const known = new Map<string, readonly string[]>()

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

export const trackedFiles = (root: string): readonly string[] => {
  const found = known.get(root)
  if (found !== undefined) return found
  const files = [...new Set((inGit(root) && !ignored(root) ? fromGit(root) : fromDisk(root)).map(posix))].sort()
  known.set(root, files)
  return files
}

export const forgetTracked = (): void => known.clear()
