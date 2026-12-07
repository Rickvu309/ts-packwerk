import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import path from "node:path"
import { parseFile } from "./parsed.ts"
import YAML, { isMap, isSeq, type Document } from "yaml"
import { exportWalker, type ExportWalker } from "./exports.ts"
import { difference, holdsCode, planGenerated, specifierOf, writeGenerated } from "./generate.ts"
import { namedText, type ImportExtension, type Named } from "./generated-manifest.ts"
import { homesFile, readHomes } from "./homes.ts"
import { configFile, manifestFile, readPack } from "./manifests.ts"
import { applyMove, leftBehindText, planMove, type LeftBehind, type MoveMap } from "./move.ts"
import { everyName, everyValue, namesRead } from "./names.ts"
import { destinationOf, mapProblems, nearestListed, type PackMap } from "./plan.ts"
import { lineStarts } from "./positions.ts"
import { budgetFindings, findings, measures, type Finding } from "./rules.ts"
import { judge, readTodos } from "./todo.ts"
import { forgetTracked, trackedFiles } from "./tracked.ts"
import { typeImportsIn } from "./type-imports.ts"
import { loadWorkspace, packageRootOf, packOf, type Pack, type Reference, type Workspace } from "./workspace.ts"

type Io = { readonly out: (line: string) => void; readonly err: (line: string) => void }

type Future = {
  readonly listed: readonly string[]
  readonly parentOf: (pack: string) => Pack | undefined
  readonly final: (file: string) => string
  readonly packAt: (file: string) => string
  readonly held: ReadonlyMap<string, { readonly reads: string; readonly pack: string }>
  readonly siblings: ReadonlyMap<string, string>
}

type Inbound = { readonly reference: Reference; readonly target: string; readonly names: readonly string[] }

type Analysis = {
  readonly pack: string
  readonly parent: Pack | undefined
  readonly door: ReadonlyMap<string, ReadonlySet<string>>
  readonly aliases: ReadonlyMap<string, ReadonlyMap<string, string>>
  readonly dependencies: readonly string[]
  readonly inbound: readonly Inbound[]
  readonly problems: readonly string[]
}

type Reroute = { readonly file: string; readonly line: number; readonly names: readonly string[] }

type Kept = { readonly file: string; readonly reads: string; readonly parent: string; readonly joins: string }

type StepReport = {
  readonly step: number
  readonly pack: string
  readonly done: boolean
  readonly moves: readonly { readonly from: string; readonly to: string }[]
  readonly kept: readonly Kept[]
  readonly written: readonly string[]
  readonly door: Readonly<Record<string, readonly string[]>>
  readonly rerouted: readonly (Reroute & { readonly door: string })[]
  readonly parent: readonly string[]
  readonly parentFile: string
  readonly left: readonly string[]
}

const doorName = "index.ts"

const byText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

const within = (file: string, folder: string): boolean => folder === "." || file === folder || file.startsWith(`${folder}/`)

const manifestOf = (pack: string): string => (pack === "." ? manifestFile : `${pack}/${manifestFile}`)

const doorOf = (pack: string): string => `${pack}/${doorName}`

const relativeTo = (pack: string, file: string): string => (pack === "." ? file : path.posix.relative(pack, file))

const testSibling = /^\.(?:test|spec)\.[cm]?[jt]sx?$/

const stem = (file: string): string => file.replace(/\.(?:d\.ts|[cm]?[jt]sx?|json)$/, "")

const futureOf = (workspace: Workspace, map: PackMap): Future => {
  const listed = map.packs
  const rank = new Map(listed.map((pack, index) => [pack, index]))
  const parentOf = (pack: string): Pack | undefined =>
    packOf(
      workspace.packs.filter((item) => item.name !== pack),
      `${pack}/${doorName}`,
    )
  const siblings = new Map<string, string>()
  const tracked = trackedFiles(workspace.root)
  const byStem = new Map<string, string[]>()
  for (const file of tracked) {
    const at = file.search(/\.(?:test|spec)\.[cm]?[jt]sx?$/)
    if (at < 0) continue
    byStem.set(file.slice(0, at), [...(byStem.get(file.slice(0, at)) ?? []), file])
  }
  for (const [from, to] of Object.entries(map.files))
    for (const file of byStem.get(stem(from)) ?? []) {
      const rest = file.slice(stem(from).length)
      if (testSibling.test(rest) && map.files[file] === undefined) siblings.set(file, stem(to) + rest)
    }
  const placed = (file: string): string => {
    const named = destinationOf(map, file)
    return named !== file ? named : (siblings.get(file) ?? file)
  }
  const packOfPath = (file: string): string =>
    nearestListed(listed, file) ?? packOf(workspace.packs, file)?.name ?? "."
  const above = (pack: string, target: string): boolean => {
    const parent = parentOf(pack)
    if (parent === undefined) return false
    const owner = packOfPath(placed(target))
    if (!within(placed(target), parent.name)) return false
    if (owner === parent.name) return true
    const at = rank.get(owner)
    return at !== undefined && at > (rank.get(pack) ?? Infinity)
  }
  const held = new Map<string, { reads: string; pack: string }>()
  for (const reference of workspace.references) {
    if (!siblings.has(reference.file) || held.has(reference.file) || reference.target.kind !== "file") continue
    const pack = nearestListed(listed, placed(reference.file))
    if (pack !== undefined && above(pack, reference.target.file))
      held.set(reference.file, { reads: reference.target.file, pack })
  }
  const final = (file: string): string => (held.has(file) ? file : placed(file))
  return { listed, parentOf, final, packAt: (file) => packOfPath(final(file)), held, siblings }
}

