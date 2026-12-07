import { everyName } from "./names.ts"

export type TypeImport = {
  readonly specifier: string
  readonly start: number
  readonly end: number
  readonly names: readonly string[]
}

type Node = { readonly type?: unknown; readonly [key: string]: unknown }

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null

const firstName = (qualifier: unknown): string | undefined => {
  if (!isNode(qualifier)) return undefined
  if (qualifier.type === "Identifier") return String(qualifier.name)
  return qualifier.type === "TSQualifiedName" ? firstName(qualifier.left) : undefined
}

const written = /\bimport\s*\(/g

export const mayHoldTypeImports = (source: string, dynamicStarts: ReadonlySet<number>): boolean => {
  for (const match of source.matchAll(written)) if (!dynamicStarts.has(match.index)) return true
  return false
}

export const typeImportsIn = (program: unknown): TypeImport[] => {
  const found: TypeImport[] = []
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (!isNode(value)) return
    if (value.type === "TSImportType" && isNode(value.source) && typeof value.source.value === "string") {
      const { source } = value
      const name = firstName(value.qualifier)
      if (typeof source.start === "number" && typeof source.end === "number")
        found.push({ specifier: source.value as string, start: source.start, end: source.end, names: [name ?? everyName] })
    }
    for (const key in value) if (key !== "type") visit(value[key])
  }
  visit(program)
  return found
}
