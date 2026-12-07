import { parseFile } from "./parsed.ts"
import { lineStarts, position } from "./positions.ts"

export type TableUse = {
  readonly file: string
  readonly line: number
  readonly column: number
  readonly table: string
}

type Walked = { type?: unknown; start?: unknown; end?: unknown }

const stringSpans = (node: object, spans: [number, number][]): void => {
  if (Array.isArray(node)) {
    for (const item of node as unknown[]) if (typeof item === "object" && item !== null) stringSpans(item, spans)
    return
  }
  const walked = node as Walked & Record<string, unknown>
  const isString =
    walked.type === "TemplateElement" || (walked.type === "Literal" && typeof walked.value === "string")
  if (isString && typeof walked.start === "number" && typeof walked.end === "number")
    spans.push([walked.start, walked.end])
  for (const key in walked) {
    const value = walked[key]
    if (typeof value === "object" && value !== null) stringSpans(value, spans)
  }
}

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const patterns = new WeakMap<readonly string[], RegExp>()

const patternFor = (tables: readonly string[]): RegExp => {
  const found = patterns.get(tables)
  if (found !== undefined) return found
  const pattern = new RegExp(`(?<![\\w.])(${tables.map(escaped).join("|")})(?![\\w])`, "g")
  patterns.set(tables, pattern)
  return pattern
}

export const mentionsTables = (source: string, tables: readonly string[]): boolean => {
  if (tables.length === 0) return false
  const pattern = patternFor(tables)
  pattern.lastIndex = 0
  const found = pattern.test(source)
  pattern.lastIndex = 0
  return found
}

export const tableUsesIn = (file: string, source: string, tables: readonly string[]): TableUse[] => {
  if (!mentionsTables(source, tables)) return []
  const pattern = patternFor(tables)
  const spans: [number, number][] = []
  stringSpans(parseFile(file, source).program, spans)
  const starts = lineStarts(source)
  const uses: TableUse[] = []
  for (const [start, end] of spans) {
    for (const match of source.slice(start, end).matchAll(pattern)) {
      uses.push({ file, ...position(starts, start + match.index), table: match[1] ?? "" })
    }
  }
  return uses
}
