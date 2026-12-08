import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { crossDoors, type Crossings } from "./cross.ts"
import { exportWalker } from "./exports.ts"
import { namesRead } from "./names.ts"
import { lineCount } from "./positions.ts"
import { isPublic, isTestPath, packageRootOf, packOf, type Workspace } from "./workspace.ts"

export type PackMap = {
  readonly packs: readonly string[]
  readonly files: Readonly<Record<string, string>>
  readonly folders: Readonly<Record<string, string>>
}

export type Crossing = {
  readonly from: string
  readonly to: string
  readonly fromPack: string
  readonly toPack: string
  readonly typeOnly: boolean
  readonly names: readonly string[]
  readonly holders: Readonly<Record<string, string>>
}

export type PlannedPack = {
  readonly pack: string
  readonly listed: boolean
  readonly files: number
  readonly lines: number
  readonly door: readonly string[]
  readonly doorFromOutside: number
  readonly doorFromSiblings: number
  readonly dependencies: readonly string[]
  readonly public: readonly string[]
}

export type Between = { readonly from: string; readonly to: string; readonly value: number; readonly type: number }

export type ToMap = { readonly file: string; readonly pack: string; readonly reader: string | null }

export type Plan = {
  readonly moved: number
  readonly packs: readonly PlannedPack[]
  readonly crossing: number
  readonly crossingValue: number
  readonly between: readonly Between[]
  readonly upward: readonly Crossing[]
  readonly toMap: readonly ToMap[]
}

const trimmed = (entry: string): string => entry.replace(/\/$/, "")

const strings = (value: unknown): Record<string, string> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(
        Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
      )
    : {}

export const readPackMap = (text: string): PackMap => {
  const raw = JSON.parse(text) as Record<string, unknown>
  const packs = Array.isArray(raw.packs) ? raw.packs.filter((item): item is string => typeof item === "string") : []
  return { packs: packs.map(trimmed), files: strings(raw.files), folders: strings(raw.folders) }
}

export const mapProblems = (workspace: Workspace, map: PackMap): string[] => {
  const problems: string[] = []
  const known = new Set(workspace.files)
  for (const pack of map.packs) {
    if (map.packs.indexOf(pack) !== map.packs.lastIndexOf(pack)) problems.push(`${pack} is listed twice in packs`)
  }
  const there = (file: string) => known.has(file) || existsSync(path.join(workspace.root, file))
  for (const [from, to] of Object.entries(map.files)) {
    if (!there(from) && !there(to))
      problems.push(`${from} does not exist, nor does ${to}; the map is stale, so fix or remove that entry`)
  }
  const holds = (folder: string) => workspace.files.some((file) => file.startsWith(`${trimmed(folder)}/`))
  for (const [from, to] of Object.entries(map.folders)) {
    if (!holds(from) && !holds(to))
      problems.push(`${from} holds no checked file, nor does ${to}; the map is stale, so fix or remove that entry`)
  }
  return problems
}

export const destinationOf = (map: PackMap, file: string): string => {
  const named = map.files[file]
  if (named !== undefined) return named
  let best: [string, string] | undefined
  for (const [from, to] of Object.entries(map.folders)) {
    const prefix = `${trimmed(from)}/`
    if (file.startsWith(prefix) && (best === undefined || from.length > best[0].length)) best = [from, to]
  }
  return best === undefined ? file : `${trimmed(best[1])}/${file.slice(trimmed(best[0]).length + 1)}`
}

export const nearestListed = (listed: readonly string[], file: string): string | undefined => {
  let owner: string | undefined
  for (const pack of listed) {
    if (file.startsWith(`${pack}/`) && (owner === undefined || pack.length > owner.length)) owner = pack
  }
  return owner
}

