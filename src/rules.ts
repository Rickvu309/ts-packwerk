import { readFileSync } from "node:fs"
import path from "node:path"
import { publicNames } from "./door.ts"
import { homeFindings } from "./homes.ts"
import { accessFindings } from "./access.ts"
import { exportWalker, type Unread } from "./exports.ts"
import { folderDriftFindings, folderFindings, layoutFindings } from "./layout.ts"
import { generatedFindings } from "./generate.ts"
import { advisedLimit, driftWords } from "./headroom.ts"
import { budgetKeys, isTestPath, unitFolder, type Budget } from "./manifests.ts"
import { lineCount } from "./positions.ts"
import { parseFile } from "./parsed.ts"
import { git } from "./git.ts"
import { everyName, everyValue } from "./names.ts"
import {
  covers,
  isPublic,
  manifestFile,
  packageRootOf,
  packOf,
  type Pack,
  type Reference,
  type Workspace,
} from "./workspace.ts"

export type RuleName =
  | "dependency"
  | "privacy"
  | "interface"
  | "testing"
  | "layer"
  | "table"
  | "public_type"
  | "package"
  | "cycle"
  | "unit"
  | "door_budget"
  | "size_budget"
  | "budget_drift"
  | "home"
  | "layout"
  | "folder_size"
  | "generated"
  | "visibility"
  | "folder_privacy"

export type Finding = {
  readonly rule: RuleName
  readonly file: string
  readonly line: number
  readonly column: number
  readonly fromPack: string
  readonly toPack: string
  readonly target: string
  readonly message: string
}

export const todoRules: ReadonlySet<RuleName> = new Set([
  "dependency",
  "privacy",
  "interface",
  "testing",
  "layer",
  "table",
  "public_type",
  "unit",
  "home",
  "layout",
  "visibility",
  "folder_privacy",
])

const crossPack = (workspace: Workspace) =>
  workspace.references.flatMap((reference) => {
    if (reference.target.kind !== "file") return []
    const from = packOf(workspace.packs, reference.file)
    const to = packOf(workspace.packs, reference.target.file)
    if (from === undefined || to === undefined || from === to) return []
    return [{ reference, target: reference.target.file, from, to }]
  })

const rank = (workspace: Workspace, pack: Pack): number =>
  pack.layer === undefined ? -1 : workspace.config.layers.indexOf(pack.layer)

const holds = (parent: Pack, nested: Pack): boolean => parent.name === "." || nested.name.startsWith(`${parent.name}/`)

const listed = (paths: readonly string[]): string =>
  paths.length === 0
    ? "none yet"
    : paths.length <= 3
      ? paths.join(", ")
      : `${paths.slice(0, 3).join(", ")} and ${String(paths.length - 3)} more`

type Holder = (target: string, name: string) => string | undefined

const throughDoor = (holder: Holder, names: readonly string[], target: string, parent: Pack, packs: readonly Pack[]): string => {
  const read = names.filter((name) => name !== everyName && name !== everyValue)
  if (read.length === 0) return "import what it needs from the nested pack that holds it"
  const held = read.map((name) => {
    const file = holder(target, name) ?? target
    const stays = packOf(packs, file) === parent
    return `${name} from ${file}${stays ? `, which is still in ${parent.name} and must move into a nested pack first` : ""}`
  })
  return `import each name from the file that holds it: ${held.join(", ")}`
}

const leftInParent = (holder: Holder, reference: Reference, from: Pack, to: Pack, target: string, packs: readonly Pack[]): string =>
  isPublic(to, target)
    ? `${from.name} imports ${target}, the door of its parent pack ${to.name}; a parent depends on its nested packs and never the other way, so ${throughDoor(holder, reference.names, target, to, packs)}; then run ts-packwerk check`
    : `${from.name} uses ${target}, which is still in its parent pack ${to.name}: that file has not been moved into a pack yet. Do not list ${to.name} as a dependency, which would make a cycle; move the file into ${from.name} or a nested pack ${from.name} depends on, and to see what is left of the split, run ts-packwerk plan --map <split map>, where <split map> is a map (the JSON file plan and move take: packs bottom first, then files and folders to move)`

