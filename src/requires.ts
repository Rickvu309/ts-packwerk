import { everyValue, memberReads } from "./names.ts"

export type RequireRequest = {
  readonly specifier: string
  readonly start: number
  readonly typeOnly: boolean
  readonly names: readonly string[]
}

type Node = { readonly type?: unknown; readonly [key: string]: unknown }

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null

const written = /\brequire\s*\(/

export const mayHoldRequires = (source: string): boolean => written.test(source)

const stringOf = (node: unknown): { text: string; start: number } | undefined => {
  if (!isNode(node) || typeof node.start !== "number") return undefined
  if (node.type === "Literal" && typeof node.value === "string") return { text: node.value, start: node.start }
  if (node.type !== "TemplateLiteral" || !Array.isArray(node.expressions) || node.expressions.length > 0) return undefined
  const quasi: unknown = Array.isArray(node.quasis) ? node.quasis[0] : undefined
  const cooked = isNode(quasi) && isNode(quasi.value) ? quasi.value.cooked : undefined
  return typeof cooked === "string" ? { text: cooked, start: node.start } : undefined
}

const requireCall = (node: Node): { text: string; start: number } | undefined => {
  if (node.type !== "CallExpression" || !isNode(node.callee) || node.callee.type !== "Identifier") return undefined
  if (node.callee.name !== "require" || !Array.isArray(node.arguments) || node.arguments.length !== 1) return undefined
  return stringOf(node.arguments[0])
}

const keyOf = (property: unknown): string | undefined => {
  if (!isNode(property) || property.type !== "Property" || property.computed === true || !isNode(property.key)) return undefined
  if (property.key.type === "Identifier") return String(property.key.name)
  return property.key.type === "Literal" && typeof property.key.value === "string" ? property.key.value : undefined
}

const destructured = (pattern: unknown): string[] => {
  if (!isNode(pattern) || pattern.type !== "ObjectPattern" || !Array.isArray(pattern.properties)) return [everyValue]
  const keys = pattern.properties.map(keyOf)
  return keys.every((key) => key !== undefined) ? [...new Set(keys)] : [everyValue]
}

export const requiresIn = (program: unknown, source: string): RequireRequest[] => {
  const found: RequireRequest[] = []
  const visit = (value: unknown, parent: Node | undefined): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, parent)
      return
    }
    if (!isNode(value)) return
    if (value.type === "TSImportEqualsDeclaration" && isNode(value.moduleReference) && isNode(value.id)) {
      const text = stringOf(value.moduleReference.expression)
      if (value.moduleReference.type === "TSExternalModuleReference" && text !== undefined)
        found.push({
          specifier: text.text,
          start: text.start,
          typeOnly: value.importKind === "type",
          names: memberReads(source, String(value.id.name), () => program),
        })
      return
    }
    const call = requireCall(value)
    if (call !== undefined) {
      const bound = parent?.type === "VariableDeclarator" && parent.init === value
      found.push({ specifier: call.text, start: call.start, typeOnly: false, names: bound ? destructured(parent.id) : [everyValue] })
    }
    for (const key in value) if (key !== "type") visit(value[key], value)
  }
  visit(program, undefined)
  return found
}