export const plan = (workspace: Workspace, map: PackMap): Plan => {
  const listed = map.packs
  const rank = new Map(listed.map((pack, index) => [pack, index]))
  const product = workspace.files.filter((file) => !isTestPath(file))
  const productSet = new Set(product)
  const futureOf = new Map<string, string>()
  let moved = 0
  for (const file of workspace.files) {
    const destination = destinationOf(map, file)
    if (destination !== file && !isTestPath(file)) moved += 1
    const owner =
      nearestListed(listed, destination) ??
      packOf(workspace.packs, destination)?.name ??
      packageRootOf(workspace.packageRoots, destination) ??
      "."
    futureOf.set(file, owner)
  }
  const packOfFile = (file: string): string => futureOf.get(file) ?? "."
  const holderOf = (file: string): string =>
    packOf(workspace.packs, file)?.name ?? packageRootOf(workspace.packageRoots, file) ?? "."
  const left = new Set([
    ...product.filter((file) => destinationOf(map, file) !== file).map(holderOf),
    ...listed.map((pack) => holderOf(path.posix.dirname(pack))).filter((pack) => !rank.has(pack)),
  ])
  const planned = [...listed, ...[...left].filter((pack) => !rank.has(pack)).sort()]
  const inPlan = new Set(planned)

  const edges = new Map<string, { from: string; to: string; typeOnly: boolean; names: Set<string> }>()
  const walker = exportWalker(workspace)
  const doors = new Map(listed.map((pack) => [pack, { outside: new Set<string>(), siblings: new Set<string>() }]))
  const manifests = new Map(listed.map((pack) => [pack, { dependencies: new Set<string>(), public: new Set<string>() }]))
  const packNames = new Set([...listed, ...workspace.packs.map((pack) => pack.name)])
  const below = (from: string, to: string): boolean =>
    !from.startsWith(`${to}/`) && to !== "." && (rank.get(to) ?? -1) < (rank.get(from) ?? Infinity)
  const checked = new Set(workspace.files)
  for (const reference of workspace.references) {
    if (reference.target.kind !== "file" || !checked.has(reference.target.file)) continue
    const target = reference.target.file
    const fromPack = packOfFile(reference.file)
    const toPack = packOfFile(target)
    if (fromPack === toPack) continue
    manifests.get(toPack)?.public.add(destinationOf(map, target).slice(toPack.length + 1))
    const sameRoot =
      packageRootOf(workspace.packageRoots, reference.file) === packageRootOf(workspace.packageRoots, target)
    if (sameRoot && packNames.has(toPack) && below(fromPack, toPack)) manifests.get(fromPack)?.dependencies.add(toPack)
  }
  for (const reference of workspace.references) {
    if (reference.target.kind !== "file" || !productSet.has(reference.file)) continue
    const target = reference.target.file
    if (!productSet.has(target)) continue
    const fromPack = packOfFile(reference.file)
    const toPack = packOfFile(target)
    if (fromPack !== toPack && inPlan.has(fromPack) && inPlan.has(toPack)) {
      const key = `${reference.file}\n${target}`
      const edge = edges.get(key) ?? { from: reference.file, to: target, typeOnly: true, names: new Set<string>() }
      edge.typeOnly &&= reference.typeOnly
      for (const name of reference.names) edge.names.add(name)
      edges.set(key, edge)
    }
    for (const name of namesRead(reference.names, walker.exportsOf(target).names)) {
      let from = reference.file
      for (const hop of walker.chain(target, name)) {
        const owner = packOfFile(hop.file)
        const user = packOfFile(from)
        const door = doors.get(owner)
        if (door !== undefined && owner !== user) (rank.has(user) ? door.siblings : door.outside).add(hop.name)
        from = hop.file
      }
    }
  }

  const crossings: Crossing[] = [...edges.values()].map((edge) => ({
    from: edge.from,
    to: edge.to,
    fromPack: packOfFile(edge.from),
    toPack: packOfFile(edge.to),
    typeOnly: edge.typeOnly,
    names: [...edge.names].sort(),
    holders: Object.fromEntries(
      [...edge.names].flatMap((name) => {
        const file = walker.chain(edge.to, name).at(-1)?.file
        return file === undefined || file === edge.to ? [] : [[name, file]]
      }),
    ),
  }))
  const betweenMap = new Map<string, { from: string; to: string; value: number; type: number }>()
  for (const crossing of crossings) {
    const key = `${crossing.fromPack}\n${crossing.toPack}`
    const row = betweenMap.get(key) ?? { from: crossing.fromPack, to: crossing.toPack, value: 0, type: 0 }
    if (crossing.typeOnly) row.type += 1
    else row.value += 1
    betweenMap.set(key, row)
  }
  const pointsUp = (crossing: Crossing): boolean => {
    const from = rank.get(crossing.fromPack)
    const to = rank.get(crossing.toPack)
    if (from === undefined) return false
    if (to !== undefined) return from < to
    return crossing.toPack === "." || crossing.fromPack.startsWith(`${crossing.toPack}/`)
  }
  const upward = crossings
    .filter(pointsUp)
    .sort((left, right) => left.from.localeCompare(right.from) || left.to.localeCompare(right.to))

  const packs = planned.map((pack): PlannedPack => {
    const files = product.filter((file) => packOfFile(file) === pack)
    const lines = files.reduce((sum, file) => sum + lineCount(readFileSync(path.join(workspace.root, file), "utf8")), 0)
    const door = doors.get(pack)
    const names = door === undefined ? [] : [...new Set([...door.outside, ...door.siblings])].sort()
    return {
      pack,
      listed: rank.has(pack),
      files: files.length,
      lines,
      door: names,
      doorFromOutside: door?.outside.size ?? 0,
      doorFromSiblings: door?.siblings.size ?? 0,
      dependencies: [...(manifests.get(pack)?.dependencies ?? [])].sort(),
      public: [...(manifests.get(pack)?.public ?? [])].sort(),
    }
  })
  const readers = new Map<string, string[]>()
  for (const reference of workspace.references)
    if (reference.target.kind === "file" && reference.target.file !== reference.file)
      readers.set(reference.target.file, [...(readers.get(reference.target.file) ?? []), reference.file])
  const parents = workspace.packs.filter(
    (pack) => !rank.has(pack.name) && listed.some((item) => pack.name === "." || item.startsWith(`${pack.name}/`)),
  )
  const toMap = parents.flatMap((pack) =>
    product
      .filter((file) => packOfFile(file) === pack.name && !isPublic(pack, file))
      .flatMap((file): ToMap[] => {
        const read = [...new Set(readers.get(file) ?? [])].sort()
        const reader = read.find((item) => !(isTestPath(item) && packOfFile(item) === pack.name))
        if (read.length > 0 && reader === undefined) return []
        return [{ file, pack: pack.name, reader: reader ?? null }]
      }),
  )
  const order = (pack: string): number => planned.indexOf(pack)
  const between = [...betweenMap.values()].sort(
    (left, right) => order(left.from) - order(right.from) || order(left.to) - order(right.to),
  )
  return {
    moved,
    packs,
    crossing: crossings.length,
    crossingValue: crossings.filter((crossing) => !crossing.typeOnly).length,
    between,
    upward,
    toMap,
  }
}