const shortestPath = (next: (name: string) => readonly string[], from: string, to: string): string[] | undefined => {
  const previous = new Map<string, string>()
  let frontier = [from]
  while (frontier.length > 0) {
    const following: string[] = []
    for (const name of frontier) {
      for (const other of next(name)) {
        if (previous.has(other)) continue
        previous.set(other, name)
        if (other === to) {
          const path = [to]
          let at = name
          while (at !== from) {
            path.unshift(at)
            at = previous.get(at) ?? from
          }
          return [from, ...path]
        }
        following.push(other)
      }
    }
    frontier = following
  }
  return undefined
}

const declaredNext = (packs: readonly Pack[]) => {
  const byName = new Map(packs.map((pack) => [pack.name, pack]))
  return (name: string): string[] => (byName.get(name)?.dependencies ?? []).filter((other) => byName.has(other))
}

const dependencyMessage = (workspace: Workspace, holder: Holder, reference: Reference, from: Pack, to: Pack, target: string): string => {
  if (holds(to, from)) return leftInParent(holder, reference, from, to, target, workspace.packs)
  const back = shortestPath(declaredNext(workspace.packs), to.name, from.name)
  if (back !== undefined && holds(from, to))
    return `${to.name} lists ${from.name} among its dependencies, but ${from.name} is its parent pack (${back.join(" -> ")}); remove that, because a parent depends on its nested packs and never the other way, then add ${to.name} to ${from.name}/pack.yml; then run ts-packwerk check`
  if (back !== undefined)
    return `${from.name} uses ${to.name} (${target}), but ${to.name} already depends on ${from.name} (${back.join(" -> ")}), so listing it would make a cycle; ${isTestPath(reference.file) ? `${reference.file} is test code, so move it into ${to.name}, which can read both: run ts-packwerk move ${reference.file} ${to.name}/${path.posix.basename(reference.file)}` : `move what ${from.name} needs from ${to.name} into ${from.name} or a pack both depend on; to see what it reads, run ts-packwerk door ${to.name}`}`
  return `${from.name} uses ${to.name} (${target}) but does not list it in dependencies; add it to dependencies in ${from.name}/pack.yml if it should, or stop using it; then run ts-packwerk check`
}

const packFindings = (workspace: Workspace): Finding[] => {
  let walker: ReturnType<typeof exportWalker> | undefined
  const holder: Holder = (target, name) => (walker ??= exportWalker(workspace)).chain(target, name).at(-1)?.file
  return crossPack(workspace).flatMap(({ reference, target, from, to }) => {
    const at = {
      file: reference.file,
      line: reference.line,
      column: reference.column,
      fromPack: from.name,
      toPack: to.name,
      target,
    }
    const found: Finding[] = []
    const samePackage =
      packageRootOf(workspace.packageRoots, reference.file) === packageRootOf(workspace.packageRoots, target)
    if (samePackage && from.enforceDependencies && !from.dependencies.includes(to.name)) {
      found.push({
        ...at,
        rule: "dependency",
        message: dependencyMessage(workspace, holder, reference, from, to, target),
      })
    }
    if (to.enforcePrivacy && !isPublic(to, target)) {
      found.push({
        ...at,
        rule: "privacy",
        message: holds(to, from)
          ? leftInParent(holder, reference, from, to, target, workspace.packs)
          : to.doors.length > 0
            ? `${target} is private to ${to.name}; import a public path (${listed(to.publicPaths)}) or add the names you need under ${to.name === "." ? target : path.posix.relative(to.name, target)} in the door: entry of ${to.name === "." ? "" : `${to.name}/`}pack.yml, then run ts-packwerk generate ${to.name}`
            : `${target} is private to ${to.name}; import a public path (${listed(to.publicPaths)}) or add this file to public in ${to.name}/pack.yml; to see what the public paths export, run ts-packwerk door ${to.name}`,
      })
    }
    const faces = from.interfaceDependencies.get(to.name)
    if (faces !== undefined && isPublic(to, target)) {
      const allowed = faces.flatMap((face) => to.interfaces.get(face) ?? [])
      if (!covers(allowed, target)) {
        found.push({
          ...at,
          rule: "interface",
          message: `${from.name} may use only ${faces.map((face) => `${to.name}#${face}`).join(", ")}, and ${target} is outside it; import from those interfaces, or name the interface that holds ${target} in ${from.name}/pack.yml dependencies; to see each interface, run ts-packwerk explain ${to.name}`,
        })
      }
    }
    const fromRank = rank(workspace, from)
    const toRank = rank(workspace, to)
    if (from.enforceLayers && fromRank >= 0 && toRank >= 0 && toRank < fromRank) {
      found.push({
        ...at,
        rule: "layer",
        message: `${from.name} (layer ${from.layer}) may not use ${to.name} (layer ${to.layer}), a higher layer; move what it needs into a pack at layer ${from.layer} or lower: run ts-packwerk move ${target} <path in that pack>`,
      })
    }
    return found
  })
}

