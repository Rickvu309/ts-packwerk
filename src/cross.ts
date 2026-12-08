import { readFileSync } from "node:fs"
import path from "node:path"
import type { StaticImport } from "oxc-parser"
import YAML, { isMap, isSeq, type YAMLMap } from "yaml"
import { publicNames } from "./door.ts"
import { exportWalker, type ExportWalker } from "./exports.ts"
import { specifierOf } from "./generate.ts"
import type { ImportExtension } from "./generated-manifest.ts"
import { manifestFile } from "./manifests.ts"
import { everyName, everyValue, namesRead } from "./names.ts"
import { exportTarget } from "./package-exports.ts"
import { parseFile } from "./parsed.ts"
import { lineStarts } from "./positions.ts"
import { typeGapsIn } from "./public-types.ts"
import { trackedFiles } from "./tracked.ts"
import { typeImportsIn } from "./type-imports.ts"
import { isPublic, isTestPath, packageRootOf, packOf, type Pack, type Reference, type Workspace } from "./workspace.ts"

export type Edit = { readonly start: number; readonly end: number; readonly text: string }

export type Moved = { readonly from: string; readonly to: string; readonly source: string; readonly target: string }

export type Through = { readonly file: string; readonly line: number; readonly pack: string; readonly door: string; readonly names: readonly string[] }

export type Private = {
  readonly file: string
  readonly line: number
  readonly pack: string
  readonly name: string
  readonly holder: string
  readonly door: string | undefined
}

export type Blocked = { readonly file: string; readonly line: number; readonly target: string; readonly from: string; readonly into: string }

export type Leaving = { readonly pack: string; readonly door: string; readonly names: readonly string[]; readonly file: string; readonly to: string }

export type LeavingReader = {
  readonly file: string
  readonly line: number
  readonly pack: string
  readonly names: readonly string[]
  readonly how: "here" | "door" | "whole"
  readonly door: string | undefined
}

export type Exposed = { readonly door: string; readonly names: readonly string[] }

export type MadePublic = { readonly pack: string; readonly files: readonly string[] }

export type Note = { readonly file: string; readonly line: number; readonly note: string }

export type Crossings = {
  readonly moved: readonly Moved[]
  readonly through: readonly Through[]
  readonly private: readonly Private[]
  readonly blocked: readonly Blocked[]
  readonly leaving: readonly Leaving[]
  readonly readers: readonly LeavingReader[]
  readonly exposed: readonly Exposed[]
  readonly madePublic: readonly MadePublic[]
  readonly warnings: readonly string[]
  readonly shrinkable: readonly { readonly pack: string; readonly names: readonly string[] }[]
  readonly untyped: readonly { readonly pack: string; readonly file: string; readonly names: readonly string[] }[]
  readonly problems: readonly string[]
  readonly notes: readonly Note[]
  readonly edits: ReadonlyMap<string, readonly Edit[]>
  readonly manifests: ReadonlyMap<string, (text: string) => string>
  readonly manifestNotes: readonly { readonly file: string; readonly note: string }[]
  readonly taken: ReadonlySet<string>
}

type Route = { readonly spec: string; readonly name: string; readonly type: boolean; readonly target: string; readonly moved: Moved }

const byText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

const isRelative = (spec: string): boolean => spec.startsWith("./") || spec.startsWith("../")

const styleOf = (spec: string): ImportExtension =>
  /\.[cm]?jsx?$/.test(spec) ? "js" : /\.[cm]?tsx?$/.test(spec) ? "ts" : "none"

const stemOf = (file: string): string => file.replace(/\.d\.[cm]?ts$/, "").replace(/\.[cm]?[jt]sx?$/, "")

const relativeTo = (pack: string, file: string): string => (pack === "." ? file : path.posix.relative(pack, file))

const manifestOf = (pack: string): string => (pack === "." ? manifestFile : `${pack}/${manifestFile}`)

const faceFiles = (pack: Pack, test: boolean, known?: ReadonlySet<string>): string[] => {
  const faces = [...pack.interfaces].map(([face, files]) => [face, known === undefined ? files : files.filter((file) => known.has(file))] as const)
  return [
    ...faces.filter(([face]) => face !== "testing").flatMap(([, files]) => files),
    ...(test ? faces.filter(([face]) => face === "testing").flatMap(([, files]) => files) : []),
  ]
}

const doorOf = (pack: Pack, test: boolean, known?: ReadonlySet<string>): string | undefined => {
  const faces = [...pack.interfaces].map(([face, files]) => [face, known === undefined ? files : files.filter((file) => known.has(file))] as const)
  const declared = new Set(pack.doors.map((door) => door.file))
  const single = (files: readonly string[] | undefined): string | undefined =>
    files === undefined ? undefined : (files.find((file) => declared.has(file)) ?? (files.length === 1 ? files[0] : undefined))
  const runtime = single(faces.find(([face]) => face !== "testing")?.[1])
  return test ? (single(faces.find(([face]) => face === "testing")?.[1]) ?? runtime) : runtime
}

const holds = (parent: Pack, nested: Pack): boolean => parent !== nested && (parent.name === "." || nested.name.startsWith(`${parent.name}/`))

const packageOf = (spec: string): string => spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/")

const addPublic = (file: string) => (text: string): string => {
  const document = YAML.parseDocument(text)
  const declared = document.get("public", true)
  const list = isMap(declared) ? declared.items.find((item) => scalar(item.key) !== "testing")?.value : declared
  if (!isSeq(list) || list.range === undefined || list.range === null) return text
  const held = list.items.map(scalar)
  if (held.includes(file)) return text
  const last = list.items.at(-1)
  const range = YAML.isNode(last) ? last.range : undefined
  const oneLine = !text.slice(list.range[0], list.range[1]).includes("\n")
  if (list.flow === true && (oneLine || range === undefined || range === null))
    return `${text.slice(0, list.range[0])}[${[...held, file].join(", ")}]${text.slice(list.range[1])}`
  if (range === undefined || range === null) return text
  const indent = text.slice(lineStartOf(text, range[0]), range[0])
  if (list.flow !== true) return `${text.slice(0, lineEndAfter(text, range[1] - 1))}${indent}${file}\n${text.slice(lineEndAfter(text, range[1] - 1))}`
  const comma = /^\s*,/.test(text.slice(range[1]))
  return comma
    ? `${text.slice(0, lineEndAfter(text, range[1] - 1))}${indent}${file},\n${text.slice(lineEndAfter(text, range[1] - 1))}`
    : `${text.slice(0, range[1])},\n${indent}${file}${text.slice(range[1])}`
}

const lineEndAfter = (text: string, at: number): number => {
  const end = text.indexOf("\n", at)
  return end < 0 ? text.length : end + 1
}