const number = (value: number): string => value.toLocaleString("en-US")

const commonParent = (packs: readonly string[]): string => {
  const parts = packs.map((pack) => pack.split("/").slice(0, -1))
  const first = parts[0] ?? []
  let length = 0
  while (length < first.length && parts.every((part) => part[length] === first[length])) length += 1
  return first.slice(0, length).join("/")
}

export const shortener = (packs: readonly string[]) => {
  const parent = commonParent(packs)
  return (pack: string): string =>
    parent !== "" && pack.startsWith(`${parent}/`) ? pack.slice(parent.length + 1) : pack
}

const table = (rows: readonly (readonly string[])[]): string[] => {
  const widths = (rows[0] ?? []).map((_, column) => Math.max(...rows.map((row) => (row[column] ?? "").length)))
  return rows.map((row) =>
    row
      .map((cell, column) => (column === 0 ? cell.padEnd(widths[column] ?? 0) : cell.padStart(widths[column] ?? 0)))
      .join("  ")
      .trimEnd(),
  )
}

const valueAndType = (value: number, total: number): string => `${number(total)}, ${number(value)} of them value`

export const planText = (result: Plan, mapFile: string): string[] => {
  const listed = result.packs.filter((item) => item.listed).map((item) => item.pack)
  const short = shortener(listed)
  const parent = commonParent(listed)
  const out = (pack: string) => result.between.filter((row) => row.from === pack)
  const rows = result.packs.map((item) => {
    const uses = out(item.pack)
    const value = uses.reduce((sum, row) => sum + row.value, 0)
    const type = uses.reduce((sum, row) => sum + row.type, 0)
    return [
      item.listed ? short(item.pack) : `${item.pack} (left)`,
      number(item.files),
      number(item.lines),
      number(value),
      number(type),
      item.listed ? number(item.door.length) : "",
    ]
  })
  const lines = [
    `# plan ${mapFile}`,
    "",
    `${String(listed.length)} packs${parent === "" ? "" : ` under ${parent}`}, bottom first; ${number(result.moved)} files move`,
    ...table([["pack", "files", "lines", "value out", "type out", "door"], ...rows]),
    "",
    `imports across packs: ${valueAndType(result.crossingValue, result.crossing)}`,
    `imports up the order: ${valueAndType(
      result.upward.filter((item) => !item.typeOnly).length,
      result.upward.length,
    )}`,
    ...result.upward.map(
      (item) =>
        `  ${item.from} -> ${item.to} (${short(item.fromPack)} -> ${listed.includes(item.toPack) ? short(item.toPack) : `${item.toPack} (left)`}${item.typeOnly ? ", type" : ""})${item.names.length > 0 ? `: ${item.names.map((name) => (item.holders[name] === undefined ? name : `${name} from ${item.holders[name]}`)).join(", ")}` : ""}`,
    ),
    `doors needed: ${result.packs
      .filter((item) => item.listed)
      .map((item) => `${short(item.pack)} ${String(item.door.length)}`)
      .join(", ")}`,
    ...[...new Set(result.toMap.map((item) => item.pack))].flatMap((pack) => {
      const items = result.toMap.filter((item) => item.pack === pack)
      return [
        `left in ${pack}, to map into a nested pack: ${String(items.length)}`,
        ...items.map((item) => `  ${item.file}, read by ${item.reader ?? "no file"}`),
      ]
    }),
    "",
    "next:",
  ]
  if (result.upward.length > 0)
    lines.push("  fix each import up the order first, then run plan again; 0 value ones is the bar to move")
  const toParent = result.upward.filter((item) => !listed.includes(item.toPack))
  if (toParent.length > 0)
    lines.push(
      `  ${String(toParent.length)} of them reach files ${[...new Set(toParent.map((item) => item.toPack))].join(", ")} still holds: map every file it holds other than its public files, tests included, to the same path under a nested pack listed first in packs, such as ${parent === "" ? "core" : `${parent}/core`}, so the parent keeps only its door`,
    )
  lines.push(
    `  ts-packwerk split --map ${mapFile} --dry-run   every move, pack.yml, door and reroute the split makes, or what it refuses; nothing written`,
    `  ts-packwerk split --map ${mapFile}             move the files, write each nested pack's pack.yml and door, and point every import at the doors`,
  )
  return lines
}