const pathFindings = (workspace: Workspace): Finding[] =>
  workspace.references.flatMap((reference) => {
    const target = reference.target
    if (target.kind !== "file" || !reference.specifier.startsWith(".")) return []
    const fromRoot = packageRootOf(workspace.packageRoots, reference.file)
    const toRoot = packageRootOf(workspace.packageRoots, target.file)
    if (fromRoot === undefined || toRoot === undefined || fromRoot === toRoot) return []
    return [
      {
        rule: "package",
        file: reference.file,
        line: reference.line,
        column: reference.column,
        fromPack: packOf(workspace.packs, reference.file)?.name ?? ".",
        toPack: toRoot,
        target: target.file,
        message: `${reference.specifier} reaches into ${toRoot} by path; import it by its package name instead; then run ts-packwerk check`,
      },
    ]
  })

const testingFindings = (workspace: Workspace): Finding[] =>
  workspace.references.flatMap((reference) => {
    if (reference.target.kind !== "file") return []
    const target = reference.target.file
    const to = packOf(workspace.packs, target)
    if (to === undefined || !covers(to.interfaces.get("testing") ?? [], target)) return []
    const from = packOf(workspace.packs, reference.file)
    if (from === undefined) return []
    const at = {
      file: reference.file,
      line: reference.line,
      column: reference.column,
      fromPack: from.name,
      toPack: to.name,
      target,
    }
    const found: Finding[] = []
    if (!isTestPath(reference.file)) {
      found.push({
        ...at,
        rule: "testing",
        message: `${target} is test support in ${to.name}; import it only from a test or a testing/ file, and import product code from ${to.name}'s other public paths; then run ts-packwerk check`,
      })
    }
    const declaresTesting = from.declaredInterfaces.get(to.name)?.includes("testing") === true
    if (from !== to && from.enforceDependencies && !declaresTesting) {
      found.push({
        ...at,
        rule: "testing",
        message: holds(to, from)
          ? `${from.name} uses ${target}, test support in its parent pack ${to.name}; a parent depends on its nested packs and never the other way, so move the helpers it needs into ${from.name} or a nested pack it depends on: run ts-packwerk move ${target} <path in that pack>`
          : `${from.name} uses ${to.name}'s testing interface (${target}) without declaring it; add ${to.name}#testing to ${from.name}/pack.yml dependencies; then run ts-packwerk check`,
      })
    }
    return found
  })

