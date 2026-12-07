import { mkdtempSync, rmSync } from "node:fs"
import path from "node:path"
import { publicNames } from "./door.ts"
import { exportWalker } from "./exports.ts"
import { git, GitError, renamesSince } from "./git.ts"
import { filesPerFolder } from "./layout.ts"
import { budgetKeys } from "./manifests.ts"
import { lineCounts } from "./rules.ts"
import { ConfigError, readTodos } from "./todo.ts"
import { trackedFiles } from "./tracked.ts"
import { openSetup, packOf, referencesIn, type Pack, type Reference, type Workspace } from "./workspace.ts"

export type Headroom = { readonly budget: string; readonly limit: number; readonly count: number; readonly left: number }

export type PackHealth = {
  readonly pack: string
  readonly files: number
  readonly lines: number
  readonly publicNames: number
  readonly depth: number | null
  readonly largestFolder: { readonly folder: string; readonly files: number } | null
  readonly todos: number
  readonly budgets: readonly Headroom[]
}

export type Delta = { readonly measure: string; readonly before: number | null; readonly after: number | null }

export type Change =
  | { readonly pack: string; readonly status: "new" | "gone" }
  | {
      readonly pack: string
      readonly status: "changed"
      readonly from?: string
      readonly renamed?: boolean
      readonly worse: readonly Delta[]
      readonly better: readonly Delta[]
    }

const local = (pack: Pack, folder: string): string => (pack.name === "." ? folder : folder === pack.name ? "." : folder.slice(pack.name.length + 1))

const headroom = (budget: string, limit: number, count: number): Headroom => ({ budget, limit, count, left: limit - count })

const fileHeadroom = (pack: Pack, folders: ReadonlyMap<string, number>): Headroom[] => {
  const limits = pack.maxFiles
  if (limits === undefined) return []
  if (typeof limits === "number")
    return [headroom("max_files", limits, Math.max(0, ...folders.values()))]
  return [...limits].map(([folder, limit]) => headroom(`max_files ${folder}`, limit, folders.get(folder) ?? 0))
}

export const doorWorkspace = (given: string): Workspace => {
  const setup = openSetup(given)
  const queue = setup.packs.flatMap((pack) => [...pack.interfaces.values()].flat()).filter((file) => setup.fileSet.has(file))
  const seen = new Set(queue)
  const references: Reference[] = []
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    for (const reference of referencesIn(setup, file)) {
      if (!reference.reexport) continue
      references.push(reference)
      const target = reference.target.kind === "file" ? reference.target.file : undefined
      if (target === undefined || seen.has(target) || !setup.fileSet.has(target)) continue
      seen.add(target)
      queue.push(target)
    }
  }
  const { root, config, packs, files, problems } = setup
  return { root, config, packs, files, references, packageRoots: [], tableUses: [], typeGaps: [], problems }
}

export const health = (workspace: Workspace, packs: readonly Pack[] = workspace.packs): PackHealth[] => {
  const files = new Map(packs.map((pack) => [pack.name, 0]))
  for (const file of trackedFiles(workspace.root)) {
    const owner = packOf(workspace.packs, file)
    if (owner !== undefined && files.has(owner.name)) files.set(owner.name, (files.get(owner.name) ?? 0) + 1)
  }
  const folders = new Map(packs.map((pack) => [pack.name, new Map<string, number>()]))
  for (const [folder, count] of filesPerFolder(workspace.root)) {
    const owner = packOf(workspace.packs, folder)
    if (owner !== undefined) folders.get(owner.name)?.set(local(owner, folder), count)
  }
  const lines = lineCounts(workspace, packs)
  const todos = readTodos(workspace.root, packs)
  const walker = exportWalker(workspace)
  return packs.map((pack): PackHealth => {
    const names = publicNames(walker, pack).names.size
    const own = lines.get(pack.name) ?? 0
    const held = folders.get(pack.name) ?? new Map<string, number>()
    const largest = [...held].sort(([left, x], [right, y]) => y - x || left.localeCompare(right))[0]
    return {
      pack: pack.name,
      files: files.get(pack.name) ?? 0,
      lines: own,
      publicNames: names,
      depth: names === 0 ? null : Math.round((own / names) * 10) / 10,
      largestFolder: largest === undefined ? null : { folder: largest[0], files: largest[1] },
      todos: todos.get(pack.name)?.length ?? 0,
      budgets: [
        ...(pack.maxPublicNames === undefined ? [] : [headroom(budgetKeys.maxPublicNames, pack.maxPublicNames, names)]),
        ...(pack.maxLines === undefined ? [] : [headroom(budgetKeys.maxLines, pack.maxLines, own)]),
        ...fileHeadroom(pack, held),
      ],
    }
  })
}