const lineStartOf = (text: string, at: number): number => text.lastIndexOf("\n", at - 1) + 1

const doorMap = (document: YAML.Document, key: string): YAMLMap | undefined => {
  const found = document.getIn(["door", key], true)
  return isMap(found) ? found : undefined
}

const scalar = (node: unknown): string => String(YAML.isScalar(node) ? node.value : node)

const removeSource = (doorKey: string, source: string) => (text: string): string => {
  const document = YAML.parseDocument(text)
  const sources = doorMap(document, doorKey)
  const pair = sources?.items.find((item) => scalar(item.key) === source)
  const start = YAML.isNode(pair?.key) ? pair.key.range?.[0] : undefined
  const end = YAML.isNode(pair?.value) ? pair.value.range?.[1] : undefined
  if (start === undefined || end === undefined) return text
  return text.slice(0, lineStartOf(text, start)) + text.slice(lineEndAfter(text, end - 1))
}

const addName = (doorKey: string, source: string, name: string) => (text: string): string => {
  const document = YAML.parseDocument(text)
  const sources = doorMap(document, doorKey)
  if (sources === undefined) return text
  const pair = sources.items.find((item) => scalar(item.key) === source)
  if (pair !== undefined && YAML.isNode(pair.value) && pair.value.range !== undefined && pair.value.range !== null) {
    const held = isSeq(pair.value) ? pair.value.items.map(scalar) : []
    if (held.includes(name)) return text
    const [start, end] = pair.value.range
    return `${text.slice(0, start)}[${[...held, name].join(", ")}]${text.slice(end)}`
  }
  const keys = sources.items.flatMap((item) => (YAML.isNode(item.key) && item.key.range ? [{ key: scalar(item.key), at: item.key.range[0], end: YAML.isNode(item.value) ? (item.value.range?.[1] ?? item.key.range[1]) : item.key.range[1] }] : []))
  const first = keys[0]
  if (first === undefined) return text
  const indent = text.slice(lineStartOf(text, first.at), first.at)
  const line = `${indent}${source}: [${name}]\n`
  const after = keys.find((item) => byText(item.key, source) > 0)
  const at = after === undefined ? lineEndAfter(text, (keys.at(-1)?.end ?? first.end) - 1) : lineStartOf(text, after.at)
  return text.slice(0, at) + line + text.slice(at)
}

const readJson = (file: string): Record<string, unknown> | undefined => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
  } catch {
    return undefined
  }
}