const packageFindings = (workspace: Workspace): Finding[] =>
  workspace.references.flatMap((reference) => {
    const target = reference.target
    const declared = target.kind === "package" || target.kind === "file" ? target.declared : undefined
    if (declared === undefined || declared === "runtime") return []
    if (declared === "dev" && (reference.typeOnly || (workspace.config.tests && isTestPath(reference.file)))) return []
    const name =
      target.kind === "package"
        ? target.name
        : reference.specifier
            .split("/")
            .slice(0, reference.specifier.startsWith("@") ? 2 : 1)
            .join("/")
    const from = packOf(workspace.packs, reference.file)
    return [
      {
        rule: "package",
        file: reference.file,
        line: reference.line,
        column: reference.column,
        fromPack: from?.name ?? ".",
        toPack: name,
        target: name,
        message:
          declared === "dev"
            ? `${name} is a devDependency but runs here; move it to dependencies in the nearest package.json; then run ts-packwerk check`
            : `${name} is not in the nearest package.json; add it there, or stop importing it; then run ts-packwerk check`,
      },
    ]
  })

const tableFindings = (workspace: Workspace): Finding[] => {
  const owners = new Map(workspace.packs.flatMap((pack) => pack.ownsTables.map((table) => [table, pack.name] as const)))
  return workspace.tableUses.flatMap((use) => {
    const owner = owners.get(use.table)
    const from = packOf(workspace.packs, use.file)?.name ?? "."
    if (owner === undefined || owner === from) return []
    return [
      {
        rule: "table",
        file: use.file,
        line: use.line,
        column: use.column,
        fromPack: from,
        toPack: owner,
        target: use.table,
        message: `${use.table} belongs to ${owner}; read and write it through ${owner}'s public functions; to see them, run ts-packwerk door ${owner}`,
      },
    ]
  })
}

const publicTypeFindings = (workspace: Workspace): Finding[] =>
  workspace.typeGaps.map((gap) => {
    const pack = packOf(workspace.packs, gap.file)?.name ?? "."
    return {
      rule: "public_type",
      file: gap.file,
      line: gap.line,
      column: gap.column,
      fromPack: pack,
      toPack: pack,
      target: gap.name,
      message: `${gap.name} is public in ${pack}; write its type, so a change inside cannot change what callers see; then run ts-packwerk check`,
    }
  })

const stronglyConnected = (nodes: readonly string[], next: (node: string) => readonly string[]): string[][] => {
  const index = new Map<string, number>()
  const low = new Map<string, number>()
  const stack: string[] = []
  const onStack = new Set<string>()
  const components: string[][] = []
  let counter = 0
  const visit = (name: string): void => {
    index.set(name, counter)
    low.set(name, counter)
    counter += 1
    stack.push(name)
    onStack.add(name)
    for (const other of next(name)) {
      if (!index.has(other)) {
        visit(other)
        low.set(name, Math.min(low.get(name) ?? 0, low.get(other) ?? 0))
      } else if (onStack.has(other)) {
        low.set(name, Math.min(low.get(name) ?? 0, index.get(other) ?? 0))
      }
    }
    if (low.get(name) !== index.get(name)) return
    const component: string[] = []
    let member: string | undefined
    do {
      member = stack.pop()
      if (member === undefined) break
      onStack.delete(member)
      component.push(member)
    } while (member !== name)
    components.push(component.sort())
  }
  for (const node of nodes) if (!index.has(node)) visit(node)
  return components.sort((left, right) => (left[0] ?? "").localeCompare(right[0] ?? ""))
}

export const dependencyCycles = (packs: readonly Pack[]): string[][] => {
  const next = declaredNext(packs)
  return stronglyConnected(
    packs.map((pack) => pack.name),
    next,
  ).filter((component) => component.length > 1 || next(component[0] ?? "").includes(component[0] ?? ""))
}

export type Loop = {
  readonly packs: readonly string[]
  readonly undeclared: readonly (readonly [from: string, to: string])[]
}

const samePackageUses = (workspace: Workspace): Map<string, Set<string>> => {
  const edges = new Map<string, Set<string>>()
  for (const { reference, target, from, to } of crossPack(workspace)) {
    if (packageRootOf(workspace.packageRoots, reference.file) !== packageRootOf(workspace.packageRoots, target))
      continue
    edges.set(from.name, (edges.get(from.name) ?? new Set()).add(to.name))
  }
  return edges
}