export type Totals = {
  readonly packs: number
  readonly moved: number
  readonly largest: number
  readonly smallest: number
  readonly crossing: number
  readonly crossingValue: number
  readonly upward: number
  readonly upwardValue: number
  readonly doorNames: number
  readonly widestDoor: number
}

export const totals = (result: Plan): Totals => {
  const listed = result.packs.filter((item) => item.listed)
  const lines = listed.map((item) => item.lines)
  const doors = listed.map((item) => item.door.length)
  return {
    packs: listed.length,
    moved: result.moved,
    largest: Math.max(0, ...lines),
    smallest: lines.length === 0 ? 0 : Math.min(...lines),
    crossing: result.crossing,
    crossingValue: result.crossingValue,
    upward: result.upward.length,
    upwardValue: result.upward.filter((item) => !item.typeOnly).length,
    doorNames: doors.reduce((sum, size) => sum + size, 0),
    widestDoor: Math.max(0, ...doors),
  }
}

const totalRows: readonly (readonly [string, keyof Totals])[] = [
  ["packs", "packs"],
  ["files that move", "moved"],
  ["lines, largest pack", "largest"],
  ["lines, smallest pack", "smallest"],
  ["imports across packs", "crossing"],
  ["  of them value", "crossingValue"],
  ["imports up the order", "upward"],
  ["  of them value", "upwardValue"],
  ["door names, all packs", "doorNames"],
  ["door names, widest", "widestDoor"],
]

export const compareText = (named: readonly (readonly [string, Plan])[]): string[] => {
  const all = named.map(([name, result]) => [name, totals(result)] as const)
  const header = ["", ...all.map(([name]) => name)]
  const rows = totalRows.map(([label, key]) => [label, ...all.map(([, item]) => number(item[key]))])
  const packRows = named.map(([name, result]) => {
    const listed = result.packs.filter((item) => item.listed)
    const short = shortener(listed.map((item) => item.pack))
    return `${name}: ${listed.map((item) => `${short(item.pack)} ${number(item.lines)}`).join(", ")}`
  })
  return ["# compare", "", ...table([header, ...rows]), "", "lines per pack, bottom first:", ...packRows]
}

const testStem = /\.(?:test|spec)\.[cm]?[jt]sx?$/

export const moveFinal = (workspace: Workspace, map: PackMap): ((file: string) => string) => {
  const siblings = new Map<string, string>()
  const stem = (file: string) => file.replace(/\.(?:d\.ts|[cm]?[jt]sx?|json)$/, "")
  for (const [from, to] of Object.entries(map.files))
    for (const file of workspace.files) {
      const at = file.search(testStem)
      if (at >= 0 && file.slice(0, at) === stem(from) && map.files[file] === undefined) siblings.set(file, stem(to) + file.slice(at))
    }
  return (file) => {
    const named = destinationOf(map, file)
    return named !== file ? named : (siblings.get(file) ?? file)
  }
}