export const crossDoors = (
  workspace: Workspace,
  finalOf: (file: string) => string,
  options: { readonly expose: boolean; readonly words: boolean; readonly allowViolations?: boolean },
  walker: ExportWalker = exportWalker(workspace),
): Crossings => {
  const { root, packs } = workspace
  const known = new Set(workspace.files)
  const landed = packs.map((pack) => ({ pack, folder: path.posix.dirname(finalOf(manifestOf(pack.name))) }))
  const packAt = (file: string): Pack | undefined => {
    let owner: { pack: Pack; folder: string } | undefined
    for (const item of landed) {
      const inside = item.folder === "." || file.startsWith(`${item.folder}/`)
      if (inside && (owner === undefined || owner.folder === "." || item.folder.length > owner.folder.length)) owner = item
    }
    return owner?.pack
  }
  const moved: Moved[] = []
  for (const file of workspace.files) {
    const to = finalOf(file)
    if (to === file) continue
    const source = packOf(packs, file)
    const target = packAt(to)
    if (source === undefined || target === undefined || source === target) continue
    moved.push({ from: file, to, source: source.name, target: target.name })
  }
  const empty: Crossings = {
    moved,
    through: [],
    private: [],
    blocked: [],
    leaving: [],
    readers: [],
    exposed: [],
    madePublic: [],
    warnings: [],
    shrinkable: [],
    untyped: [],
    problems: [],
    notes: [],
    edits: new Map(),
    manifests: new Map(),
    manifestNotes: [],
    taken: new Set(),
  }
  if (moved.length === 0) return empty
  const crossing = new Map(moved.map((item) => [item.from, item]))
  const crossingFrom = new Map(moved.map((item) => [item.to, item.from]))
  const packNamed = new Map(packs.map((pack) => [pack.name, pack]))
  const ownerOf = (file: string): Pack | undefined => packOf(packs, file)
  const finalPack = (file: string): string | undefined => packAt(finalOf(file))?.name
  const sources = new Map<string, string>()
  const textOf = (file: string): string => {
    const known = sources.get(file)
    if (known !== undefined) return known
    const text = readFileSync(path.join(root, file), "utf8")
    sources.set(file, text)
    return text
  }

  const bindingOf = (file: string, name: string): string => {
    const hop = walker.chain(file, name).at(-1)
    return hop === undefined ? `${file}#${name}` : `${hop.file}#${hop.name}`
  }
  const doorBindings = new Map<string, Map<string, { name: string; type: boolean }>>()
  const bindingsOf = (door: string) => {
    const known = doorBindings.get(door)
    if (known !== undefined) return known
    const found = new Map<string, { name: string; type: boolean }>()
    for (const item of walker.exportsOf(door).names) {
      const key = bindingOf(door, item.name)
      if (!found.has(key)) found.set(key, { name: item.name, type: item.type })
    }
    doorBindings.set(door, found)
    return found
  }
  const typeOf = (file: string, name: string): boolean =>
    walker.exportsOf(file).names.find((item) => item.name === name)?.type ?? false

  const referencesTo = new Map<string, Reference[]>()
  for (const reference of workspace.references)
    if (reference.target.kind === "file")
      referencesTo.set(reference.target.file, [...(referencesTo.get(reference.target.file) ?? []), reference])
  const styles = new Map<string, Map<ImportExtension, number>>()
  for (const reference of workspace.references) {
    if (!isRelative(reference.specifier)) continue
    for (const key of [reference.file, `pack ${ownerOf(reference.file)?.name ?? "."}`]) {
      const counts = styles.get(key) ?? new Map<ImportExtension, number>()
      counts.set(styleOf(reference.specifier), (counts.get(styleOf(reference.specifier)) ?? 0) + 1)
      styles.set(key, counts)
    }
  }
  const mostOf = (counts: ReadonlyMap<ImportExtension, number> | undefined): ImportExtension | undefined =>
    [...(counts ?? [])].sort(([, left], [, right]) => right - left)[0]?.[0]
  const styleIn = (file: string): ImportExtension =>
    mostOf(styles.get(file)) ?? mostOf(styles.get(`pack ${ownerOf(file)?.name ?? "."}`)) ?? workspace.config.importExtension
  const styleFor = (reference: Reference): ImportExtension =>
    isRelative(reference.specifier) ? styleOf(reference.specifier) : styleIn(reference.file)

  const doorSpec = (landing: string, door: string, style: ImportExtension): string | undefined => {
    const home = packageRootOf(workspace.packageRoots, landing)
    const doorHome = packageRootOf(workspace.packageRoots, door)
    const written = new Map<string, number>()
    for (const reference of referencesTo.get(door) ?? [])
      if (!isRelative(reference.specifier) && packageRootOf(workspace.packageRoots, reference.file) === home)
        written.set(reference.specifier, (written.get(reference.specifier) ?? 0) + 1)
    const best = [...written].sort(([, left], [, right]) => right - left)[0]?.[0]
    if (best !== undefined) return best
    if (home !== doorHome && doorHome !== undefined) {
      const manifest = readJson(path.join(root, doorHome, "package.json"))
      const name = manifest?.name
      if (manifest !== undefined && typeof name === "string") {
        const exported = manifest.exports
        const keys = typeof exported === "object" && exported !== null && Object.keys(exported).some((key) => key.startsWith(".")) ? Object.keys(exported) : ["."]
        const inside = stemOf(path.posix.relative(doorHome, door))
        const tail = (file: string) => file.split("/").slice(1).join("/")
        for (const key of keys.filter((item) => !item.includes("*"))) {
          const target = exportTarget(manifest, key)
          if (target === undefined) continue
          const stem = stemOf(path.posix.normalize(target))
          if (stem === inside || tail(stem) === tail(inside) || stem === tail(inside))
            return key === "." ? name : `${name}${key.slice(1)}`
        }
      }
    }
    return home === doorHome ? specifierOf(landing, door, style) : undefined
  }
  const outside = (where: string, door: string): string =>
    `${where} would import ${door}, in another package, and ${packageRootOf(workspace.packageRoots, door) ?? "."}/package.json exports no path to it; add it to that package's exports, then run the same move`

  const problems: string[] = []
  const notes: Note[] = []
  const through: Through[] = []
  const privates: Private[] = []
  const blocked: Blocked[] = []
  const leaving: Leaving[] = []
  const readers: LeavingReader[] = []
  const exposedNames = new Map<string, Set<string>>()
  const appended = new Map<string, Map<string, { names: string[]; types: boolean[] }>>()
  const manifestNotes: { file: string; note: string }[] = []
  const manifests = new Map<string, ((text: string) => string)[]>()
  const routes = new Map<Reference, Map<string, Route>>()
  const keepRest = new Set<Reference>()
  const again = "run the same move with --expose to do that"
  const warnings: string[] = []
  const costly = (text: string, fix: string) => {
    if (options.allowViolations === true || !options.expose) warnings.push(`${text}; ${fix}`)
    else problems.push(`${text}; ${fix}, or add --allow-violations to write it and let check report it`)
  }

  const untyped = new Map<string, { pack: string; file: string; names: string[] }>()
  const needsTypes = (pack: Pack, file: string) => {
    if (!pack.enforcePublicTypes || untyped.has(file) || !known.has(file)) return
    const already = new Set(workspace.typeGaps.filter((gap) => gap.file === file).map((gap) => gap.name))
    const names = typeGapsIn(file, textOf(file)).map((gap) => gap.name).filter((name) => !already.has(name))
    if (names.length > 0) untyped.set(file, { pack: pack.name, file, names })
  }

  const changeManifest = (pack: string, change: (text: string) => string) =>
    manifests.set(manifestOf(pack), [...(manifests.get(manifestOf(pack)) ?? []), change])

  const expose = (pack: Pack, door: string, landed: string, name: string, type: boolean): boolean => {
    const taken = walker.exportsOf(door).names.find((item) => item.name === name)
    if (taken !== undefined) {
      if (bindingOf(door, name) === `${crossingFrom.get(landed) ?? landed}#${name}`) return true
      problems.push(`${door} already exports another ${name}; rename one of them, then run the same move`)
      return false
    }
    const names = exposedNames.get(door) ?? new Set<string>()
    if (names.has(name)) return true
    needsTypes(pack, crossingFrom.get(landed) ?? landed)
    names.add(name)
    exposedNames.set(door, names)
    const declared = pack.doors.some((item) => item.file === door)
    if (declared) {
      changeManifest(pack.name, addName(relativeTo(pack.name, door), relativeTo(pack.name, landed), name))
      manifestNotes.push({ file: manifestOf(pack.name), note: `door ${relativeTo(pack.name, door)}: add ${name} under ${relativeTo(pack.name, landed)}` })
    }
    const doorStyle = styleIn(door)
    const bySpec = appended.get(door) ?? new Map<string, { names: string[]; types: boolean[] }>()
    const spec = specifierOf(door, landed, doorStyle)
    const held = bySpec.get(spec) ?? { names: [], types: [] }
    bySpec.set(spec, { names: [...held.names, name], types: [...held.types, type] })
    appended.set(door, bySpec)
    return true
  }

  const madePublic = new Map<string, Set<string>>()
  const makePublic = (pack: Pack, file: string) => {
    const files = madePublic.get(pack.name) ?? new Set<string>()
    if (files.has(file)) return
    files.add(file)
    madePublic.set(pack.name, files)
    changeManifest(pack.name, addPublic(relativeTo(pack.name, file)))
    manifestNotes.push({ file: manifestOf(pack.name), note: `public: add ${relativeTo(pack.name, file)}` })
    needsTypes(pack, crossingFrom.get(file) ?? file)
  }
  const publicList = (pack: Pack): string[] => faceFiles(pack, false, known)

  const hidden = new Map<string, { names: string[]; pack: string; door: string | undefined }>()
  for (const reference of workspace.references) {
    const item = crossing.get(reference.file)
    if (item === undefined || reference.target.kind !== "file") continue
    const target = reference.target.file
    if (crossing.has(target)) continue
    const owner = ownerOf(target)?.name
    const source = packNamed.get(item.source)
    const destination = packNamed.get(item.target)
    if (source === undefined || destination === undefined) continue
    if (owner === item.target) {
      const route = new Map<string, Route>()
      const read = namesRead(reference.names, walker.exportsOf(target).names)
      if (!faceFiles(destination, true, known).includes(target) || reference.names.includes(everyName) || reference.names.includes(everyValue)) continue
      for (const name of read) {
        const hop = walker.chain(target, name).at(-1)
        if (hop === undefined || ownerOf(hop.file)?.name !== item.target || hop.file === target) continue
        route.set(name, { spec: specifierOf(item.to, hop.file, styleFor(reference)), name: hop.name, type: typeOf(target, name), target: hop.file, moved: item })
      }
      if (route.size === read.length && route.size > 0) routes.set(reference, route)
      continue
    }
    if (owner !== item.source) continue
    const crossPackage = packageRootOf(workspace.packageRoots, item.to) !== packageRootOf(workspace.packageRoots, target)
    if (!source.enforcePrivacy && !crossPackage) continue
    if (source.enforcePrivacy && holds(source, destination)) {
      const route = new Map<string, Route>()
      const stays = new Map<string, string[]>()
      const read = namesRead(reference.names, walker.exportsOf(target).names)
      for (const name of read) {
        const hop = walker.chain(target, name).at(-1) ?? { file: target, name }
        const into = crossing.get(hop.file)?.to ?? hop.file
        if (packAt(into)?.name === item.target)
          route.set(name, { spec: specifierOf(item.to, into, styleFor(reference)), name: hop.name, type: typeOf(target, name), target: into, moved: item })
        else stays.set(hop.file, [...(stays.get(hop.file) ?? []), name])
      }
      for (const [holder, names] of stays)
        problems.push(
          `${reference.file}:${String(reference.line)} reads ${names.join(", ")} from ${holder}, which stays in ${item.source}, the pack that holds ${item.target}; a nested pack never imports its parent: move ${holder} into ${item.target} too, or leave ${item.from} in ${item.source}`,
        )
      if (stays.size === 0 && route.size === read.length && route.size > 0) routes.set(reference, route)
      continue
    }
    const test = isTestPath(reference.file)
    if (reference.names.includes("default")) {
      problems.push(`${reference.file}:${String(reference.line)} imports the default export of ${target}, which a door cannot pass on; export it by name, then run the same move`)
      continue
    }
    const read = namesRead(reference.names, walker.exportsOf(target).names)
    const faces = faceFiles(source, test, known)
    const route = new Map<string, Route>()
    const doorNames = new Map<string, string[]>()
    for (const name of read) {
      const binding = bindingOf(target, name)
      let found: { door: string; name: string; type: boolean } | undefined
      for (const door of faces) {
        const exported = bindingsOf(door).get(binding)
        if (exported !== undefined) {
          found = { door, ...exported }
          break
        }
      }
      if (found === undefined) {
        const hop = walker.chain(target, name).at(-1) ?? { file: target, name }
        const door = doorOf(source, test, known)
        privates.push({ file: reference.file, line: reference.line, pack: item.source, name, holder: hop.file, door })
        needsTypes(source, hop.file)
        if (!options.expose || door === undefined) {
          const key = `${reference.file}:${String(reference.line)}\n${hop.file}`
          hidden.set(key, { names: [...(hidden.get(key)?.names ?? []), name], pack: item.source, door })
          continue
        }
        const type = typeOf(target, name)
        if (!expose(source, door, hop.file, hop.name, type)) continue
        found = { door, name: hop.name, type }
      }
      doorNames.set(found.door, [...(doorNames.get(found.door) ?? []), found.name])
      const spec = doorSpec(item.to, found.door, styleFor(reference))
      if (spec === undefined) {
        problems.push(outside(`${item.to} (now ${item.from})`, found.door))
        continue
      }
      route.set(name, { spec, name: found.name, type: found.type, target: found.door, moved: item })
    }
    for (const [door, names] of doorNames)
      through.push({ file: reference.file, line: reference.line, pack: item.source, door, names: [...new Set(names)].sort(byText) })
    if (route.size === read.length) routes.set(reference, route)
  }

  for (const [key, { names, pack, door }] of hidden) {
    const [where, holder] = key.split("\n")
    const one = names.length === 1
    const holderPack = packNamed.get(pack)
    const files = holderPack === undefined ? [] : publicList(holderPack)
    const fix =
      door !== undefined
        ? `make ${one ? "it" : "them"} public in ${door} (${again}) or move ${holder ?? ""} too`
        : files.length > 0
          ? `${pack} has no single door to add ${one ? "it" : "them"} to (its public files are ${files.join(", ")}): make ${holder ?? ""} public in ${manifestOf(pack)}, or move ${holder ?? ""} too`
          : `give ${pack} a public file or move ${holder ?? ""} too`
    problems.push(`${where ?? ""} imports ${names.join(", ")} from ${holder ?? ""}, which ${one ? "is" : "are"} private to ${pack}; ${fix}`)
  }

  const leavingAt = new Map<string, Map<string, { file: string; name: string }>>()
  const passing = new Map<string, Map<string, { file: string; name: string }>>()
  for (const pack of new Set(moved.map((item) => item.source))) {
    const source = packNamed.get(pack)
    if (source === undefined) continue
    for (const door of faceFiles(source, true, known)) {
      for (const exported of walker.exportsOf(door).names) {
        const hop = walker.chain(door, exported.name).find((step) => crossing.has(step.file))
        if (hop === undefined) continue
        const into = packNamed.get(crossing.get(hop.file)?.target ?? "")
        const bucket = into !== undefined && holds(source, into) ? passing : leavingAt
        const held = bucket.get(door) ?? new Map<string, { file: string; name: string }>()
        held.set(exported.name, hop)
        bucket.set(door, held)
      }
    }
  }
  for (const [door, names] of passing) {
    const pack = ownerOf(door)
    if (pack === undefined) continue
    const declared = pack.doors.some((item) => item.file === door)
    for (const file of new Set([...names.values()].map((item) => item.file))) {
      const item = crossing.get(file)
      const into = packNamed.get(item?.target ?? "")
      if (item === undefined || into === undefined) continue
      const here = [...names].filter(([, hop]) => hop.file === file)
      const listed = doorOf(into, false, known) === undefined && publicList(into).length > 0
      if (listed && !options.expose) {
        problems.push(
          `${door} exports ${here.map(([name]) => name).join(", ")} from ${file}, which would move into ${item.target}, where ${pack.name} may reach only a public file; make ${item.to} public in ${manifestOf(item.target)} (${again}) or leave ${file} in ${pack.name}`,
        )
        continue
      }
      if (listed) makePublic(into, item.to)
      const nestedDoor = listed ? item.to : doorOf(into, false, known)
      if (nestedDoor === undefined) {
        problems.push(
          `${door} exports ${here.map(([name]) => name).join(", ")} from ${file}, which would move into ${item.target}, a pack with no single door to pass ${here.length === 1 ? "it" : "them"} on; declare its door: in ${manifestOf(item.target)}, or leave ${file} in ${pack.name}`,
        )
        continue
      }
      for (const [exportedName, hop] of listed ? [] : here) {
        if (bindingsOf(nestedDoor).has(`${file}#${hop.name}`)) continue
        if (!options.expose) {
          problems.push(
            `${door} exports ${exportedName} from ${file}, which would move into ${item.target}, whose door does not export it; make it public in ${nestedDoor} (${again}) or leave ${file} in ${pack.name}`,
          )
          continue
        }
        expose(into, nestedDoor, item.to, hop.name, typeOf(door, exportedName))
      }
      for (const reference of workspace.references) {
        if (reference.file !== door || reference.target.kind !== "file" || reference.target.file !== file) continue
        const route = new Map<string, Route>()
        for (const name of namesRead(reference.names, walker.exportsOf(file).names))
          route.set(name, { spec: specifierOf(door, nestedDoor, styleOf(reference.specifier)), name, type: typeOf(file, name), target: nestedDoor, moved: item })
        routes.set(reference, route)
      }
      if (declared) {
        changeManifest(pack.name, removeSource(relativeTo(pack.name, door), relativeTo(pack.name, file)))
        for (const [exportedName, hop] of here)
          changeManifest(pack.name, addName(relativeTo(pack.name, door), relativeTo(pack.name, nestedDoor), hop.name === exportedName ? exportedName : `${hop.name} as ${exportedName}`))
        manifestNotes.push({ file: manifestOf(pack.name), note: `door ${relativeTo(pack.name, door)}: ${relativeTo(pack.name, file)} -> ${relativeTo(pack.name, nestedDoor)}` })
      }
    }
  }
  const deletions = new Map<string, Edit[]>()
  for (const [door, names] of leavingAt) {
    const pack = ownerOf(door)
    if (pack === undefined) continue
    const declared = pack.doors.some((item) => item.file === door)
    for (const file of new Set([...names.values()].map((item) => item.file))) {
      const item = crossing.get(file)
      if (item === undefined) continue
      leaving.push({
        pack: pack.name,
        door,
        names: [...names].filter(([, hop]) => hop.file === file).map(([name]) => name).sort(byText),
        file,
        to: item.to,
      })
      if (declared) {
        changeManifest(pack.name, removeSource(relativeTo(pack.name, door), relativeTo(pack.name, file)))
        manifestNotes.push({ file: manifestOf(pack.name), note: `door ${relativeTo(pack.name, door)}: drop ${relativeTo(pack.name, file)}` })
      }
      const text = textOf(door)
      const parsed = parseFile(door, text)
      const starts = lineStarts(text)
      for (const reference of workspace.references) {
        if (reference.file !== door || reference.target.kind !== "file" || reference.target.file !== file) continue
        const offset = (starts[reference.line - 1] ?? 0) + reference.column - 1
        const statement =
          parsed.module.staticExports.find((node) => node.entries.some((entry) => entry.moduleRequest?.start === offset)) ??
          parsed.module.staticImports.find((node) => node.moduleRequest.start === offset)
        if (statement === undefined) continue
        deletions.set(door, [...(deletions.get(door) ?? []), { start: lineStartOf(text, statement.start), end: lineEndAfter(text, statement.end - 1), text: "" }])
        keepRest.add(reference)
      }
    }
  }

  for (const [door, names] of leavingAt) {
    for (const reference of referencesTo.get(door) ?? []) {
      if (reference.file === door) continue
      const read = namesRead(reference.names, walker.exportsOf(door).names).filter((name) => names.has(name))
      if (read.length === 0) continue
      const whole = reference.names.includes(everyName) || reference.names.includes(everyValue)
      const pack = finalPack(reference.file) ?? "."
      const first = names.get(read[0] ?? "")
      const item = first === undefined ? undefined : crossing.get(first.file)
      if (item === undefined) continue
      const where = `${reference.file}:${String(reference.line)}`
      if (whole) {
        readers.push({ file: reference.file, line: reference.line, pack, names: read, how: "whole", door: undefined })
        notes.push({ file: reference.file, line: reference.line, note: `reads the whole namespace of ${reference.specifier}, which no longer holds ${read.join(", ")}` })
        continue
      }
      const route = new Map<string, Route>()
      const destination = packNamed.get(item.target)
      if (pack === item.target || destination?.enforcePrivacy === false) {
        for (const name of read) {
          const hop = names.get(name)
          if (hop === undefined) continue
          const landed = crossing.get(hop.file)?.to ?? hop.file
          route.set(name, { spec: specifierOf(finalOf(reference.file), landed, styleFor(reference)), name: hop.name, type: typeOf(door, name), target: landed, moved: item })
        }
        readers.push({ file: reference.file, line: reference.line, pack, names: read, how: "here", door: undefined })
      } else {
        const into = destination === undefined ? undefined : doorOf(destination, false, known)
        readers.push({ file: reference.file, line: reference.line, pack, names: read, how: "door", door: into })
        const one = read.length === 1
        if (destination !== undefined && into === undefined && pack !== item.source && publicList(destination).length > 0) {
          if (!options.expose) {
            problems.push(
              `${where} reads ${read.join(", ")} from ${item.source}'s door, and after the move ${one ? "it lives" : "they live"} in ${item.to}, in ${item.target}, which has no single door; make ${item.to} public in ${manifestOf(item.target)} (${again}) or leave ${item.from} in ${item.source}`,
            )
            continue
          }
          for (const name of read) {
            const hop = names.get(name)
            if (hop === undefined) continue
            const landed = crossing.get(hop.file)?.to ?? hop.file
            const spec = doorSpec(finalOf(reference.file), landed, styleFor(reference))
            if (spec === undefined) {
              problems.push(outside(where, landed))
              continue
            }
            makePublic(destination, landed)
            route.set(name, { spec, name: hop.name, type: typeOf(door, name), target: landed, moved: item })
          }
        } else if (pack === item.source || destination === undefined || into === undefined) {
          problems.push(`${where} reads ${read.join(", ")} from ${item.source}'s door, which would move into ${item.target}; move ${reference.file} too, or leave ${item.from} in ${item.source}`)
          continue
        } else if (!options.expose) {
          problems.push(
            `${where} reads ${read.join(", ")} from ${item.source}'s door, and after the move ${read.length === 1 ? "it lives" : "they live"} in ${item.target}, whose door does not export ${read.length === 1 ? "it" : "them"}; make ${read.length === 1 ? "it" : "them"} public in ${into} (${again}) or leave ${item.from} in ${item.source}`,
          )
          continue
        }
        for (const name of into === undefined || destination === undefined ? [] : read) {
          const hop = names.get(name)
          if (hop === undefined || into === undefined || destination === undefined) continue
          const landed = crossing.get(hop.file)?.to ?? hop.file
          const type = typeOf(door, name)
          const spec = doorSpec(finalOf(reference.file), into, styleFor(reference))
          if (spec === undefined) {
            problems.push(outside(where, into))
            continue
          }
          if (!expose(destination, into, landed, hop.name, type)) continue
          route.set(name, { spec, name: hop.name, type, target: into, moved: item })
        }
      }
      if (route.size > 0) {
        routes.set(reference, route)
        keepRest.add(reference)
      }
    }
  }

  const pathReaders: { file: string; line: number; moved: Moved }[] = []
  for (const item of moved) {
    if (leavingAt.has(item.from) || passing.has(item.from)) continue
    const destination = packNamed.get(item.target)
    if (destination === undefined || !destination.enforcePrivacy || isPublic(destination, item.to)) continue
    const into = doorOf(destination, false, known)
    const listed = into === undefined && publicList(destination).length > 0
    for (const reference of referencesTo.get(item.from) ?? []) {
      if (crossing.has(reference.file) || leavingAt.has(reference.file) || passing.has(reference.file)) continue
      const pack = finalPack(reference.file)
      if (pack === undefined || pack === item.target) continue
      blocked.push({ file: reference.file, line: reference.line, target: item.from, from: pack, into: item.target })
      const where = `${reference.file}:${String(reference.line)}`
      if (listed) {
        if (!options.expose) {
          problems.push(
            `${where} imports ${item.from}, which would move into ${item.target}, where ${pack} may reach only a public file; move ${reference.file} too, make ${item.to} public in ${manifestOf(item.target)} (${again}), or leave ${item.from} in ${item.source}`,
          )
          continue
        }
        makePublic(destination, item.to)
        pathReaders.push({ file: reference.file, line: reference.line, moved: item })
        continue
      }
      if (!options.expose || into === undefined) {
        problems.push(
          `${where} imports ${item.from}, which would move into ${item.target}, where ${pack} may reach only a door; move ${reference.file} too, ${into === undefined ? "" : `make what it reads public in ${into} (${again}), `}or leave ${item.from} in ${item.source}`,
        )
        continue
      }
      if (reference.names.includes("default")) {
        problems.push(`${where} imports the default export of ${item.from}, which a door cannot pass on; export it by name, then run the same move`)
        continue
      }
      const route = new Map<string, Route>()
      const spec = doorSpec(finalOf(reference.file), into, styleFor(reference))
      if (spec === undefined) {
        problems.push(outside(where, into))
        continue
      }
      for (const name of namesRead(reference.names, walker.exportsOf(item.from).names)) {
        const type = typeOf(item.from, name)
        if (!expose(destination, into, item.to, name, type)) continue
        route.set(name, { spec, name, type, target: into, moved: item })
      }
      routes.set(reference, route)
    }
  }

  const rank = (pack: Pack): number => (pack.layer === undefined ? -1 : workspace.config.layers.indexOf(pack.layer))
  const climbs = new Set<string>()
  const climb = (file: string, line: number, target: string, item: Moved) => {
    const from = packAt(finalOf(file))
    const to = packAt(target)
    if (from === undefined || to === undefined || from === to || !from.enforceLayers) return
    if (rank(from) < 0 || rank(to) < 0 || rank(to) >= rank(from)) return
    const where = `${file}:${String(line)}`
    if (climbs.has(where)) return
    climbs.add(where)
    costly(`${where} would import ${to.name} (layer ${to.layer ?? ""}), above ${from.name} (layer ${from.layer ?? ""})`, `leave ${item.from} in ${item.source}`)
  }
  const workspacePackages = new Map<string, string>()
  for (const home of workspace.packageRoots) {
    const name = readJson(path.join(root, home, "package.json"))?.name
    if (typeof name === "string") workspacePackages.set(name, home)
  }
  const missing = new Set<string>()
  const needsPackage = (file: string, spec: string) => {
    const name = packageOf(spec)
    if (isRelative(spec) || !workspacePackages.has(name)) return
    const home = packageRootOf(workspace.packageRoots, finalOf(file)) ?? "."
    const manifest = readJson(path.join(root, home, "package.json"))
    if (manifest === undefined || manifest.name === name) return
    const listed = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].some((key) => {
      const held = manifest[key]
      return typeof held === "object" && held !== null && name in held
    })
    const where = home === "." ? "package.json" : `${home}/package.json`
    if (listed || missing.has(`${where}\n${name}`)) return
    missing.add(`${where}\n${name}`)
    warnings.push(`${where} does not list ${name}, which ${finalOf(file)} would import; add it to dependencies`)
  }
  for (const [reference, route] of routes)
    for (const item of route.values()) {
      climb(reference.file, reference.line, item.target, item.moved)
      needsPackage(reference.file, item.spec)
    }
  for (const item of pathReaders) climb(item.file, item.line, item.moved.to, item.moved)
  for (const reference of workspace.references) {
    const item = crossing.get(reference.file)
    if (item === undefined || reference.target.kind !== "file" || routes.has(reference)) continue
    climb(reference.file, reference.line, finalOf(reference.target.file), item)
  }
  const gained = new Map<string, Set<string>>()
  const gain = (pack: string, names: Iterable<string>) => gained.set(pack, new Set([...(gained.get(pack) ?? []), ...names]))
  for (const [door, names] of exposedNames) {
    const pack = ownerOf(door)
    if (pack !== undefined && (pack.interfaces.get("testing") ?? []).includes(door) === false) gain(pack.name, names)
  }
  for (const [pack, files] of madePublic)
    for (const file of files) gain(pack, walker.exportsOf(crossingFrom.get(file) ?? file).names.map((item) => item.name))
  for (const [name, names] of gained) {
    const pack = packNamed.get(name)
    if (pack?.maxPublicNames === undefined || names.size === 0) continue
    const after = publicNames(walker, pack).names.size + names.size
    if (after <= pack.maxPublicNames) continue
    costly(
      `${name} would have ${String(after)} public names, over its max_public_names of ${String(pack.maxPublicNames)}, once move makes ${[...names].sort(byText).join(", ")} public`,
      `make a name private, raise max_public_names in ${manifestOf(name)}`,
    )
  }

  const shrinkable: { pack: string; names: string[] }[] = []
  for (const pack of new Set(moved.map((item) => item.target))) {
    const destination = packNamed.get(pack)
    if (destination === undefined) continue
    const unused: string[] = []
    for (const door of faceFiles(destination, false, known)) {
      const exported = walker.exportsOf(door).names
      const readBy = (keep: (reference: Reference) => boolean) =>
        new Set((referencesTo.get(door) ?? []).filter(keep).flatMap((reference) => namesRead(reference.names, exported)))
      const before = readBy((reference) => ownerOf(reference.file)?.name !== pack)
      const after = readBy((reference) => finalPack(reference.file) !== pack)
      for (const name of before) if (!after.has(name)) unused.push(name)
    }
    if (unused.length > 0) shrinkable.push({ pack, names: [...new Set(unused)].sort(byText) })
  }

  const edits = new Map<string, Edit[]>()
  const taken = new Set<string>()
  const add = (file: string, edit: Edit) => edits.set(file, [...(edits.get(file) ?? []), edit])
  for (const [file, list] of deletions) for (const edit of list) add(file, edit)
  for (const [door, bySpec] of appended) {
    const lines = [...bySpec].map(([spec, { names, types }]) => {
      const all = types.every(Boolean)
      return `export ${all ? "type " : ""}{ ${names.map((name, index) => (types[index] === true && !all ? `type ${name}` : name)).join(", ")} } from "${spec}"`
    })
    const text = textOf(door)
    add(door, { start: text.length, end: text.length, text: `${text.endsWith("\n") || text === "" ? "" : "\n"}${lines.join("\n")}\n` })
  }
  const byFile = new Map<string, Reference[]>()
  for (const reference of routes.keys()) byFile.set(reference.file, [...(byFile.get(reference.file) ?? []), reference])
  for (const reference of keepRest) if (!routes.has(reference)) taken.add(`${reference.file}\n${String(offsetOf(textOf(reference.file), reference) + 1)}`)
  for (const [file, list] of byFile) {
    const result = rewrite(file, textOf(file), list, routes, keepRest, crossing.has(file))
    for (const edit of result.edits) add(file, edit)
    for (const offset of result.taken) taken.add(`${file}\n${String(offset + 1)}`)
    problems.push(...result.problems)
    notes.push(...result.notes)
  }

  if (options.words) {
    const words = new Map<string, string>()
    for (const item of leaving) for (const name of item.names) words.set(name, item.pack)
    const skip = new Set([...moved.map((item) => item.from), ...leaving.map((item) => item.door), ...byFile.keys(), ...manifests.keys(), ...notes.map((note) => note.file)])
    const pattern = words.size === 0 ? undefined : new RegExp(`(?<![\\w$])(?:${[...words.keys()].map((name) => name.replace(/\$/g, "\\$")).join("|")})(?![\\w$])`)
    for (const file of pattern === undefined ? [] : trackedFiles(root)) {
      if (pattern === undefined) break
      if (skip.has(file) || crossing.has(file)) continue
      let text: string
      try {
        text = readFileSync(path.join(root, file), "utf8")
      } catch {
        continue
      }
      if (text.includes("\0") || !pattern.test(text)) continue
      text.split("\n").forEach((content, index) => {
        const found = pattern.exec(content)?.[0]
        if (found !== undefined)
          notes.push({ file, line: index + 1, note: `name ${found}, which left ${words.get(found) ?? ""}'s door  ${content.trim().slice(0, 120)}` })
      })
    }
  }

  return {
    moved,
    through,
    private: privates,
    blocked,
    leaving,
    readers,
    exposed: [...exposedNames].map(([door, names]) => ({ door, names: [...names] })),
    madePublic: [...madePublic].map(([pack, files]) => ({ pack, files: [...files].map((file) => relativeTo(pack, file)) })),
    warnings,
    shrinkable,
    untyped: [...untyped.values()],
    problems: [...new Set(problems)],
    notes,
    edits,
    manifestNotes,
    manifests: new Map([...manifests].map(([file, changes]) => [file, (text: string) => changes.reduce((held, change) => change(held), text)])),
    taken,
  }
}