export const referenceLoops = (workspace: Workspace): Loop[] => {
  const edges = samePackageUses(workspace)
  const declared = new Map(workspace.packs.map((pack) => [pack.name, new Set(pack.dependencies)]))
  return stronglyConnected([...edges.keys()].sort(), (name) => [...(edges.get(name) ?? [])].sort()).flatMap((packs) => {
    const members = new Set(packs)
    const undeclared = packs.flatMap((from) =>
      [...(edges.get(from) ?? [])]
        .filter((to) => members.has(to) && declared.get(from)?.has(to) !== true)
        .sort()
        .map((to) => [from, to] as const),
    )
    return packs.length > 1 && undeclared.length > 0 ? [{ packs, undeclared }] : []
  })
}

const cycleFindings = (workspace: Workspace): Finding[] => {
  const next = declaredNext(workspace.packs)
  return dependencyCycles(workspace.packs).map((cycle) => {
    const first = cycle[0] ?? "."
    const loop = shortestPath((name) => next(name).filter((other) => cycle.includes(other)), first, first) ?? [first]
    const rest = cycle.length > loop.length - 1 ? ` (the loop holds ${cycle.join(", ")})` : ""
    const byName = new Map(workspace.packs.map((pack) => [pack.name, pack]))
    const upward = loop.slice(1).flatMap((name, index) => {
      const from = byName.get(loop[index] ?? "")
      const to = byName.get(name)
      return from !== undefined && to !== undefined && holds(to, from) ? [`remove ${to.name} from ${from.name}/${manifestFile}`] : []
    })
    const fix =
      upward.length === 0
        ? "; remove the dependency that should not be there from its pack.yml and move the code that needs it; then run ts-packwerk check"
        : `; a nested pack never depends on its parent pack, so ${upward.join(" and ")}, and move the files it needs out of the parent into nested packs; to see what is left, run ts-packwerk plan --map <split map>, where <split map> is a map (the JSON file plan and move take: packs bottom first, then files and folders to move)`
    return {
      rule: "cycle",
      file: first === "." ? manifestFile : `${first}/${manifestFile}`,
      line: 1,
      column: 1,
      fromPack: first,
      toPack: loop.at(-2) ?? first,
      target: loop.join(" -> "),
      message: `dependencies form a cycle: ${loop.join(" -> ")}${rest}${fix}`,
    }
  })
}

const unitFindings = (workspace: Workspace): Finding[] => {
  if (workspace.packs.every((pack) => pack.units.length === 0)) return []
  const folders = new Map<string, string | undefined>()
  const folderOf = (pack: Pack, file: string): string | undefined => {
    if (!folders.has(file)) folders.set(file, unitFolder(pack, file))
    return folders.get(file)
  }
  return workspace.references.flatMap((reference) => {
    if (reference.target.kind !== "file") return []
    const pack = packOf(workspace.packs, reference.file)
    const target = reference.target.file
    if (pack === undefined || pack.units.length === 0 || packOf(workspace.packs, target) !== pack) return []
    const from = folderOf(pack, reference.file)
    const to = folderOf(pack, target)
    if (from === undefined || to === undefined || from === to) return []
    return [
      {
        rule: "unit",
        file: reference.file,
        line: reference.line,
        column: reference.column,
        fromPack: pack.name,
        toPack: pack.name,
        target,
        message: `unit ${from} imports ${target} from unit ${to}; move the code both need out of the unit folders of ${pack.name}: run ts-packwerk move ${target} <path outside the unit folders>`,
      },
    ]
  })
}

export type Measure = {
  readonly pack: string
  readonly budget: Budget
  readonly limit: number | undefined
  readonly count: number
  readonly unread: readonly Unread[]
  readonly names?: readonly string[]
  readonly doors?: readonly string[]
}

