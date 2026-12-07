import type { StaticExportEntry, StaticImport } from "oxc-parser"

export const everyName = "*"

export const everyValue = "*value"

export const namesRead = (names: readonly string[], exported: readonly { name: string; type: boolean }[]): string[] => {
  if (names.includes(everyName)) return exported.map((item) => item.name)
  if (!names.includes(everyValue)) return [...names]
  return [...new Set([...names.filter((name) => name !== everyValue), ...exported.filter((item) => !item.type).map((item) => item.name)])]
}

const escaped = (text: string): string => text.replace(/[$]/g, "\\$&")

const identifierStarts = (program: unknown, local: string): Set<number> => {
  const starts = new Set<number>()
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (typeof value !== "object" || value === null) return
    const node = value as { type?: unknown; name?: unknown; start?: unknown; [key: string]: unknown }
    if (node.type === "Identifier" && node.name === local && typeof node.start === "number") starts.add(node.start)
    for (const key in node) if (key !== "type") visit(node[key])
  }
  visit(program)
  return starts
}

export const memberReads = (source: string, local: string, program: () => unknown): string[] => {
  const uses = new RegExp(
    `(?<![\\w$"'\`/@-])(?<![^.]\\.)(?<!\\*\\s*as\\s+)${escaped(local)}(?![\\w$])(?:\\s*\\??\\.\\s*([A-Za-z_$][\\w$]*))?`,
    "g",
  )
  const names = new Set<string>()
  let identifiers: Set<number> | undefined
  for (const match of source.matchAll(uses)) {
    const name = match[1]
    if (name !== undefined) {
      names.add(name)
      continue
    }
    if (names.has(everyValue) || binds(source, match.index, match.index + match[0].length)) continue
    identifiers ??= identifierStarts(program(), local)
    if (identifiers.has(match.index)) names.add(everyValue)
  }
  return [...names]
}

const binds = (source: string, start: number, end: number): boolean => {
  const after = source.slice(end, end + 8)
  if (/^\s*=(?!=)/.test(after)) return true
  return /^\s*\??:/.test(after) && !/[?:]\s*$/.test(source.slice(Math.max(0, start - 8), start))
}

export const importedNames = (
  item: StaticImport,
  source: string,
  exportedLocals: ReadonlySet<string>,
  program: () => unknown,
): string[] => [
  ...new Set(
    item.entries.flatMap((entry) => {
      if (entry.importName.kind === "Default") return ["default"]
      if (entry.importName.kind === "NamespaceObject")
        return exportedLocals.has(entry.localName.value) ? [everyName] : memberReads(source, entry.localName.value, program)
      return entry.importName.name === null ? [] : [entry.importName.name]
    }),
  ),
]

export const reexportedNames = (entries: readonly StaticExportEntry[]): string[] => [
  ...new Set(
    entries.map((entry) =>
      entry.importName.kind === "Name" && entry.importName.name !== null ? entry.importName.name : everyName,
    ),
  ),
]
