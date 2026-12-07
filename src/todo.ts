import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import YAML from "yaml"
import { yamlProblem } from "./manifests.ts"
import { todoRules, type Finding, type RuleName } from "./rules.ts"
import { todoFile, type Pack } from "./workspace.ts"

export class ConfigError extends Error {}

const parseTodo = (file: string, name: string): unknown => {
  try {
    return YAML.parse(readFileSync(file, "utf8"))
  } catch (error) {
    throw new ConfigError(yamlProblem(name, error))
  }
}

export type TodoEntry = {
  readonly toPack: string
  readonly target: string
  readonly rule: RuleName
  readonly file: string
}

export type Todos = ReadonlyMap<string, readonly TodoEntry[]>

export type Verdict = {
  readonly fresh: readonly Finding[]
  readonly listed: readonly Finding[]
  readonly stale: readonly (TodoEntry & { readonly fromPack: string })[]
}

const key = (fromPack: string, entry: { toPack: string; target: string; rule: string; file: string }): string =>
  [fromPack, entry.toPack, entry.target, entry.rule, entry.file].join("\u0000")

const todoPath = (root: string, pack: string): string => path.join(root, pack, todoFile)

const holders = (packs: readonly Pack[]): string[] => [...new Set([".", ...packs.map((pack) => pack.name)])]

type Shape = Record<string, Record<string, { violations?: string[]; files?: string[] }>>

const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string")

const entriesIn = (parsed: unknown, name: string): TodoEntry[] => {
  const refuse = (problem: string): never => {
    throw new ConfigError(`${name} ${problem}; fix it by hand, then run ts-packwerk check`)
  }
  if (parsed === null || parsed === undefined) return []
  if (!isMap(parsed)) return refuse("must map each pack to its targets")
  const entries: TodoEntry[] = []
  for (const [toPack, targets] of Object.entries(parsed)) {
    if (!isMap(targets)) return refuse(`${toPack} must map each target to its violations and files`)
    for (const [target, listed] of Object.entries(targets)) {
      const where = `${toPack} ${target}`
      if (!isMap(listed)) return refuse(`${where} must hold violations and files`)
      const extra = Object.keys(listed).find((key) => key !== "violations" && key !== "files")
      if (extra !== undefined) return refuse(`${where} ${extra} is not a setting; it holds only violations and files`)
      for (const key of ["violations", "files"])
        if (!isStrings(listed[key])) return refuse(`${where} ${key} must be a list`)
      for (const rule of listed.violations as string[])
        for (const from of listed.files as string[]) entries.push({ toPack, target, rule: rule as RuleName, file: from })
    }
  }
  return entries
}

export const readTodos = (root: string, packs: readonly Pack[]): Todos => {
  const todos = new Map<string, TodoEntry[]>()
  for (const name of holders(packs)) {
    const file = todoPath(root, name)
    if (!existsSync(file)) continue
    const where = name === "." ? todoFile : `${name}/${todoFile}`
    todos.set(name, entriesIn(parseTodo(file, where), where))
  }
  return todos
}

export const judge = (found: readonly Finding[], todos: Todos): Verdict => {
  const remaining = new Map<string, TodoEntry & { fromPack: string }>()
  for (const [fromPack, entries] of todos) {
    for (const entry of entries) remaining.set(key(fromPack, entry), { ...entry, fromPack })
  }
  const fresh: Finding[] = []
  const listed: Finding[] = []
  const matched = new Set<string>()
  for (const finding of found) {
    const id = key(finding.fromPack, finding)
    if (todoRules.has(finding.rule) && remaining.has(id)) {
      listed.push(finding)
      matched.add(id)
    } else {
      fresh.push(finding)
    }
  }
  const stale = [...remaining].filter(([id]) => !matched.has(id)).map(([, entry]) => entry)
  return { fresh, listed, stale }
}

export const writeTodos = (root: string, packs: readonly Pack[], found: readonly Finding[]): number => {
  const byPack = new Map<string, Shape>()
  let written = 0
  for (const finding of found) {
    if (!todoRules.has(finding.rule)) continue
    const shape = byPack.get(finding.fromPack) ?? {}
    byPack.set(finding.fromPack, shape)
    const targets = (shape[finding.toPack] ??= {})
    const entry = (targets[finding.target] ??= { violations: [], files: [] })
    if (!entry.violations?.includes(finding.rule)) entry.violations?.push(finding.rule)
    if (!entry.files?.includes(finding.file)) entry.files?.push(finding.file)
    written += 1
  }
  for (const name of holders(packs)) {
    const file = todoPath(root, name)
    const shape = byPack.get(name)
    if (shape === undefined) {
      if (existsSync(file)) rmSync(file)
      continue
    }
    const sorted: Shape = {}
    for (const toPack of Object.keys(shape).sort()) {
      const targets = shape[toPack] ?? {}
      const next: Shape[string] = {}
      for (const target of Object.keys(targets).sort()) {
        const entry = targets[target] ?? {}
        next[target] = { violations: [...(entry.violations ?? [])].sort(), files: [...(entry.files ?? [])].sort() }
      }
      sorted[toPack] = next
    }
    writeFileSync(file, YAML.stringify(sorted, { lineWidth: 0 }))
  }
  return written
}