export const publicNameCount = (workspace: Workspace, pack: Pack): number =>
  publicNames(exportWalker(workspace), pack).names.size

export const lineCounts = (workspace: Workspace, packs: readonly Pack[]): Map<string, number> => {
  const counts = new Map(packs.map((pack) => [pack.name, 0]))
  if (counts.size === 0) return counts
  for (const file of workspace.files) {
    if (isTestPath(file)) continue
    const name = packOf(workspace.packs, file)?.name
    if (name === undefined || !counts.has(name)) continue
    const source = readFileSync(path.join(workspace.root, file), "utf8")
    counts.set(name, (counts.get(name) ?? 0) + lineCount(source))
  }
  return counts
}

export const measures = (workspace: Workspace, packs: readonly Pack[] = workspace.packs): Measure[] => {
  const sized = packs.filter((pack) => pack.maxLines !== undefined)
  const lines = lineCounts(workspace, sized)
  const walker = exportWalker(workspace)
  return packs.flatMap((pack): Measure[] => {
    const found: Measure[] = []
    if (pack.maxPublicNames !== undefined) {
      const door = publicNames(walker, pack)
      found.push({
        pack: pack.name,
        budget: "maxPublicNames",
        limit: pack.maxPublicNames,
        count: door.names.size,
        unread: door.unread,
        names: [...door.names],
        doors: [...pack.interfaces].filter(([face]) => face !== "testing").flatMap(([, files]) => files),
      })
    }
    if (pack.maxLines !== undefined)
      found.push({ pack: pack.name, budget: "maxLines", limit: pack.maxLines, count: lines.get(pack.name) ?? 0, unread: [] })
    return found
  })
}

export const budgetHelp: Record<Budget, (pack: string) => string> = {
  maxPublicNames: (pack) => `make the names nobody uses private; to see them, run ts-packwerk door ${pack}`,
  maxLines: (pack) =>
    `split it into nested packs: find the split with ts-packwerk graph ${pack}, then cost it with ts-packwerk plan --map <split map>, where <split map> is a map (the JSON file plan and move take: packs bottom first, then files and folders to move)`,
}

const manifestOf = (pack: string): string => (pack === "." ? manifestFile : `${pack}/${manifestFile}`)

const exportedIn = (file: string, text: string): string[] | undefined => {
  const parsed = parseFile(file, text)
  if (parsed.errors.length > 0) return undefined
  const names: string[] = []
  for (const statement of parsed.module.staticExports)
    for (const entry of statement.entries) {
      if (entry.exportName.kind === "Default") names.push("default")
      else if (entry.exportName.name === null) return undefined
      else names.push(entry.exportName.name)
    }
  return names
}

const addedSinceBudget = (root: string, measure: Measure): string[] => {
  const manifest = manifestOf(measure.pack)
  try {
    const commit = git(root, ["log", "-1", "--format=%H", "-G", budgetKeys.maxPublicNames, "--", manifest]).trim()
    if (commit === "") return []
    const before = new Set<string>()
    for (const file of measure.doors ?? []) {
      const names = exportedIn(file, git(root, ["show", `${commit}:${file}`]))
      if (names === undefined) return []
      for (const name of names) before.add(name)
    }
    return (measure.names ?? []).filter((name) => !before.has(name)).sort()
  } catch {
    return []
  }
}

const limitToName = (budget: Budget, count: number, headroom: number | undefined): string =>
  String(headroom === undefined ? count : advisedLimit(budgetKeys[budget], count, headroom))

const overHelp = (root: string, measure: Measure, headroom: number | undefined): string => {
  const next = limitToName(measure.budget, measure.count, headroom)
  if (measure.budget === "maxLines")
    return `to see what grew, run ts-packwerk health --base origin/main; if the growth is intended, raise ${budgetKeys.maxLines} to ${next} in ${manifestOf(measure.pack)}; otherwise ${budgetHelp.maxLines(measure.pack)}`
  const added = addedSinceBudget(root, measure)
  return `${added.length === 0 ? "" : `added since the budget was set: ${added.join(", ")}; `}make a name private (ts-packwerk door ${measure.pack} lists the ones nobody uses), or raise ${budgetKeys.maxPublicNames} to ${next} in ${manifestOf(measure.pack)}`
}

