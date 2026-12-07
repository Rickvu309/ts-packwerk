import { parseSync, type ParseResult } from "oxc-parser"

const known = new Map<string, { readonly source: string; readonly parsed: ParseResult }>()

export const parseFile = (file: string, source: string): ParseResult => {
  const found = known.get(file)
  if (found?.source === source) return found.parsed
  const fresh = parseSync(file, source)
  known.set(file, { source, parsed: fresh })
  return fresh
}

export const forgetParsed = (): void => known.clear()
