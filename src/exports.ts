import { readFileSync } from "node:fs"
import path from "node:path"
import { parseFile } from "./parsed.ts"
import type { Reference, Target, Workspace } from "./workspace.ts"

type Entry =
  | {
      readonly kind: "name"
      readonly name: string
      readonly specifier: string | undefined
      readonly imported: string | undefined
      readonly type: boolean
    }
  | { readonly kind: "star"; readonly specifier: string }

export type Exported = { readonly name: string; readonly from: string; readonly type: boolean }

export type Unread = { readonly file: string; readonly specifier: string }

export type Exports = { readonly names: readonly Exported[]; readonly unread: readonly Unread[] }

export type Hop = { readonly file: string; readonly name: string }

type Specifier = { readonly exportKind?: string; readonly exported: { readonly start: number } }

type Statement = { readonly type: string; readonly exportKind?: string; readonly specifiers?: readonly Specifier[] }

const markedTypes = (body: readonly Statement[]): Set<number> =>
  new Set(
    body.flatMap((node) =>
      node.type === "ExportNamedDeclaration"
        ? (node.specifiers ?? [])
            .filter((specifier) => node.exportKind === "type" || specifier.exportKind === "type")
            .map((specifier) => specifier.exported.start)
        : [],
    ),
  )

const typeMarks = /export\s+type\s*\{|export\s*\{[^}]*\btype\s/

const entriesIn = (root: string, file: string): Entry[] => {
  const source = readFileSync(path.join(root, file), "utf8")
  const parsed = parseFile(file, source)
  const marked = typeMarks.test(source) ? markedTypes(parsed.program.body as unknown as Statement[]) : new Set<number>()
  return parsed.module.staticExports.flatMap((item) =>
    item.entries.flatMap((entry): Entry[] => {
      const specifier = entry.moduleRequest?.value
      const name = entry.exportName.kind === "Default" ? "default" : entry.exportName.name
      if (name === null || name === undefined) return specifier === undefined ? [] : [{ kind: "star", specifier }]
      const imported = entry.importName.kind === "Name" ? (entry.importName.name ?? undefined) : undefined
      const type = entry.isType || (entry.exportName.start !== null && marked.has(entry.exportName.start))
      return [{ kind: "name", name, specifier, imported, type }]
    }),
  )
}

export const exportWalker = (workspace: Workspace) => {
  const reexports = new Map<string, Reference[]>()
  for (const reference of workspace.references) {
    if (!reference.reexport) continue
    const listed = reexports.get(reference.file)
    if (listed === undefined) reexports.set(reference.file, [reference])
    else listed.push(reference)
  }
  const tables = new Map<string, Entry[]>()
  const entriesOf = (file: string): Entry[] => {
    const found = tables.get(file) ?? entriesIn(workspace.root, file)
    tables.set(file, found)
    return found
  }
  const targetOf = (file: string, specifier: string): Target | undefined =>
    reexports.get(file)?.find((item) => item.specifier === specifier)?.target
  const fileOf = (file: string, specifier: string): string | undefined => {
    const target = targetOf(file, specifier)
    return target?.kind === "file" ? target.file : undefined
  }

  const walk = (file: string, seen: Set<string>, names: Exported[], unread: Unread[], star: boolean): void => {
    if (seen.has(file)) return
    seen.add(file)
    for (const entry of entriesOf(file)) {
      if (entry.kind === "name") {
        if (star && entry.name === "default") continue
        const from = entry.specifier === undefined ? file : (fileOf(file, entry.specifier) ?? entry.specifier)
        names.push({ name: entry.name, from, type: entry.type })
        continue
      }
      const target = fileOf(file, entry.specifier)
      if (target === undefined) unread.push({ file, specifier: entry.specifier })
      else walk(target, seen, names, unread, true)
    }
  }
  const cache = new Map<string, Exports>()
  const exportsOf = (file: string): Exports => {
    const cached = cache.get(file)
    if (cached !== undefined) return cached
    const names: Exported[] = []
    const unread: Unread[] = []
    walk(file, new Set(), names, unread, false)
    const merged = new Map<string, Exported>()
    for (const item of names) {
      const held = merged.get(item.name)
      merged.set(item.name, held === undefined ? item : { ...held, type: held.type && item.type })
    }
    const found = { names: [...merged.values()], unread }
    cache.set(file, found)
    return found
  }

  const chainFrom = (file: string, name: string, seen: Set<string>, sure: boolean): Hop[] | undefined => {
    const here = { file, name }
    if (sure && !reexports.has(file)) return [here]
    const key = `${file}#${name}`
    if (seen.has(key)) return undefined
    seen.add(key)
    const entries = entriesOf(file)
    const named = entries.find((entry) => entry.kind === "name" && entry.name === name)
    if (named?.kind === "name") {
      const target =
        named.specifier === undefined || named.imported === undefined ? undefined : fileOf(file, named.specifier)
      const rest = target === undefined ? undefined : chainFrom(target, named.imported ?? name, seen, true)
      return rest === undefined ? [here] : [here, ...rest]
    }
    for (const entry of entries) {
      if (entry.kind !== "star") continue
      const target = fileOf(file, entry.specifier)
      const rest = target === undefined ? undefined : chainFrom(target, name, seen, false)
      if (rest !== undefined) return [here, ...rest]
    }
    return sure ? [here] : undefined
  }
  const chain = (file: string, name: string): Hop[] => chainFrom(file, name, new Set(), true) ?? []

  return { exportsOf, chain }
}

export type ExportWalker = ReturnType<typeof exportWalker>