const offsetOf = (text: string, reference: Reference): number =>
  (lineStarts(text)[reference.line - 1] ?? 0) + reference.column - 1

type Rewritten = { readonly edits: Edit[]; readonly taken: number[]; readonly problems: string[]; readonly notes: Note[] }

const entryText = (name: string, local: string, type: boolean): string =>
  `${type ? "type " : ""}${name}${name === local ? "" : ` as ${local}`}`

const rewrite = (
  file: string,
  text: string,
  references: readonly Reference[],
  routes: ReadonlyMap<Reference, ReadonlyMap<string, Route>>,
  keepRest: ReadonlySet<Reference>,
  merge: boolean,
): Rewritten => {
  const parsed = parseFile(file, text)
  const edits: Edit[] = []
  const taken: number[] = []
  const problems: string[] = []
  const notes: Note[] = []
  const merged = new Map<string, { statement: StaticImport; entries: string[]; types: boolean[] }[]>()
  for (const reference of references) {
    const route = routes.get(reference)
    if (route === undefined) continue
    const offset = offsetOf(text, reference)
    const where = `${file}:${String(reference.line)}`
    const quote = text.charAt(offset)
    const specs = new Set([...route.values()].map((item) => item.spec))
    const plain = [...route].every(([name, item]) => item.name === name)
    const single = specs.size === 1 && plain && !keepRest.has(reference) ? [...specs][0] : undefined
    const imported = parsed.module.staticImports.find((node) => node.moduleRequest.start === offset)
    const exported = parsed.module.staticExports.find((node) => node.entries.some((entry) => entry.moduleRequest?.start === offset))
    taken.push(offset)
    if (imported !== undefined) {
      const typeOnly = /^import\s+type\b/.test(text.slice(imported.start, imported.end))
      const namespace = imported.entries.find((entry) => entry.importName.kind === "NamespaceObject")
      if (namespace !== undefined) {
        if (single !== undefined) {
          edits.push({ start: offset + 1, end: imported.moduleRequest.end - 1, text: single })
          continue
        }
        if (!keepRest.has(reference)) {
          problems.push(`${where} reads names off a namespace that would come from more than one place; import them by name, then run the same move`)
          continue
        }
        const local = namespace.localName.value
        const members = membersOf(parsed.program, local, new Set(route.keys()))
        const clash = [...route.values()].find((item) => members.others.has(item.name))
        if (clash !== undefined) {
          notes.push({ file, line: reference.line, note: `reads ${local}.${clash.name}, which moved, but the file already names ${clash.name}; import it from ${clash.spec} by hand` })
          continue
        }
        for (const member of members.found) edits.push({ start: member.start, end: member.end, text: route.get(member.name)?.name ?? member.name })
        const lines = [...specs].map((spec) => {
          const items = [...route.values()].filter((item) => item.spec === spec)
          return `import ${items.every((item) => item.type) ? "type " : ""}{ ${[...new Set(items.map((item) => item.name))].sort(byText).join(", ")} } from ${quote}${spec}${quote}`
        })
        edits.push({ start: imported.end, end: imported.end, text: lines.map((line) => `\n${line}`).join("") })
        continue
      }
      const groups = new Map<string, string[]>()
      const groupTypes = new Map<string, boolean[]>()
      let head = ""
      for (const entry of imported.entries) {
        if (entry.importName.kind === "Default") {
          head = `${entry.localName.value}, `
          continue
        }
        const name = entry.importName.name ?? ""
        const item = route.get(name)
        const spec = item?.spec ?? imported.moduleRequest.value
        const type = typeOnly || entry.isType
        groups.set(spec, [...(groups.get(spec) ?? []), entryText(item?.name ?? name, entry.localName.value, type && !typeOnly)])
        groupTypes.set(spec, [...(groupTypes.get(spec) ?? []), type])
      }
      if (single !== undefined && head === "" && merge) {
        merged.set(single, [
          ...(merged.get(single) ?? []),
          {
            statement: imported,
            entries: imported.entries.map((entry) => {
              const name = entry.importName.name ?? ""
              return entryText(route.get(name)?.name ?? name, entry.localName.value, false)
            }),
            types: imported.entries.map((entry) => typeOnly || entry.isType),
          },
        ])
        continue
      }
      if (single !== undefined) {
        edits.push({ start: offset + 1, end: imported.moduleRequest.end - 1, text: single })
        continue
      }
      const semicolon = text.slice(imported.start, imported.end).trimEnd().endsWith(";") ? ";" : ""
      const original = imported.moduleRequest.value
      const lines = [...groups].map(([spec, entries], index) => {
        const lead = spec === original ? head : index === 0 && !groups.has(original) ? head : ""
        return `import ${typeOnly ? "type " : ""}${lead}{ ${entries.join(", ")} } from ${quote}${spec}${quote}${semicolon}`
      })
      edits.push({ start: imported.start, end: imported.end, text: lines.join("\n") })
      continue
    }
    if (exported !== undefined) {
      const entries = exported.entries.filter((entry) => entry.moduleRequest?.start === offset)
      if (entries.some((entry) => entry.importName.kind !== "Name")) {
        if (keepRest.has(reference) || entries.some((entry) => entry.importName.kind !== "AllButDefault")) {
          problems.push(`${where} re-exports ${reference.specifier} whole; name what it re-exports, then run the same move`)
          continue
        }
        const lines = [...specs].map((spec) => {
          const items = [...route].filter(([, item]) => item.spec === spec).sort(([left], [right]) => byText(left, right))
          return `export { ${items.map(([name, item]) => entryText(item.name, name, item.type)).join(", ")} } from ${quote}${spec}${quote}`
        })
        edits.push({ start: exported.start, end: exported.end, text: lines.join("\n") })
        continue
      }
      if (single !== undefined) {
        edits.push({ start: offset + 1, end: offset + 1 + reference.specifier.length, text: single })
        continue
      }
      const typeOnly = /^export\s+type\b/.test(text.slice(exported.start, exported.end))
      const groups = new Map<string, string[]>()
      for (const entry of entries) {
        const name = entry.importName.name ?? ""
        const item = route.get(name)
        const spec = item?.spec ?? reference.specifier
        groups.set(spec, [...(groups.get(spec) ?? []), entryText(item?.name ?? name, entry.exportName.name ?? name, entry.isType && !typeOnly)])
      }
      const lines = [...groups].map(([spec, list]) => `export ${typeOnly ? "type " : ""}{ ${list.join(", ")} } from ${quote}${spec}${quote}`)
      edits.push({ start: exported.start, end: exported.end, text: lines.join("\n") })
      continue
    }
    if (single !== undefined) {
      edits.push({ start: offset + 1, end: offset + 1 + reference.specifier.length, text: single })
      continue
    }
    const typed = typeImportsIn(parsed.program).some((node) => node.start === offset)
    if (keepRest.has(reference)) notes.push({ file, line: reference.line, note: `${typed ? "an import() type of" : "reads"} ${reference.specifier} for ${[...route.keys()].join(", ")}, which moved; import ${route.size === 1 ? "it" : "them"} from ${[...specs].join(", ")}` })
    else problems.push(`${where} reads ${reference.specifier} in a way move cannot point at a door; import the names by name, then run the same move`)
  }
  for (const [spec, statements] of merged) {
    const [first, ...rest] = statements
    if (first === undefined) continue
    if (rest.length === 0) {
      edits.push({ start: first.statement.moduleRequest.start + 1, end: first.statement.moduleRequest.end - 1, text: spec })
      continue
    }
    const types = statements.flatMap((item) => item.types)
    const entries = statements.flatMap((item) => item.entries)
    const allTypes = types.every(Boolean)
    const list = entries.map((entry, index) => (types[index] === true && !allTypes ? `type ${entry}` : entry))
    const quote = text.charAt(first.statement.moduleRequest.start)
    const semicolon = text.slice(first.statement.start, first.statement.end).trimEnd().endsWith(";") ? ";" : ""
    edits.push({
      start: first.statement.start,
      end: first.statement.end,
      text: `import ${allTypes ? "type " : ""}{ ${[...new Set(list)].join(", ")} } from ${quote}${spec}${quote}${semicolon}`,
    })
    for (const item of rest)
      edits.push({ start: lineStartOf(text, item.statement.start), end: lineEndAfter(text, item.statement.end - 1), text: "" })
  }
  return { edits, taken, problems, notes }
}