export const planIntoPacks = (workspace: Workspace, map: PackMap): Crossings =>
  crossDoors(workspace, moveFinal(workspace, map), { expose: false, words: false })

const counted = (amount: number, word: string): string => `${String(amount)} ${word}${amount === 1 ? "" : "s"}`

const listed = (items: readonly string[]): string => [...new Set(items)].sort().join(", ")

export const intoPacksText = (workspace: Workspace, result: Crossings, mapFile: string): string[] => {
  const pairs = [...new Set(result.moved.map((item) => `${item.source}\n${item.target}`))].map((key) => key.split("\n") as [string, string])
  const lines = [
    `# plan ${mapFile}`,
    "",
    `${counted(result.moved.length, "file")} move into packs that exist: ${pairs.map(([from, to]) => `${from} -> ${to}`).join(", ")}`,
    "",
  ]
  for (const [source, target] of pairs) {
    const through = result.through.filter((item) => item.pack === source)
    const privates = result.private.filter((item) => item.pack === source)
    const names = new Set([...through.flatMap((item) => item.names), ...privates.map((item) => item.name)])
    if (names.size > 0) {
      lines.push(`${target} -> ${source}, through ${source}'s doors: ${counted(names.size, "name")}, ${String(privates.length === 0 ? 0 : new Set(privates.map((item) => item.name)).size)} of them private`)
      const shown = [...new Set(through.flatMap((item) => item.names))].sort(byName)
      if (shown.length > 0) lines.push(`  public: ${shown.join(", ")}`)
      for (const item of privates)
        lines.push(`  private, to make public or move too: ${item.name} from ${item.holder}, read by ${item.file}`)
      const pack = workspace.packs.find((item) => item.name === target)
      if (pack !== undefined && !pack.dependencies.includes(source) && !pack.interfaceDependencies.has(source))
        lines.push(`  ${target} must list ${source} in dependencies`)
    }
    const blocked = result.blocked.filter((item) => item.into === target && item.from === source)
    if (blocked.length > 0) {
      lines.push(`${source} -> ${target}: ${counted(blocked.length, "file")} would read a moved file, which no door passes on`)
      for (const item of blocked) lines.push(`  ${item.file} reads ${item.target}`)
    }
  }
  for (const item of result.leaving) {
    lines.push(`names that leave ${item.pack}'s door: ${item.names.join(", ")}`)
    const readers = result.readers.filter((reader) => reader.names.some((name) => item.names.includes(name)))
    for (const pack of [...new Set(readers.map((reader) => reader.pack))].sort()) {
      for (const how of ["here", "door", "whole"] as const) {
        const files = readers.filter((reader) => reader.pack === pack && reader.how === how).map((reader) => reader.file)
        if (files.length === 0) continue
        const door = readers.find((reader) => reader.pack === pack && reader.how === how)?.door
        lines.push(
          how === "here"
            ? `  read from ${pack}: ${listed(files)}, which will import ${item.to}`
            : how === "door"
              ? `  read from ${pack}: ${listed(files)}, which need ${door ?? "a door"} to export them; move --expose does that`
              : `  read whole from ${pack}: ${listed(files)}; check what each needs`,
        )
      }
    }
  }
  for (const item of result.untyped)
    lines.push(`${item.pack} enforces written types on its public names: to make ${item.file} public, write the types of ${item.names.join(", ")}`)
  for (const item of result.shrinkable)
    lines.push(`${item.pack}'s door exports ${item.names.join(", ")}, which no other pack reads after the move`)
  lines.push("", "next:")
  if (result.blocked.length > 0) lines.push("  move every file that reads a moved file, or leave the file where it is")
  if (result.private.length > 0 || result.readers.some((reader) => reader.how === "door"))
    lines.push("  make each private name public, or let move --expose do it")
  lines.push(`  ts-packwerk move --map ${mapFile} --dry-run   every edit; with --expose, the names it makes public`)
  return lines
}

const byName = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

export const intoPacksJson = (result: Crossings): object => ({
  moved: result.moved,
  through: result.through,
  private: result.private,
  blocked: result.blocked,
  leaving: result.leaving,
  readers: result.readers,
  shrinkable: result.shrinkable,
  untyped: result.untyped,
})
