import { placeholdersOf } from "./placeholders.ts"

export type Named = { readonly imported: string; readonly exported: string }

export type DoorSource = { readonly source: string; readonly names: "all" | readonly Named[] }

export type Door = { readonly file: string; readonly sources: readonly DoorSource[] }

export type List = { readonly file: string; readonly name: string; readonly items: string; readonly export: string }

export type ImportExtension = "js" | "ts" | "none"

export const importExtensions: readonly ImportExtension[] = ["js", "ts", "none"]

const identifier = "[A-Za-z_$][\\w$]*"

const namedPattern = new RegExp(`^(${identifier})(?:\\s+as\\s+(${identifier}))?$`)

export const isGlob = (text: string): boolean => /[*?{[]/.test(text)

const isMapping = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const namedOf = (text: string): Named | undefined => {
  const found = namedPattern.exec(text.trim())
  if (found === null) return undefined
  const imported = found[1] ?? ""
  return { imported, exported: found[2] ?? imported }
}

export const namedText = (item: Named): string =>
  item.imported === item.exported ? item.imported : `${item.imported} as ${item.exported}`

export const readDoors = (raw: unknown, where: string, rooted: (entry: string) => string, problems: string[]): Door[] => {
  if (raw === undefined) return []
  if (!isMapping(raw)) {
    problems.push(`${where} door must map each door file to its sources, as in door: { src/index.ts: { src/a.ts: all } }; then run ts-packwerk check`)
    return []
  }
  return Object.entries(raw).map(([file, sources]) => {
    const at = `${where} door.${file}`
    if (!isMapping(sources)) {
      problems.push(`${at} must map each source file to a list of names or all; then run ts-packwerk check`)
      return { file: rooted(file), sources: [] }
    }
    const read = Object.entries(sources).flatMap(([source, names]): DoorSource[] => {
      if (names === "all") return [{ source: rooted(source), names: "all" }]
      if (isGlob(source)) {
        problems.push(`${at}.${source} is a glob, which takes all, not a list of names; write all; then run ts-packwerk check`)
        return []
      }
      const listed = Array.isArray(names) ? names.map((name) => (typeof name === "string" ? namedOf(name) : undefined)) : []
      if (!Array.isArray(names) || listed.some((item) => item === undefined)) {
        problems.push(`${at}.${source} must be all or a list of names, each "name" or "name as alias"; then run ts-packwerk check`)
        return []
      }
      return [{ source: rooted(source), names: listed.filter((item) => item !== undefined) }]
    })
    return { file: rooted(file), sources: read }
  })
}

const listProblems = (file: string, raw: Record<string, unknown>, at: string): string[] => {
  const { name, items } = raw
  const exported = raw.export
  if (typeof name !== "string" || typeof items !== "string" || typeof exported !== "string")
    return [`${at} needs name, items and export, each a string; then run ts-packwerk check`]
  const own = placeholdersOf(file)
  const held = placeholdersOf(items)
  const problems: string[] = []
  const missing = own.filter((item) => !held.includes(item))
  if (missing.length > 0) problems.push(`${at} items must hold every placeholder of the list file; it lacks <${missing.join(">, <")}>; then run ts-packwerk check`)
  if (placeholdersOf(name).some((item) => !own.includes(item)))
    problems.push(`${at} name may use only the list file's placeholders: ${own.map((item) => `<${item}>`).join(", ") || "none"}; then run ts-packwerk check`)
  const last = held.at(-1)
  if (last === undefined || own.includes(last))
    problems.push(`${at} items must end in a placeholder the list file does not have, since that placeholder names each item; then run ts-packwerk check`)
  const placeholder = /^<([A-Za-z_][A-Za-z0-9_]*)>$/.exec(exported)?.[1]
  if (placeholder !== undefined && !held.includes(placeholder))
    problems.push(`${at} export <${placeholder}> is not a placeholder of items; use one of them; then run ts-packwerk check`)
  if (placeholder === undefined && !new RegExp(`^${identifier}$`).test(exported))
    problems.push(`${at} export must be a name, a placeholder of items, or default; then run ts-packwerk check`)
  return problems
}

export const readLists = (raw: unknown, where: string, rooted: (entry: string) => string, problems: string[]): List[] => {
  if (raw === undefined) return []
  if (!isMapping(raw)) {
    problems.push(`${where} lists must map each list file to its name, items and export; then run ts-packwerk check`)
    return []
  }
  return Object.entries(raw).flatMap(([file, entry]): List[] => {
    const at = `${where} lists.${file}`
    const found = isMapping(entry) ? listProblems(file, entry, at) : [`${at} needs name, items and export; then run ts-packwerk check`]
    problems.push(...found)
    if (found.length > 0 || !isMapping(entry)) return []
    return [{ file: rooted(file), name: String(entry.name), items: rooted(String(entry.items)), export: String(entry.export) }]
  })
}