type Member = { readonly start: number; readonly end: number; readonly name: string }

const membersOf = (program: unknown, local: string, names: ReadonlySet<string>): { found: Member[]; others: Set<string> } => {
  const found: Member[] = []
  const inside = new Set<number>()
  const seen: { name: string; start: number }[] = []
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (typeof value !== "object" || value === null) return
    const node = value as { type?: unknown; start?: number; end?: number; [key: string]: unknown }
    const object = (node.type === "MemberExpression" ? node.object : node.type === "TSQualifiedName" ? node.left : undefined) as
      | { type?: unknown; name?: unknown }
      | undefined
    const property = (node.type === "MemberExpression" ? node.property : node.type === "TSQualifiedName" ? node.right : undefined) as
      | { type?: unknown; name?: unknown; start?: number }
      | undefined
    if (
      object?.type === "Identifier" &&
      object.name === local &&
      node.computed !== true &&
      typeof property?.name === "string" &&
      names.has(property.name) &&
      typeof node.start === "number" &&
      typeof node.end === "number"
    ) {
      found.push({ start: node.start, end: node.end, name: property.name })
      if (typeof property.start === "number") inside.add(property.start)
    }
    if ((node.type === "Identifier" || node.type === "IdentifierReference" || node.type === "BindingIdentifier") && typeof node.name === "string" && typeof node.start === "number")
      seen.push({ name: node.name, start: node.start })
    for (const key in node) if (key !== "type") visit(node[key])
  }
  visit(program)
  const others = new Set(seen.filter((item) => !inside.has(item.start)).map((item) => item.name))
  return { found, others }
}