const budgetWhat: Record<Budget, string> = { maxPublicNames: "public names", maxLines: "non-test lines" }

const budgetRule: Record<Budget, RuleName> = { maxPublicNames: "door_budget", maxLines: "size_budget" }

const budgetFinding = (pack: string, budget: Budget, target: string, message: string): Finding => ({
  rule: budgetRule[budget],
  file: pack === "." ? manifestFile : `${pack}/${manifestFile}`,
  line: 1,
  column: 1,
  fromPack: pack,
  toPack: pack,
  target,
  message,
})

const driftFinding = (pack: string, target: string, message: string): Finding => ({
  rule: "budget_drift",
  file: pack === "." ? manifestFile : `${pack}/${manifestFile}`,
  line: 1,
  column: 1,
  fromPack: pack,
  toPack: pack,
  target,
  message,
})

const budgetFindings = (root: string, found: readonly Measure[], headroom: number | undefined): Finding[] => {
  const over = found.flatMap((measure) =>
    measure.limit !== undefined && measure.count > measure.limit
      ? [
          budgetFinding(
            measure.pack,
            measure.budget,
            budgetKeys[measure.budget],
            `${measure.pack} has ${String(measure.count)} ${budgetWhat[measure.budget]}, over its ${budgetKeys[measure.budget]} of ${String(measure.limit)}; ${overHelp(root, measure, headroom)}`,
          ),
        ]
      : [],
  )
  const drift =
    headroom === undefined
      ? []
      : found.flatMap((measure) => {
          if (measure.limit === undefined) return []
          const key = budgetKeys[measure.budget]
          const words = driftWords(key, measure.limit, measure.count, headroom)
          return words === undefined ? [] : [driftFinding(measure.pack, key, `${measure.pack} ${words}`)]
        })
  const unread = found.flatMap((measure) =>
    measure.unread.map((item) =>
      budgetFinding(
        measure.pack,
        measure.budget,
        budgetKeys[measure.budget],
        `${measure.pack} re-exports everything from ${item.specifier} (${item.file}), which ts-packwerk cannot read, so its ${budgetKeys[measure.budget]} cannot be checked; name what it re-exports instead of export *; then run ts-packwerk check`,
      ),
    ),
  )
  return [...over, ...drift, ...unread].sort(order)
}

export const budgetNotes = (found: readonly Measure[], headroom: number | undefined): string[] =>
  headroom !== undefined
    ? []
    : found.flatMap((measure) =>
        measure.limit !== undefined && measure.count < measure.limit
          ? [
              `${measure.pack} has ${String(measure.count)} ${budgetWhat[measure.budget]} under its ${budgetKeys[measure.budget]} of ${String(measure.limit)}; lower it to ${String(measure.count)}`,
            ]
          : [],
      )

const order = (left: Finding, right: Finding): number =>
  left.file.localeCompare(right.file) ||
  left.line - right.line ||
  left.column - right.column ||
  left.rule.localeCompare(right.rule)

export const findings = (workspace: Workspace, measured: readonly Measure[] = measures(workspace)): Finding[] =>
  [
    ...cycleFindings(workspace),
    ...packFindings(workspace),
    ...testingFindings(workspace),
    ...tableFindings(workspace),
    ...publicTypeFindings(workspace),
    ...pathFindings(workspace),
    ...packageFindings(workspace),
    ...unitFindings(workspace),
    ...homeFindings(workspace),
    ...layoutFindings(workspace),
    ...folderFindings(workspace),
    ...folderDriftFindings(workspace),
    ...generatedFindings(workspace),
    ...accessFindings(workspace),
    ...budgetFindings(workspace.root, measured, workspace.config.budgetHeadroom),
  ].sort(order)
