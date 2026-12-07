import { parseSync } from "oxc-parser"
import { shared, workerCount } from "./pool.ts"
import { typeImportsIn } from "./type-imports.ts"

export type Found = {
  readonly kind: "module" | "url" | "glob"
  readonly value: string
  readonly start: number
  readonly end: number
}

type Node = { readonly type?: unknown; readonly [key: string]: unknown }

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null

const nameOf = (node: unknown): string => {
  if (!isNode(node)) return ""
  if (node.type === "Identifier") return String(node.name)
  if (node.type === "MetaProperty") return `${nameOf(node.meta)}.${nameOf(node.property)}`
  if (node.type === "MemberExpression" && node.computed === false)
    return `${nameOf(node.object)}.${nameOf(node.property)}`
  return ""
}

const stringIn = (node: unknown, source: string): { value: string; start: number; end: number } | undefined => {
  if (!isNode(node) || typeof node.start !== "number" || typeof node.end !== "number") return undefined
  const plain = node.type === "Literal" && typeof node.value === "string"
  const template = node.type === "TemplateLiteral" && Array.isArray(node.expressions) && node.expressions.length === 0
  if (!plain && !template) return undefined
  const value = source.slice(node.start + 1, node.end - 1)
  if (plain && value !== node.value) return undefined
  if (template && value.includes("\\")) return undefined
  return { value, start: node.start + 1, end: node.end - 1 }
}

const moduleCalls = new Set([
  "vi.mock",
  "vi.doMock",
  "vi.unmock",
  "vi.doUnmock",
  "vi.importActual",
  "vi.importMock",
  "require",
  "require.resolve",
])
const sourceNodes = new Set(["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration", "ImportExpression"])

const stringsIn = (program: unknown, source: string): Found[] => {
  const found: Found[] = []
  const add = (kind: Found["kind"], node: unknown) => {
    const text = stringIn(node, source)
    if (text !== undefined) found.push({ kind, ...text })
  }
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (!isNode(value)) return
    const args = Array.isArray(value.arguments) ? (value.arguments as unknown[]) : []
    if (typeof value.type === "string" && sourceNodes.has(value.type)) add("module", value.source)
    if (value.type === "CallExpression" && moduleCalls.has(nameOf(value.callee))) add("module", args[0])
    if (value.type === "CallExpression" && nameOf(value.callee) === "import.meta.glob") {
      const first = args[0]
      for (const item of isNode(first) && Array.isArray(first.elements) ? first.elements : [first]) add("glob", item)
    }
    if (value.type === "NewExpression" && nameOf(value.callee) === "URL" && nameOf(args[1]) === "import.meta.url")
      add("url", args[0])
    for (const key in value) if (key !== "type") visit(value[key])
  }
  visit(program)
  for (const item of typeImportsIn(program)) {
    const value = source.slice(item.start + 1, item.end - 1)
    if (value === item.specifier) found.push({ kind: "module", value, start: item.start + 1, end: item.end - 1 })
  }
  return found
}

export const stringsOf = (file: string, source: string): Found[] => stringsIn(parseSync(file, source).program, source)

const known = new Map<string, { readonly source: string; readonly found: Found[] }>()

export const forgetStrings = (): void => known.clear()

export const stringsCached = (file: string, source: string): Found[] => {
  const found = known.get(file)
  if (found?.source === source) return found.found
  const fresh = stringsOf(file, source)
  known.set(file, { source, found: fresh })
  return fresh
}

export const warmStrings = async (
  items: readonly { readonly file: string; readonly source: string }[],
  workers?: number,
): Promise<void> => {
  const missing = items.filter(({ file, source }) => known.get(file)?.source !== source)
  const count = workers ?? workerCount(missing.length)
  if (count <= 1) return
  const answers = await shared(missing, count, (share) => ({ kind: "strings", items: share }))
  missing.forEach(({ file, source }, at) => {
    const found = answers[at]
    if (found !== undefined && found !== null) known.set(file, { source, found })
  })
}