const headroomText = (item: Headroom): string =>
  item.left < 0 ? `${item.budget} ${String(-item.left)} over` : `${item.budget} ${String(item.left)} left`

const decimal = (value: number | null): string => (value === null ? "-" : value.toFixed(1))

export const healthText = (packs: readonly PackHealth[]): string[] => {
  const rows = [
    ["pack", "files", "lines", "names", "depth", "largest folder", "todos", "budgets"],
    ...packs.map((item) => [
      item.pack,
      String(item.files),
      String(item.lines),
      String(item.publicNames),
      decimal(item.depth),
      item.largestFolder === null ? "-" : `${item.largestFolder.folder} ${String(item.largestFolder.files)}`,
      String(item.todos),
      item.budgets.map(headroomText).join(", ") || "none",
    ]),
  ]
  const widths = rows[0]?.map((_, column) => Math.max(...rows.map((row) => row[column]?.length ?? 0))) ?? []
  return [
    ...rows.map((row) =>
      row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd((widths[column] ?? 0) + 2))).join(""),
    ),
    "run ts-packwerk context <pack> to work in one pack, or ts-packwerk health --base <ref> to see what a change made worse",
  ]
}

type Measured = { readonly measure: string; readonly value: number | null; readonly lowerIsBetter: boolean; readonly budget: boolean }

const measured = (item: PackHealth): Measured[] => [
  { measure: "files", value: item.files, lowerIsBetter: true, budget: false },
  { measure: "lines", value: item.lines, lowerIsBetter: true, budget: false },
  { measure: "public names", value: item.publicNames, lowerIsBetter: true, budget: false },
  { measure: "depth", value: item.depth, lowerIsBetter: false, budget: false },
  { measure: "largest folder", value: item.largestFolder?.files ?? 0, lowerIsBetter: true, budget: false },
  { measure: "todos", value: item.todos, lowerIsBetter: true, budget: false },
  ...item.budgets.map((budget) => ({ measure: budget.budget, value: budget.limit, lowerIsBetter: true, budget: true })),
]

const sizes = (item: PackHealth): Measured[] => measured(item).filter((each) => each.lowerIsBetter && !each.budget)

const compared = (
  before: PackHealth,
  after: PackHealth,
  measures: (item: PackHealth) => Measured[] = measured,
): { worse: Delta[]; better: Delta[] } => {
  const old = new Map(measures(before).map((item) => [item.measure, item]))
  const now = new Map(measures(after).map((item) => [item.measure, item]))
  const worse: Delta[] = []
  const better: Delta[] = []
  for (const measure of new Set([...old.keys(), ...now.keys()])) {
    const was = old.get(measure)?.value ?? null
    const is = now.get(measure)?.value ?? null
    const kind = old.get(measure) ?? now.get(measure)
    if (was === is || kind === undefined || (!kind.budget && (was === null || is === null))) continue
    const raised = was === null ? false : is === null ? true : kind.lowerIsBetter ? is > was : is < was
    ;(raised ? worse : better).push({ measure, before: was, after: is })
  }
  return { worse, better }
}

const ownerName = (names: readonly string[], file: string): string | undefined => {
  let owner: string | undefined
  for (const name of names) {
    const inside = name === "." || file === name || file.startsWith(`${name}/`)
    if (inside && (owner === undefined || owner === "." || name.length > owner.length)) owner = name
  }
  return owner
}

export const sources = (
  before: readonly PackHealth[],
  after: readonly PackHealth[],
  renames: readonly (readonly [string, string])[],
): Map<string, string> => {
  const oldNames = before.map((item) => item.pack)
  const newNames = after.map((item) => item.pack)
  const kept = new Set(oldNames)
  const votes = new Map<string, Map<string, number>>()
  for (const [from, to] of renames) {
    const source = ownerName(oldNames, from)
    const target = ownerName(newNames, to)
    if (source === undefined || target === undefined || kept.has(target)) continue
    const counts = votes.get(target) ?? new Map<string, number>()
    votes.set(target, counts.set(source, (counts.get(source) ?? 0) + 1))
  }
  const found = new Map<string, string>()
  for (const [target, counts] of votes) {
    const [source] = [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b))[0] ?? []
    if (source !== undefined) found.set(target, source)
  }
  return found
}