const readNames = (walker: ExportWalker, reference: Reference, target: string): string[] =>
  namesRead(
    reference.names,
    walker.exportsOf(target).names.filter((item) => item.name !== "default"),
  ).filter((name) => name !== "default")

const isRelative = (specifier: string): boolean => specifier.startsWith("./") || specifier.startsWith("../")

const starAs = (workspace: Workspace, reference: Reference): boolean => {
  if (!reference.reexport || !reference.names.includes(everyName)) return false
  const text = readFileSync(path.join(workspace.root, reference.file), "utf8")
  const line = text.split("\n")[reference.line - 1] ?? ""
  return /export\s+(?:type\s+)?\*\s+as\s/.test(line)
}

const defaultRead = /\.\s*default\b|\[\s*(["'`])default\1\s*\]|[{,]\s*default\s*:/

const readsDefault = (workspace: Workspace, walker: ExportWalker, reference: Reference, target: string): boolean =>
  reference.names.includes(everyValue) &&
  walker.exportsOf(target).names.some((item) => item.name === "default") &&
  defaultRead.test(readFileSync(path.join(workspace.root, reference.file), "utf8"))

const analyse = (workspace: Workspace, future: Future, walker: ExportWalker, pack: string, mapFile: string): Analysis => {
  const problems: string[] = []
  const parent = future.parentOf(pack)
  const again = `then run ts-packwerk split --map ${mapFile}`
  if (parent === undefined)
    problems.push(`${pack} is inside no pack, so it has no parent to split from; add a pack.yml above it, ${again}`)
  const rank = new Map(future.listed.map((item, index) => [item, index]))
  const members = new Set(workspace.files.filter((file) => future.packAt(file) === pack))
  const parentDoors = new Set(parent?.doors.map((door) => door.file) ?? [])
  const door = new Map<string, Set<string>>()
  const dependencies = new Set<string>()
  const inbound: Inbound[] = []
  const upward = new Set<string>()
  for (const reference of workspace.references) {
    if (reference.target.kind !== "file") continue
    const target = reference.target.file
    const inside = members.has(reference.file)
    const into = members.has(target)
    if (inside && !into) {
      const owner = future.packAt(target)
      if (owner === pack) continue
      const sameRoot =
        packageRootOf(workspace.packageRoots, reference.file) === packageRootOf(workspace.packageRoots, target)
      const blocked =
        parent !== undefined &&
        within(future.final(target), parent.name) &&
        (owner === parent.name || (rank.get(owner) ?? -1) > (rank.get(pack) ?? Infinity))
      if (blocked) {
        const key = `${reference.file}\n${target}`
        if (upward.has(key)) continue
        upward.add(key)
        const names = readNames(walker, reference, target)
        const holders = names.map((name) => [name, walker.chain(target, name).at(-1)?.file] as const)
        const named =
          names.length === 0
            ? ""
            : ` (${holders.map(([name, file]) => (file === undefined || file === target ? name : `${name} from ${file}`)).join(", ")})`
        const through = holders.some(([, file]) => file !== undefined && file !== target)
          ? ` importing a name through a re-export still counts as importing ${target}, so import each name from the file behind it; or`
          : ""
        const code = `${through} fix it in code by moving what it reads into a file of ${pack} or a pack listed before it, or in the map: map ${target} into ${pack} or a pack listed before it`
        problems.push(
          owner === parent.name
            ? `${reference.file}:${String(reference.line)} imports ${target}${named}, which stays in ${parent.name};${code}, ${again}`
            : `${reference.file}:${String(reference.line)} imports ${target}${named}, which joins ${owner}, listed after ${pack};${code}, or map ${reference.file} into ${owner}, ${again}`,
        )
        continue
      }
      const known = workspace.packs.some((item) => item.name === owner) || rank.has(owner)
      if (sameRoot && known && owner !== parent?.name && owner !== ".") dependencies.add(owner)
      continue
    }
    if (inside || !into || target === doorOf(pack)) continue
    const where = `${reference.file}:${String(reference.line)}`
    if (reference.names.includes("default")) {
      problems.push(
        `${where} imports the default export of ${target}, which a door cannot pass on; export it by name from ${target} and import that name, ${again}`,
      )
      continue
    }
    if (readsDefault(workspace, walker, reference, target)) {
      problems.push(
        `${where} reads the default export of ${target} off a namespace or import(), which a door cannot pass on; export it by name from ${target} and read that name, ${again}`,
      )
      continue
    }
    if (!isRelative(reference.specifier)) {
      problems.push(
        `${where} reaches ${target} through ${reference.specifier}, which split cannot point at a door; write it as a relative import, ${again}`,
      )
      continue
    }
    if (starAs(workspace, reference)) {
      problems.push(
        `${where} re-exports ${target} as one namespace, which a door cannot pass on; re-export its names instead, ${again}`,
      )
      continue
    }
    const names = readNames(walker, reference, target)
    const held = door.get(target) ?? new Set<string>()
    for (const name of names) held.add(name)
    door.set(target, held)
    if (!parentDoors.has(reference.file)) inbound.push({ reference, target, names })
  }
  const owners = new Map<string, string[]>()
  for (const [file, names] of door) for (const name of names) owners.set(name, [...(owners.get(name) ?? []), file])
  const taken = new Set(owners.keys())
  const aliases = new Map<string, Map<string, string>>()
  const readers = (file: string, name: string): number =>
    inbound.filter((item) => item.target === file && item.names.includes(name)).length
  for (const [name, files] of owners) {
    if (files.length < 2) continue
    const bindings = groupBy([...files].sort(byText), (file) => {
      const hop = walker.chain(file, name).at(-1)
      return hop === undefined ? `${file}#${name}` : `${hop.file}#${hop.name}`
    })
    const kept = [...bindings].map(([end, group]) => {
      const keep = group.find((file) => end.startsWith(`${file}#`)) ?? group[0] ?? ""
      for (const file of group) if (file !== keep) door.get(file)?.delete(name)
      return { keep, count: group.reduce((sum, file) => sum + readers(file, name), 0) }
    })
    kept.sort((left, right) => right.count - left.count || byText(left.keep, right.keep))
    for (const { keep } of kept.slice(1)) {
      const base = `${name}From${pascal(path.posix.basename(stem(keep)))}`
      let alias = base
      for (let count = 2; taken.has(alias); count += 1) alias = `${base}${String(count)}`
      taken.add(alias)
      aliases.set(keep, new Map([...(aliases.get(keep) ?? []), [name, alias]]))
    }
  }
  return {
    pack,
    parent,
    door: new Map([...door].filter(([, names]) => names.size > 0)),
    aliases,
    dependencies: [...dependencies].sort(byText),
    inbound,
    problems,
  }
}

const pascal = (text: string): string =>
  text
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part !== "")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("")

const doorNames = (analysis: Analysis, file: string): string[] =>
  [...(analysis.door.get(file) ?? [])].map((name) => {
    const alias = analysis.aliases.get(file)?.get(name)
    return alias === undefined ? name : `${name} as ${alias}`
  })

const landsIn = (listed: readonly string[], to: string): string | undefined =>
  listed.includes(to) ? to : nearestListed(listed, to)

const stepMapOf = (map: PackMap, future: Future, pack: string): MoveMap & { keep: string[] } => {
  const lands = (to: string) => landsIn(future.listed, to) === pack
  return {
    files: Object.fromEntries(Object.entries(map.files).filter(([, to]) => lands(to))),
    folders: Object.fromEntries(Object.entries(map.folders).filter(([, to]) => lands(to))),
    keep: [...future.held.keys()],
  }
}

const flow = (document: Document, items: readonly string[]) => {
  const node = document.createNode([...items])
  node.flow = true
  return node
}

const yamlText = (document: Document): string => document.toString({ lineWidth: 0, flowCollectionPadding: false })

const manifestText = (root: string, analysis: Analysis): string => {
  const file = path.join(root, manifestOf(analysis.pack))
  const before = existsSync(file) ? readFileSync(file, "utf8") : ""
  const document = before === "" ? new YAML.Document({}) : YAML.parseDocument(before)
  const held = document.get("dependencies")
  const kept = isSeq(held) ? held.items.map((item) => String(YAML.isScalar(item) ? item.value : item)) : []
  document.set("dependencies", flow(document, [...new Set([...kept, ...analysis.dependencies])].sort(byText)))
  document.set("enforce_folder_privacy", true)
  if (!document.has("public")) document.set("public", flow(document, [doorName]))
  const sources = document.getIn(["door", doorName])
  const entry = new Map<string, Set<string>>()
  if (isMap(sources))
    for (const item of sources.items) {
      const names = YAML.isSeq(item.value) ? item.value.items.map((name) => String(YAML.isScalar(name) ? name.value : name)) : []
      entry.set(String(YAML.isScalar(item.key) ? item.key.value : item.key), new Set(names))
    }
  for (const file of analysis.door.keys()) {
    const key = relativeTo(analysis.pack, file)
    entry.set(key, new Set([...(entry.get(key) ?? []), ...doorNames(analysis, file)]))
  }
  const door = new YAML.YAMLMap()
  for (const [key, names] of [...entry].sort(([left], [right]) => byText(left, right)))
    door.set(key, flow(document, [...names].sort(byText)))
  if (!isMap(document.get("door"))) document.set("door", document.createNode({}))
  document.setIn(["door", doorName], door)
  return yamlText(document)
}

const parentText = (
  root: string,
  analysis: Analysis,
  walker: ExportWalker,
  future: Future,
): { text: string; changes: string[] } | string => {
  const parent = analysis.parent
  if (parent === undefined) return { text: "", changes: [] }
  const file = path.join(root, manifestOf(parent.name))
  const before = readFileSync(file, "utf8")
  const document = YAML.parseDocument(before)
  const changes: string[] = []
  const nested = doorOf(analysis.pack)
  for (const door of parent.doors) {
    const moved = new Map<string, Named[]>()
    for (const source of door.sources) {
      const landed = future.final(source.source)
      if (!within(landed, analysis.pack) || landed === nested) continue
      if (/[*?{[]/.test(source.source))
        return `${manifestOf(parent.name)} door ${door.file} reads the glob ${source.source} inside ${analysis.pack}; name its files instead`
      const names =
        source.names === "all"
          ? walker
              .exportsOf(landed)
              .names.filter((item) => item.name !== "default")
              .map((item) => ({ imported: item.name, exported: item.name }))
          : source.names
      const renamed = analysis.aliases.get(landed)
      moved.set(
        source.source,
        names.map((item) => ({ imported: renamed?.get(item.imported) ?? item.imported, exported: item.exported })),
      )
    }
    if (moved.size === 0) continue
    const at = ["door", relativeTo(parent.name, door.file)]
    const sources = document.getIn(at)
    if (!isMap(sources)) continue
    for (const source of moved.keys()) sources.delete(relativeTo(parent.name, source))
    const key = relativeTo(parent.name, nested)
    const held = sources.get(key)
    const names = new Set(isSeq(held) ? held.items.map((name) => String(YAML.isScalar(name) ? name.value : name)) : [])
    for (const list of moved.values()) for (const item of list) names.add(namedText(item))
    sources.set(key, flow(document, [...names].sort(byText)))
    changes.push(`point ${door.file} at ${nested} for ${[...moved.keys()].join(", ")}`)
  }
  const held = document.get("dependencies")
  const listed = isSeq(held) ? held.items.map((item) => String(YAML.isScalar(item) ? item.value : item)) : []
  if (!listed.includes(analysis.pack)) {
    document.set("dependencies", flow(document, [...listed, analysis.pack]))
    changes.push(`add ${analysis.pack} to dependencies`)
  }
  return { text: changes.length === 0 ? before : yamlText(document), changes }
}

const repairDoors = (root: string, workspace: Workspace, future: Future): boolean => {
  let wrote = false
  for (const pack of workspace.packs) {
    if (pack.doors.length === 0) continue
    const file = path.join(root, manifestOf(pack.name))
    const document = YAML.parseDocument(readFileSync(file, "utf8"))
    let changed = false
    for (const door of pack.doors) {
      const sources = document.getIn(["door", relativeTo(pack.name, door.file)])
      if (!isMap(sources)) continue
      for (const item of sources.items) {
        const key = String(YAML.isScalar(item.key) ? item.key.value : item.key)
        const source = pack.name === "." ? key : `${pack.name}/${key}`
        const landed = future.final(source)
        if (landed === source || existsSync(path.join(root, source)) || !existsSync(path.join(root, landed))) continue
        item.key = document.createNode(relativeTo(pack.name, landed))
        changed = true
      }
    }
    if (!changed) continue
    writeFileSync(file, yamlText(document))
    wrote = true
  }
  return wrote
}

const styleOf = (specifier: string): "js" | "ts" | "none" =>
  /\.[cm]?jsx?$/.test(specifier) ? "js" : /\.[cm]?tsx?$/.test(specifier) ? "ts" : "none"

type Edit = { readonly start: number; readonly end: number; readonly text: string }

const edited = (source: string, edits: readonly Edit[]): string => {
  let text = source
  for (const edit of [...edits].sort((left, right) => right.start - left.start))
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end)
  return text
}

type Span = { readonly start: number | null; readonly end: number | null }

const renameAt = (imported: Span, outer: Span, alias: string, name: string): Edit | undefined => {
  if (imported.start === null || imported.end === null) return undefined
  const bare = outer.start === imported.start
  return { start: imported.start, end: imported.end, text: bare ? `${alias} as ${name}` : alias }
}

const rerouteFile = (
  root: string,
  file: string,
  items: readonly Inbound[],
  door: string,
  walker: ExportWalker,
  aliases: Analysis["aliases"],
): { text: string; done: Reroute[]; left: string[]; problems: string[] } => {
  const source = readFileSync(path.join(root, file), "utf8")
  const parsed = parseFile(file, source)
  const starts = lineStarts(source)
  const edits: Edit[] = []
  const done: Reroute[] = []
  const left: string[] = []
  const problems: string[] = []
  const quoted = (start: number, end: number, specifier: string): Edit => ({
    start: start + 1,
    end: end - 1,
    text: specifierOf(file, door, styleOf(specifier)),
  })
  for (const item of items) {
    const { reference } = item
    const where = `${file}:${String(reference.line)}`
    const offset = (starts[reference.line - 1] ?? 0) + reference.column - 1
    const spec = reference.specifier
    const renamed = aliases.get(item.target)
    const aliased = item.names.filter((name) => renamed?.has(name) === true)
    const whole = (form: string): void => {
      problems.push(
        `${where} reads ${aliased.join(", ")} off ${form} of ${item.target}, and the door renames ${aliased.length === 1 ? "it" : "them"} beside another file's ${aliased.join(", ")}; import ${aliased.length === 1 ? "it" : "them"} by name`,
      )
    }
    const imported = parsed.module.staticImports.find((node) => node.moduleRequest.start === offset)
    const exported = parsed.module.staticExports.find((node) =>
      node.entries.some((entry) => entry.moduleRequest?.start === offset),
    )
    const dynamic = parsed.module.dynamicImports.find((node) => node.moduleRequest.start === offset)
    const found: Edit[] = []
    if (imported !== undefined) {
      found.push(quoted(imported.moduleRequest.start, imported.moduleRequest.end, spec))
      for (const entry of imported.entries) {
        if (entry.importName.kind === "NamespaceObject" && aliased.length > 0) whole("a namespace import")
        const alias = entry.importName.name === null ? undefined : renamed?.get(entry.importName.name)
        const edit = alias === undefined ? undefined : renameAt(entry.importName, entry.localName, alias, entry.localName.value)
        if (edit !== undefined) found.push(edit)
      }
    } else if (exported !== undefined) {
      const entries = exported.entries.filter((each) => each.moduleRequest?.start === offset)
      const star = entries.find((each) => each.importName.kind === "AllButDefault")
      if (star !== undefined) {
        const names = walker
          .exportsOf(item.target)
          .names.filter((name) => name.name !== "default")
          .sort((left, right) => byText(left.name, right.name))
        const typed = star.isType
        const list = names
          .map((name) => {
            const alias = renamed?.get(name.name)
            const text = alias === undefined ? name.name : `${alias} as ${name.name}`
            return !typed && name.type ? `type ${text}` : text
          })
          .join(", ")
        found.push({
          start: exported.start,
          end: exported.end,
          text: `export ${typed ? "type " : ""}{ ${list} } from "${specifierOf(file, door, styleOf(spec))}"`,
        })
      } else {
        const request = entries[0]?.moduleRequest
        if (request !== undefined && request !== null) found.push(quoted(request.start, request.end, spec))
        for (const entry of entries) {
          const alias = entry.importName.name === null ? undefined : renamed?.get(entry.importName.name)
          const name = entry.exportName.name ?? ""
          const edit = alias === undefined ? undefined : renameAt(entry.importName, entry.exportName, alias, name)
          if (edit !== undefined) found.push(edit)
        }
      }
    } else if (dynamic !== undefined && /^["'`]/.test(source.slice(offset))) {
      if (aliased.length > 0) whole("a dynamic import")
      found.push(quoted(dynamic.moduleRequest.start, dynamic.moduleRequest.end, spec))
    } else {
      const typed = typeImportsIn(parsed.program).find((node) => node.start === offset)
      if (typed !== undefined && aliased.length > 0) whole("an import() type")
      if (typed !== undefined) found.push(quoted(typed.start, typed.end, spec))
    }
    if (found.length === 0) {
      left.push(`${where} reads ${item.target} in a way split does not reroute, such as import.meta.glob; point it at ${door} by hand`)
      continue
    }
    const fresh = found.filter((edit) => !edits.some((other) => other.start === edit.start))
    if (fresh.length === 0) continue
    edits.push(...fresh)
    done.push({ file, line: reference.line, names: item.names })
  }
  return { text: edited(source, edits), done, left, problems }
}

const groupBy = <T,>(items: readonly T[], key: (item: T) => string): Map<string, T[]> => {
  const groups = new Map<string, T[]>()
  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item])
  return groups
}

const doorRecord = (analysis: Analysis, future: Future): Record<string, string[]> =>
  Object.fromEntries(
    [...analysis.door.keys()]
      .map((file) => [relativeTo(analysis.pack, future.final(file)), doorNames(analysis, file).sort(byText)] as const)
      .sort(([left], [right]) => byText(left, right)),
  )

const reroutesOf = (analysis: Analysis): Reroute[] =>
  analysis.inbound.map((item) => ({ file: item.reference.file, line: item.reference.line, names: item.names }))

const keptIn = (future: Future, pack: string): Kept[] =>
  [...future.held]
    .filter(([, item]) => item.pack === pack)
    .map(([file, item]) => ({ file, reads: item.reads, parent: future.parentOf(pack)?.name ?? ".", joins: future.packAt(item.reads) }))

const plannedStep = (
  step: number,
  analysis: Analysis,
  future: Future,
  moves: readonly { from: string; to: string }[],
): StepReport => {
  const manifest = manifestOf(analysis.pack)
  const door = doorOf(analysis.pack)
  const parent = analysis.parent
  const parentChanges =
    parent === undefined
      ? []
      : [
          ...parent.doors.flatMap((each) =>
            each.sources.some((source) => within(future.final(source.source), analysis.pack) && source.source !== door)
              ? [`point ${each.file} at ${door}`]
              : [],
          ),
          ...(parent.dependencies.includes(analysis.pack) ? [] : [`add ${analysis.pack} to dependencies`]),
        ]
  return {
    step,
    pack: analysis.pack,
    done: false,
    moves,
    kept: keptIn(future, analysis.pack),
    written: [manifest, door, ...(parent === undefined || parentChanges.length === 0 ? [] : [manifestOf(parent.name)])],
    door: doorRecord(analysis, future),
    rerouted: reroutesOf(analysis).map((item) => ({ ...item, door })),
    parent: parentChanges,
    parentFile: manifestOf(parent?.name ?? "."),
    left: [],
  }
}

const stepText = (report: StepReport, dryRun: boolean): string[] => {
  const head = `step ${String(report.step)} ${report.pack}`
  if (report.done) return [`${head}: already done`]
  const verb = dryRun ? "would " : ""
  const names = Object.values(report.door).reduce((sum, list) => sum + list.length, 0)
  const files = new Set(report.rerouted.map((item) => item.file)).size
  const lines = [
    `${head}: ${verb}move ${String(report.moves.length)} files, ${verb}write ${manifestOf(report.pack)} and ${doorOf(report.pack)} (${String(names)} names), ${verb}reroute ${String(report.rerouted.length)} imports in ${String(files)} files`,
  ]
  if (dryRun) for (const move of report.moves) lines.push(`  move ${move.from} -> ${move.to}`)
  for (const kept of report.kept)
    lines.push(
      `  keep ${kept.file} in ${kept.parent}: it reads ${kept.reads}, which ${kept.joins === kept.parent ? "stays there" : `joins ${kept.joins}, listed after ${report.pack}`}, and imports ${report.pack} through its door; nothing needs doing`,
    )
  if (dryRun) {
    lines.push(`  write ${manifestOf(report.pack)}`)
    lines.push(
      `  write ${doorOf(report.pack)}: ${Object.entries(report.door)
        .map(([file, list]) => `${file}: ${list.join(", ")}`)
        .join("; ")}`,
    )
    for (const item of report.rerouted)
      lines.push(`  reroute ${item.file}:${String(item.line)} -> ${item.door}${item.names.length === 0 ? "" : `: ${item.names.join(", ")}`}`)
  }
  for (const change of report.parent) lines.push(`  write ${report.parentFile}: ${change}`)
  for (const item of report.left) lines.push(`  left ${item}`)
  return lines
}

const freshFindings = async (root: string): Promise<readonly Finding[] | string> => {
  forgetTracked()
  const workspace = await loadWorkspace(root)
  if (workspace.problems.length > 0) return workspace.problems[0] ?? ""
  const found = [...findings(workspace), ...budgetFindings(measures(workspace))]
  const todos = new Map(readTodos(root, workspace.packs))
  if (workspace.config.homes) {
    const homes = readHomes(root)
    if (typeof homes === "string") return `${homesFile}: ${homes}`
    todos.set("", homes)
  }
  return judge(found, todos).fresh
}

const findingLine = (finding: Finding): string =>
  `${finding.line === 0 ? finding.file : `${finding.file}:${String(finding.line)}:${String(finding.column)}`}  ${finding.rule}  ${finding.message}`

type Options = { readonly step: number | undefined; readonly dryRun: boolean; readonly json: boolean; readonly mapFile: string }

type Context = {
  readonly root: string
  readonly map: PackMap
  readonly workspace: Workspace
  readonly future: Future
  readonly walker: ExportWalker
  readonly style: ImportExtension
}

const styled = (workspace: Workspace, style: ImportExtension): Workspace => ({
  ...workspace,
  config: { ...workspace.config, importExtension: style },
})

const declaresExtension = (root: string): boolean => {
  const file = path.join(root, configFile)
  if (!existsSync(file)) return false
  const raw: unknown = YAML.parse(readFileSync(file, "utf8"))
  return typeof raw === "object" && raw !== null && "import_extension" in raw
}

const doorStyle = (root: string, workspace: Workspace, future: Future): ImportExtension => {
  if (declaresExtension(root)) return workspace.config.importExtension
  const counts = new Map<ImportExtension, number>()
  for (const reference of workspace.references)
    if (isRelative(reference.specifier) && future.listed.includes(future.packAt(reference.file)))
      counts.set(styleOf(reference.specifier), (counts.get(styleOf(reference.specifier)) ?? 0) + 1)
  const [best] = [...counts].sort(([, left], [, right]) => right - left)
  const top = best?.[1] ?? 0
  return counts.get(workspace.config.importExtension) === top || best === undefined ? workspace.config.importExtension : best[0]
}

const isDone = (context: Context, analysis: Analysis): boolean => {
  const { root, map, workspace, future, walker } = context
  const pack = analysis.pack
  if (analysis.parent === undefined || analysis.problems.length > 0) return false
  const step = stepMapOf(map, future, pack)
  const tests = [...future.siblings].filter(([from, to]) => !future.held.has(from) && landsIn(future.listed, to) === pack)
  const moves = [...Object.entries(step.files), ...Object.entries(step.folders), ...tests]
  if (!moves.every(([from, to]) => !existsSync(path.join(root, from)) && existsSync(path.join(root, to)))) return false
  const manifest = path.join(root, manifestOf(pack))
  if (!existsSync(manifest) || readFileSync(manifest, "utf8") !== manifestText(root, analysis)) return false
  if (analysis.door.size > 0 || analysis.inbound.length > 0) return false
  const parentPlan = parentText(root, analysis, walker, future)
  if (typeof parentPlan === "string" || parentPlan.changes.length > 0) return false
  const nested = workspace.packs.find((item) => item.name === pack)
  const parent = workspace.packs.find((item) => item.name === analysis.parent?.name)
  if (nested === undefined || parent === undefined) return false
  const generated = planGenerated(styled(workspace, context.style), [nested, parent], walker)
  return generated.problems.length === 0 && generated.planned.every((item) => difference(root, item) === undefined)
}

const mapRefusals = (workspace: Workspace, map: PackMap, future: Future, mapFile: string): string[] => {
  const again = `then run ts-packwerk split --map ${mapFile} --dry-run`
  const listed = map.packs.join(", ")
  const entries = [...Object.entries(map.files), ...Object.entries(map.folders)]
  const lost = entries
    .filter(([, to]) => landsIn(map.packs, to) === undefined)
    .map(([from, to]) => `${from} -> ${to} lands in no pack listed in packs (${listed}); map it under one of them or remove the entry, ${again}`)
  const counts = new Map<string, number>()
  for (const file of workspace.files) counts.set(future.packAt(file), (counts.get(future.packAt(file)) ?? 0) + 1)
  const empty = map.packs
    .filter((pack) => (counts.get(pack) ?? 0) === 0)
    .map((pack) => `${pack} gets no file from ${mapFile}; map files into it or remove it from packs, ${again}`)
  return [...lost, ...empty]
}

const doorCode = (root: string, pack: string, mapFile: string): string[] =>
  holdsCode(root, [{ pack, file: doorOf(pack), text: "", meaning: { kind: "door", entries: [] } }], `ts-packwerk split --map ${mapFile}`)

type Ran = { readonly report: StepReport; readonly leftBehind: readonly LeftBehind[] }

const runStep = async (context: Context, step: number, options: Options): Promise<Ran | string> => {
  const { root, map, style } = context
  const early = context.future
  const pack = map.packs[step - 1] ?? ""
  const stepMap = stepMapOf(map, early, pack)
  const movePlan = await planMove(root, stepMap)
  if (movePlan.problems.length > 0) return movePlan.problems.join("\n")
  const kept = keptIn(early, pack)
  applyMove(movePlan)
  forgetTracked()
  const workspace = await loadWorkspace(root)
  const future = futureOf(workspace, map)
  const walker = exportWalker(workspace)
  const analysis = analyse(workspace, future, walker, pack, options.mapFile)
  if (analysis.problems.length > 0) return analysis.problems.join("\n")
  const written: string[] = []
  const write = (file: string, text: string) => {
    const full = path.join(root, file)
    if (existsSync(full) && readFileSync(full, "utf8") === text) return
    writeFileSync(full, text)
    written.push(file)
  }
  const parentPlan = parentText(root, analysis, walker, future)
  if (typeof parentPlan === "string") return `${parentPlan}, then run ts-packwerk split --map ${options.mapFile}`
  write(manifestOf(pack), manifestText(root, analysis))
  const problems: string[] = []
  const nested = readPack(root, path.join(root, manifestOf(pack)), workspace.config, problems)
  const packs = [...workspace.packs.filter((item) => item.name !== pack), nested]
  const doorFile = doorOf(pack)
  const generated = planGenerated(styled({ ...workspace, packs }, style), [nested], walker)
  const refused = [...problems, ...generated.problems.map((item) => item.message)]
  if (refused.length > 0) return refused.join("\n")
  for (const item of writeGenerated(root, generated.planned, false).written) written.push(item.file)
  const rerouted: (Reroute & { door: string })[] = []
  const left: string[] = []
  for (const [file, items] of groupBy(analysis.inbound, (item) => item.reference.file)) {
    const result = rerouteFile(root, file, items, doorFile, walker, analysis.aliases)
    if (result.problems.length > 0) return result.problems.join("\n")
    write(file, result.text)
    rerouted.push(...result.done.map((item) => ({ ...item, door: doorFile })))
    left.push(...result.left)
  }
  if (analysis.parent !== undefined) {
    if (parentPlan.changes.length > 0) write(manifestOf(analysis.parent.name), parentPlan.text)
    if (analysis.parent.doors.length > 0) {
      forgetTracked()
      const after = await loadWorkspace(root)
      const parent = after.packs.find((item) => item.name === analysis.parent?.name)
      if (parent !== undefined) {
        const again = planGenerated(styled(after, style), [parent])
        if (again.problems.length > 0) return again.problems.map((item) => item.message).join("\n")
        for (const item of writeGenerated(root, again.planned, false).written) written.push(item.file)
      }
    }
  }
  const moves = movePlan.moves.map((item) => ({ from: item.from, to: item.to }))
  const done = moves.length === 0 && written.length === 0 && movePlan.texts.size === 0
  return {
    report: {
      step,
      pack,
      done,
      moves,
      kept,
      written: [...new Set(written)],
      door: doorRecord(analysis, future),
      rerouted,
      parent: parentPlan.changes,
      parentFile: manifestOf(analysis.parent?.name ?? "."),
      left,
    },
    leftBehind: movePlan.leftBehind,
  }
}

const unique = (items: readonly LeftBehind[]): LeftBehind[] => [
  ...new Map(items.map((item) => [`${item.file}\n${String(item.line)}\n${item.note}`, item])).values(),
]

export const split = async (root: string, map: PackMap, options: Options, io: Io): Promise<number> => {
  forgetTracked()
  const workspace = await loadWorkspace(root)
  if (workspace.problems.length > 0) {
    for (const problem of workspace.problems) io.err(`config  ${problem}`)
    return 2
  }
  const total = map.packs.length
  const stepCommand = `ts-packwerk split --map ${options.mapFile} --step 1`
  if (options.step !== undefined && (!Number.isInteger(options.step) || options.step < 1 || options.step > total)) {
    io.err(`split  --step takes a number from 1 to ${String(total)}, one per pack in ${options.mapFile}; run ${stepCommand}`)
    return 2
  }
  if (!options.dryRun && repairDoors(root, workspace, futureOf(workspace, map))) return split(root, map, options, io)
  const future = futureOf(workspace, map)
  const mapIssues = [...mapProblems(workspace, map), ...mapRefusals(workspace, map, future, options.mapFile)]
  if (map.packs.length === 0) mapIssues.push(`${options.mapFile} lists no packs; list the nested packs bottom first under packs, then run ts-packwerk plan --map ${options.mapFile}`)
  if (mapIssues.length > 0) {
    for (const problem of mapIssues) io.err(`split  ${problem}`)
    return 2
  }
  const walker = exportWalker(workspace)
  const context: Context = { root, map, workspace, future, walker, style: doorStyle(root, workspace, future) }
  const analyses = map.packs.map((pack) => analyse(workspace, future, walker, pack, options.mapFile))
  const done = analyses.map((analysis) => isDone(context, analysis))
  const wanted = options.step === undefined ? map.packs.map((_, index) => index + 1) : [options.step]
  if (options.step !== undefined) {
    const missing = map.packs.findIndex((_, index) => index < (options.step ?? 0) - 1 && done[index] !== true)
    if (missing >= 0) {
      io.err(
        `split  step ${String(missing + 1)} ${map.packs[missing] ?? ""} has not run; run ts-packwerk split --map ${options.mapFile} --step ${String(missing + 1)} first`,
      )
      return 2
    }
  }
  const pending = wanted.filter((step) => done[step - 1] !== true)
  const pendingAnalyses = new Map(pending.map((step) => [step, analyses[step - 1] as Analysis]))
  const problems = [...pendingAnalyses.values()].flatMap((analysis) => [
    ...analysis.problems,
    ...doorCode(root, analysis.pack, options.mapFile),
    ...[...groupBy(analysis.inbound, (item) => item.reference.file)].flatMap(([file, items]) =>
      rerouteFile(root, file, items, doorOf(analysis.pack), walker, analysis.aliases).problems.map(
        (problem) => `${problem}, then run ts-packwerk split --map ${options.mapFile}`,
      ),
    ),
  ])
  const union: MoveMap & { keep: string[] } = {
    files: Object.assign({}, ...pending.map((step) => stepMapOf(map, future, map.packs[step - 1] ?? "").files)) as Record<string, string>,
    folders: Object.assign({}, ...pending.map((step) => stepMapOf(map, future, map.packs[step - 1] ?? "").folders)) as Record<string, string>,
    keep: [...future.held.keys()],
  }
  const movePlan = await planMove(root, union)
  problems.push(...movePlan.problems.map((problem) => `${problem}; fix ${options.mapFile}, then run ts-packwerk split --map ${options.mapFile}`))
  if (problems.length > 0) {
    for (const problem of new Set(problems)) io.err(`split  ${problem}`)
    return 2
  }
  const reports: StepReport[] = []
  const leftBehind: LeftBehind[] = options.dryRun ? [...movePlan.leftBehind] : []
  const skipped = (step: number): StepReport => ({
    step,
    pack: map.packs[step - 1] ?? "",
    done: true,
    moves: [],
    kept: [],
    written: [],
    door: {},
    rerouted: [],
    parent: [],
    parentFile: "",
    left: [],
  })
  for (const step of wanted) {
    const analysis = pendingAnalyses.get(step)
    if (analysis === undefined) {
      reports.push(skipped(step))
      continue
    }
    if (options.dryRun) {
      const pack = analysis.pack
      const moves = movePlan.moves
        .filter((item) => landsIn(map.packs, item.to) === pack)
        .map((item) => ({ from: item.from, to: item.to }))
      reports.push(plannedStep(step, analysis, future, moves))
      continue
    }
    const result = await runStep(context, step, options)
    if (typeof result === "string") {
      for (const line of result.split("\n"))
        io.err(`split  step ${String(step)} ${map.packs[step - 1] ?? ""}: ${line}; run the same command again to finish`)
      return 2
    }
    reports.push(result.report)
    leftBehind.push(...result.leftBehind)
  }
  const fresh = options.dryRun || reports.every((report) => report.done) ? [] : await freshFindings(root)
  if (typeof fresh === "string") {
    io.err(`config  ${fresh}`)
    return 2
  }
  const mapPath = path.relative(realpathSync(root), realpathSync(path.resolve(options.mapFile))).split(path.sep).join("/")
  const behind = unique(leftBehind).filter((item) => item.file !== mapPath)
  if (options.json) {
    io.out(JSON.stringify({ dryRun: options.dryRun, steps: reports, leftBehind: behind, fresh }, null, 2))
    return fresh.length > 0 ? 1 : 0
  }
  for (const report of reports) for (const line of stepText(report, options.dryRun)) io.out(line)
  for (const line of leftBehindText(behind)) io.out(line)
  for (const finding of fresh) io.out(findingLine(finding))
  if (fresh.length > 0)
    io.out(`${String(fresh.length)} violations after the split; fix each as its line says, then run ts-packwerk check`)
  else if (!options.dryRun && reports.some((report) => !report.done)) io.out("check passes; run ts-packwerk check to see it")
  return fresh.length > 0 ? 1 : 0
}
