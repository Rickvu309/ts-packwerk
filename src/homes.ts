import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import YAML from "yaml"
import type { Finding } from "./rules.ts"
import type { TodoEntry } from "./todo.ts"
import { trackedFiles } from "./tracked.ts"
import { packOf, type Pack, type Workspace } from "./workspace.ts"

export const homesFile = "packwerk_todo.yml"

const folderOf = (file: string): string => path.posix.dirname(file)

const sharedDepth = (left: string, right: string): number => {
  const a = left.split("/")
  const b = right.split("/")
  let depth = 0
  while (depth < a.length && depth < b.length && a[depth] === b[depth]) depth += 1
  return depth
}

const nearestPack = (packs: readonly Pack[], folder: string): string | undefined => {
  if (folder === ".") return undefined
  let best: { name: string; depth: number } | undefined
  for (const pack of packs) {
    if (pack.name === ".") continue
    const depth = sharedDepth(pack.name, folder)
    if (depth === 0) continue
    const better =
      best === undefined ||
      depth > best.depth ||
      (depth === best.depth && (pack.name.length < best.name.length || (pack.name.length === best.name.length && pack.name < best.name)))
    if (better) best = { name: pack.name, depth }
  }
  return best?.name
}

const packageRoot = (root: string, folder: string): string | undefined => {
  for (let at = folder; at !== "."; at = folderOf(at)) if (existsSync(path.join(root, at, "package.json"))) return at
  return undefined
}

const rootPlace = "it sits at the repository root, which only a root pack.yml would hold"

export const placeFor = (root: string, packs: readonly Pack[], folder: string): string => {
  if (folder === ".") return rootPlace
  const pack = nearestPack(packs, folder)
  const owner = packageRoot(root, folder)
  const fresh = owner === undefined ? `add a pack.yml to ${folder.split("/")[0] ?? folder}` : `add a pack.yml to ${owner}, its package root`
  return pack === undefined ? fresh : `move it into ${pack}, the nearest pack, or ${fresh}`
}

export const homeless = (root: string, packs: readonly Pack[]): string[] =>
  trackedFiles(root).filter((file) => file !== homesFile && packOf(packs, file) === undefined)

export const homeFindings = (workspace: Workspace): Finding[] => {
  if (!workspace.config.homes) return []
  const places = new Map<string, string>()
  return homeless(workspace.root, workspace.packs).map((file) => {
    const folder = folderOf(file)
    const place = places.get(folder) ?? placeFor(workspace.root, workspace.packs, folder)
    places.set(folder, place)
    return {
      rule: "home",
      file,
      line: 0,
      column: 0,
      fromPack: "",
      toPack: "",
      target: "",
      message: `${file} is in no pack; ${place}; ${place === rootPlace ? "record it with ts-packwerk update-todo --all" : `run ts-packwerk where ${file}`}`,
    }
  })
}

const unreadable = (problem: string): string => `${homesFile} ${problem}; fix it by hand, then run ts-packwerk check`

export const readHomes = (root: string): TodoEntry[] | string => {
  const file = path.join(root, homesFile)
  if (!existsSync(file)) return []
  let parsed: unknown
  try {
    parsed = YAML.parse(readFileSync(file, "utf8")) ?? {}
  } catch (error) {
    return unreadable(`is not valid YAML: ${(error instanceof Error ? error.message : String(error)).split("\n")[0] ?? ""}`)
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return unreadable("must hold a mapping with homeless")
  const extra = Object.keys(parsed).find((key) => key !== "homeless")
  if (extra !== undefined) return unreadable(`${extra} is not a setting; it holds only homeless`)
  const listed = (parsed as { homeless?: unknown }).homeless ?? []
  if (!Array.isArray(listed) || !listed.every((item) => typeof item === "string"))
    return unreadable("homeless must be a list of file paths")
  return listed.map((item: string) => ({ rule: "home", file: item, toPack: "", target: "" }))
}

export const writeHomes = (root: string, found: readonly Finding[]): number => {
  const files = [...new Set(found.filter((finding) => finding.rule === "home").map((finding) => finding.file))].sort()
  const file = path.join(root, homesFile)
  if (files.length === 0) {
    if (existsSync(file)) rmSync(file)
    return 0
  }
  writeFileSync(file, YAML.stringify({ homeless: files }, { lineWidth: 0 }))
  return files.length
}

export const staleHome = (workspace: Workspace, file: string): string => {
  const pack = packOf(workspace.packs, file)
  const where = pack !== undefined && existsSync(path.join(workspace.root, file)) ? `it is in ${pack.name} now` : "it is gone"
  return `${file}  stale  ${homesFile} lists it as homeless, but ${where}; run ts-packwerk update-todo`
}