export const healthChanges = (
  before: readonly PackHealth[],
  after: readonly PackHealth[],
  from: ReadonlyMap<string, string> = new Map(),
): Change[] => {
  const old = new Map(before.map((item) => [item.pack, item]))
  const now = new Map(after.map((item) => [item.pack, item]))
  const renamedAway = new Set([...from.values()].flatMap((source) => (now.has(source) ? [] : [source])))
  const changes: Change[] = []
  for (const pack of [...new Set([...old.keys(), ...now.keys()])].sort()) {
    const source = from.get(pack)
    const was = old.get(source ?? pack)
    const is = now.get(pack)
    if (is === undefined && renamedAway.has(pack)) continue
    if (was === undefined) changes.push({ pack, status: "new" })
    else if (is === undefined) changes.push({ pack, status: "gone" })
    else {
      const { worse, better } = compared(was, is, source === undefined || renamedAway.has(source) ? measured : sizes)
      if (source !== undefined)
        changes.push({ pack, status: "changed", from: source, renamed: renamedAway.has(source), worse, better })
      else if (worse.length > 0 || better.length > 0) changes.push({ pack, status: "changed", worse, better })
    }
  }
  const weight = (change: Change): number => (change.status !== "changed" ? 2 : change.worse.length > 0 ? 0 : 1)
  return changes.sort((left, right) => weight(left) - weight(right))
}

export const gotWorse = (changes: readonly Change[]): boolean =>
  changes.some((change) => change.status === "changed" && change.worse.length > 0)

const valueText = (value: number | null, measure: string): string =>
  value === null ? "none" : measure === "depth" ? value.toFixed(1) : String(value)

const deltaText = (delta: Delta): string =>
  `${delta.measure} ${valueText(delta.before, delta.measure)} -> ${valueText(delta.after, delta.measure)}`

export const changesText = (ref: string, changes: readonly Change[]): string[] => [
  `since ${ref}:`,
  ...(changes.length === 0
    ? ["no pack got worse or better"]
    : changes.map((change) => {
        if (change.status !== "changed") return `${change.pack}  ${change.status}`
        const parts = [
          ...(change.worse.length === 0 ? [] : [`worse: ${change.worse.map(deltaText).join(", ")}`]),
          ...(change.better.length === 0 ? [] : [`better: ${change.better.map(deltaText).join(", ")}`]),
        ]
        const name =
          change.from === undefined ? change.pack : `${change.pack} (${change.renamed === true ? "was" : "from"} ${change.from})`
        return `${name}  ${parts.length === 0 ? (change.renamed === true ? "renamed, no measure changed" : "took files, no measure changed") : parts.join("; ")}`
      })),
  "run ts-packwerk health to see every measure; with --fail-on-worse, a measure that got worse fails",
]

const signals = { SIGINT: 130, SIGTERM: 143 } as const

export type BaseHealth = { readonly packs: PackHealth[]; readonly renames: [string, string][] }

export const baseHealth = async (root: string, ref: string, temp: string): Promise<BaseHealth | string> => {
  try {
    git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])
  } catch (error) {
    if (!(error instanceof GitError)) throw error
    return `--base ${ref} is not a commit in ${root}; name a branch, tag or commit, as in ts-packwerk health --base origin/main`
  }
  const holder = mkdtempSync(path.join(temp, "ts-packwerk-base-"))
  const checkout = path.join(holder, "base")
  let removed = false
  const remove = (): void => {
    if (removed) return
    removed = true
    try {
      git(root, ["worktree", "remove", "--force", checkout])
    } catch (error) {
      if (!(error instanceof GitError)) throw error
    }
    try {
      git(root, ["worktree", "prune"])
    } catch (error) {
      if (!(error instanceof GitError)) throw error
    }
    rmSync(holder, { recursive: true, force: true })
  }
  const handlers = Object.entries(signals).map(([signal, code]) => {
    const handler = (): void => {
      remove()
      process.exit(code)
    }
    process.on(signal, handler)
    return () => process.off(signal, handler)
  })
  try {
    git(root, ["worktree", "add", "--detach", "--quiet", checkout, ref])
    const workspace = doorWorkspace(checkout)
    if (workspace.problems.length > 0)
      return `ts-packwerk cannot read the packs at ${ref}: ${workspace.problems[0] ?? ""}`
    return { packs: health(workspace), renames: renamesSince(root, ref) }
  } catch (error) {
    if (error instanceof ConfigError || error instanceof GitError)
      return `ts-packwerk cannot read the packs at ${ref}: ${error.message}`
    throw error
  } finally {
    remove()
    await new Promise((settle) => setImmediate(settle))
    for (const off of handlers) off()
  }
}
