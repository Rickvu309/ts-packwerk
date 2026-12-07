import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { parseFile } from "./parsed.ts"
import { exportWalker, type Exported, type ExportWalker } from "./exports.ts"
import { isGlob, namedText, type Door, type DoorSource, type ImportExtension, type List } from "./generated-manifest.ts"
import { manifestFile } from "./manifests.ts"
import { camelCase, fillTemplate, matcherOf } from "./placeholders.ts"
import type { Finding } from "./rules.ts"
import { trackedFiles } from "./tracked.ts"
import { isPublic, isTestPath, type Pack, type Workspace } from "./workspace.ts"

export type DoorEntry = { readonly file: string; readonly imported: string; readonly exported: string; readonly type: boolean }

export type ListItem = { readonly local: string; readonly file: string; readonly imported: string }

export type Meaning =
  | { readonly kind: "door"; readonly entries: readonly DoorEntry[] }
  | { readonly kind: "list"; readonly name: string; readonly items: readonly ListItem[] }

export type Planned = { readonly pack: string; readonly file: string; readonly text: string; readonly meaning: Meaning }

export type Problem = { readonly pack: string; readonly message: string }

const widest = 120

const byText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

const manifestOf = (pack: Pack): string => (pack.name === "." ? manifestFile : `${pack.name}/${manifestFile}`)

const extensionOf = (file: string, style: ImportExtension): string => {
  const extension = path.posix.extname(file)
  if (style === "ts") return extension
  const kept = extension === ".mts" || extension === ".mjs" ? ".mjs" : extension === ".cts" || extension === ".cjs" ? ".cjs" : undefined
  if (style === "none") return kept ?? ""
  return kept ?? ".js"
}

export const specifierOf = (from: string, to: string, style: ImportExtension): string => {
  const relative = path.posix.relative(path.posix.dirname(from), to)
  const bare = relative.slice(0, relative.length - path.posix.extname(relative).length)
  return `${relative.startsWith(".") ? "" : "./"}${bare}${extensionOf(to, style)}`
}

const tried: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx", ".js", ".jsx"],
  ".jsx": [".tsx", ".jsx"],
  ".mjs": [".mts", ".mjs"],
  ".cjs": [".cts", ".cjs"],
}

export const resolveSpecifier = (root: string, from: string, specifier: string): string => {
  if (!specifier.startsWith(".")) return specifier
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier))
  const extension = path.posix.extname(base)
  const stem = base.slice(0, base.length - extension.length)
  const candidates = [
    base,
    ...(tried[extension] ?? []).map((item) => `${stem}${item}`),
    ...(extension === "" || !(extension in tried) ? [".ts", ".tsx", ".js", "/index.ts", "/index.js"].map((item) => `${base}${item}`) : []),
  ]
  return candidates.find((item) => existsSync(path.join(root, item)) && !item.endsWith("/")) ?? base
}

const codeFile = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/

const declarationFile = /\.d\.[cm]?ts$/

const isCode = (file: string): boolean => codeFile.test(file) && !declarationFile.test(file)

const reserved = new Set(
  "arguments await break case catch class const continue debugger default delete do else enum eval export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof var void while with yield".split(
    " ",
  ),
)

type Plan = {
  readonly workspace: Workspace
  readonly walker: ExportWalker
  readonly known: Map<string, readonly Exported[]>
}

const exportsIn = (plan: Plan, file: string): readonly Exported[] => plan.known.get(file) ?? plan.walker.exportsOf(file).names

const exists = (plan: Plan, file: string): boolean => plan.known.has(file) || existsSync(path.join(plan.workspace.root, file))

const typeOnly = (plan: Plan, file: string, name: string): boolean => {
  const own = exportsIn(plan, file).find((item) => item.name === name)
  if (own?.type === true) return true
  if (plan.known.has(file) || own?.from === file) return false
  return plan.walker
    .chain(file, name)
    .some((hop) => plan.walker.exportsOf(hop.file).names.find((item) => item.name === hop.name)?.type === true)
}

const blockedAt = (root: string, file: string): string | undefined => {
  const parts = file.split("/")
  for (let count = 1; count <= parts.length; count += 1) {
    const at = parts.slice(0, count).join("/")
    const found = statSync(path.join(root, at), { throwIfNoEntry: false })
    if (found === undefined) return undefined
    if (count < parts.length && !found.isDirectory()) return `${at} is a file, so nothing can be written under it`
    if (count === parts.length && found.isDirectory()) return "it is a folder"
  }
  return undefined
}

const exportsOfMeaning = (plan: Plan, file: string, meaning: Meaning): Exported[] =>
  meaning.kind === "list"
    ? [{ name: meaning.name, from: file, type: false }]
    : meaning.entries.flatMap((entry) =>
        entry.exported === "*"
          ? exportsIn(plan, entry.file).filter((item) => item.name !== "default")
          : [{ name: entry.exported, from: entry.file, type: entry.type }],
      )

const oneOrMany = (head: string, items: readonly string[], tail: string): string => {
  const line = `${head}${items.join(", ")}${tail}`
  return line.length <= widest ? line : `${head.trimEnd()}\n${items.map((item) => `  ${item},`).join("\n")}\n${tail.trimStart()}`
}

const doorStatement = (specifier: string, entries: readonly DoorEntry[]): string => {
  if (entries.some((entry) => entry.exported === "*")) return `export * from "${specifier}"`
  const names = [...entries]
    .sort((left, right) => byText(left.exported, right.exported))
    .map((entry) => `${entry.type ? "type " : ""}${namedText(entry)}`)
  return oneOrMany("export { ", names, ` } from "${specifier}"`)
}

type Resolved = { readonly source: DoorSource; readonly files: readonly string[] }

type Gate = { readonly pack: Pack; readonly door: Door; readonly resolved: readonly Resolved[] }

const doorAt = (pack: Pack, door: Door): string => `${manifestOf(pack)} door ${door.file}`

const planDoor = (plan: Plan, { pack, door, resolved }: Gate, problems: Problem[]): Planned | undefined => {
  const manifest = manifestOf(pack)
  const before = problems.length
  const fail = (message: string) =>
    problems.push({ pack: pack.name, message: `${doorAt(pack, door)}: ${message}; then run ts-packwerk generate` })
  if (!isPublic(pack, door.file)) fail(`it is not one of ${pack.name}'s public files; add it to public in ${manifest}`)
  const blocked = blockedAt(plan.workspace.root, door.file)
  if (blocked !== undefined) fail(`${blocked}; change the path in ${manifest}`)
  const entries: DoorEntry[] = []
  const owners = new Map<string, string>()
  const claim = (name: string, file: string) => {
    const owner = owners.get(name)
    if (owner === undefined) owners.set(name, file)
    else fail(`${name} comes from both ${owner} and ${file}; keep one in ${manifest}`)
  }
  const usable = (file: string): boolean => {
    if (declarationFile.test(file))
      fail(`${file} is a declaration file, which a door cannot re-export at run time; name the file that holds the code in ${manifest}`)
    else if (!exists(plan, file)) fail(`${file} does not exist; fix the path in ${manifest}`)
    else return true
    return false
  }
  for (const { source, files } of resolved) {
    if (source.names === "all") {
      if (files.length === 0) fail(`the glob ${source.source} matches no file; fix it in ${manifest}`)
      for (const file of files) {
        if (!usable(file)) continue
        entries.push({ file, imported: "*", exported: "*", type: false })
        for (const item of exportsIn(plan, file)) if (item.name !== "default") claim(item.name, file)
      }
      continue
    }
    if (!usable(source.source)) continue
    const exported = new Set(exportsIn(plan, source.source).map((item) => item.name))
    for (const named of source.names) {
      if (!exported.has(named.imported)) {
        fail(`${source.source} does not export ${named.imported}; remove it from the door or export it from ${source.source}`)
        continue
      }
      claim(named.exported, source.source)
      entries.push({ file: source.source, ...named, type: typeOnly(plan, source.source, named.imported) })
    }
  }
  if (problems.length > before) return undefined
  const style = plan.workspace.config.importExtension
  const bySpecifier = new Map<string, DoorEntry[]>()
  for (const entry of entries) {
    const specifier = specifierOf(door.file, entry.file, style)
    bySpecifier.set(specifier, [...(bySpecifier.get(specifier) ?? []), entry])
  }
  const statements = [...bySpecifier]
    .sort(([left], [right]) => byText(left, right))
    .map(([specifier, items]) => doorStatement(specifier, items))
  return { pack: pack.name, file: door.file, text: `${statements.join("\n")}\n`, meaning: { kind: "door", entries } }
}

const resolveDoor = (files: readonly string[], door: Door): Resolved[] =>
  door.sources.map((source) => ({
    source,
    files:
      source.names === "all" && isGlob(source.source)
        ? files.filter((file) => file !== door.file && isCode(file) && !isTestPath(file) && path.matchesGlob(file, source.source))
        : [source.source],
  }))

const planDoors = (plan: Plan, packs: readonly Pack[], files: readonly string[], problems: Problem[]): Planned[] => {
  const gates = new Map<string, Gate>()
  for (const pack of packs) for (const door of pack.doors) gates.set(door.file, { pack, door, resolved: resolveDoor(files, door) })
  const done = new Set<string>()
  const visiting: string[] = []
  const cyclic = new Set<string>()
  const order: Gate[] = []
  const visit = (file: string): void => {
    const gate = gates.get(file)
    if (gate === undefined || done.has(file)) return
    const at = visiting.indexOf(file)
    if (at >= 0) {
      const loop = visiting.slice(at)
      for (const item of loop) cyclic.add(item)
      const reads = loop.length === 1 ? "itself" : `${loop.slice(1).join(", which reads ")}, which reads ${file} back`
      problems.push({
        pack: gate.pack.name,
        message: `${doorAt(gate.pack, gate.door)}: it reads ${reads}; drop one of the two sources in ${manifestOf(gate.pack)}, then run ts-packwerk generate`,
      })
      return
    }
    visiting.push(file)
    for (const { files: read } of gate.resolved) for (const item of read) visit(item)
    visiting.pop()
    done.add(file)
    order.push(gate)
  }
  for (const file of gates.keys()) visit(file)
  return order.flatMap((gate) => {
    if (cyclic.has(gate.door.file)) return []
    const planned = planDoor(plan, gate, problems)
    if (planned === undefined) return []
    plan.known.set(planned.file, exportsOfMeaning(plan, planned.file, planned.meaning))
    return [planned]
  })
}

const isIdentifier = (text: string): boolean => /^[A-Za-z_$][\w$]*$/.test(text)

type Candidate = { readonly file: string; readonly binding: Readonly<Record<string, string>>; readonly target: string }

const candidatesOf = (files: readonly string[], list: List): Candidate[] => {
  const items = matcherOf(list.items)
  return files.flatMap((file) => {
    const binding = items.match(file)
    return binding === undefined ? [] : [{ file, binding, target: fillTemplate(list.file, binding) }]
  })
}

const planLists = (plan: Plan, pack: Pack, list: List, candidates: readonly Candidate[], problems: Problem[]): Planned[] => {
  const manifest = manifestOf(pack)
  const at = `${manifest} lists ${list.file}`
  const fail = (message: string) => problems.push({ pack: pack.name, message: `${at}: ${message}; then run ts-packwerk generate` })
  const last = matcherOf(list.items).names.at(-1) ?? ""
  const segment = list.items.split("/").findIndex((part) => part.includes(`<${last}>`))
  const folderOf = (file: string): string => (segment < 0 ? file : file.split("/").slice(0, segment + 1).join("/"))
  const placeholder = /^<([A-Za-z_][A-Za-z0-9_]*)>$/.exec(list.export)?.[1]
  const groups = new Map<string, { binding: Readonly<Record<string, string>>; items: ListItem[] }>()
  for (const { file, binding, target } of candidates) {
    const local = camelCase(binding[last] ?? "")
    const imported =
      list.export === "default" ? "default" : placeholder === undefined ? list.export : camelCase(binding[placeholder] ?? "")
    if (!isIdentifier(local)) fail(`${file} gives the item ${local || "(empty)"}, which is not a name; rename ${folderOf(file)}`)
    else if (reserved.has(local)) fail(`${file} gives the item ${local}, which is a reserved word; rename ${folderOf(file)}`)
    else if (!exportsIn(plan, file).some((item) => item.name === imported))
      fail(`${file} does not export ${imported}; export it or change export in ${manifest}`)
    const group = groups.get(target) ?? { binding, items: [] }
    groups.set(target, group)
    group.items.push({ local, file, imported })
  }
  const style = plan.workspace.config.importExtension
  return [...groups].flatMap(([file, group]): Planned[] => {
    const blocked = blockedAt(plan.workspace.root, file)
    if (blocked !== undefined) {
      fail(`${file}: ${blocked}; change the path in ${manifest}`)
      return []
    }
    const name = fillTemplate(list.name, group.binding, camelCase)
    if (!isIdentifier(name) || reserved.has(name)) {
      fail(`${file} would export the list ${name}, which is not a name a list can take; rename its folder or change name in ${manifest}`)
      return []
    }
    const sorted = [...group.items].sort((left, right) => byText(left.local, right.local))
    const clash = sorted.find((item) => item.local === name)
    if (clash !== undefined) {
      fail(`${clash.file} gives the item ${name}, which is the list's own name; rename ${folderOf(clash.file)}`)
      return []
    }
    const at = sorted.findIndex((item, index) => sorted[index + 1]?.local === item.local)
    const [one, two] = at < 0 ? [] : [sorted[at], sorted[at + 1]]
    if (one !== undefined && two !== undefined) {
      fail(`${file} has two items named ${one.local}, from ${folderOf(one.file)} and ${folderOf(two.file)}; rename one folder`)
      return []
    }
    const imports = sorted.map((item) => {
      const specifier = specifierOf(file, item.file, style)
      if (item.imported === "default") return `import ${item.local} from "${specifier}"`
      const named = item.imported === item.local ? item.local : `${item.imported} as ${item.local}`
      return `import { ${named} } from "${specifier}"`
    })
    const exported = oneOrMany(`export const ${name} = [`, sorted.map((item) => item.local), "]")
    return [{ pack: pack.name, file, text: `${imports.join("\n")}\n\n${exported}\n`, meaning: { kind: "list", name, items: sorted } }]
  })
}

export const hasGenerated = (packs: readonly Pack[]): boolean =>
  packs.some((pack) => pack.doors.length > 0 || pack.lists.length > 0)

export const planGenerated = (
  workspace: Workspace,
  packs: readonly Pack[] = workspace.packs,
  walker: ExportWalker = exportWalker(workspace),
): { planned: Planned[]; problems: Problem[] } => {
  const problems: Problem[] = []
  const tracked = trackedFiles(workspace.root)
  const candidates = new Map<List, Candidate[]>()
  for (const pack of workspace.packs) for (const list of pack.lists) candidates.set(list, candidatesOf(tracked, list))
  const generated = new Set([
    ...workspace.packs.flatMap((pack) => pack.doors.map((door) => door.file)),
    ...[...candidates.values()].flatMap((found) => found.map((item) => item.target)),
  ])
  const plan: Plan = { workspace, walker, known: new Map() }
  const lists = packs.flatMap((pack) =>
    pack.lists.flatMap((list) =>
      planLists(plan, pack, list, (candidates.get(list) ?? []).filter((item) => !generated.has(item.file)), problems),
    ),
  )
  for (const item of lists) plan.known.set(item.file, exportsOfMeaning(plan, item.file, item.meaning))
  const files = [...new Set([...tracked, ...lists.map((item) => item.file), ...packs.flatMap((pack) => pack.doors.map((door) => door.file))])].sort()
  const planned = [...planDoors(plan, packs, files, problems), ...lists].sort((left, right) => byText(left.file, right.file))
  const seen = new Map<string, string>()
  for (const item of planned) {
    const other = seen.get(item.file)
    if (other !== undefined)
      problems.push({ pack: item.pack, message: `${item.file} is generated by both ${other} and ${item.pack}; keep one, then run ts-packwerk generate` })
    seen.set(item.file, item.pack)
  }
  return { planned, problems }
}

const lineAt = (text: string, offset: number): number => text.slice(0, offset).split("\n").length

type Node = { readonly type: string; readonly start: number; readonly [key: string]: unknown }

const readDoorMeaning = (root: string, file: string, text: string): Meaning | string | Foreign => {
  const parsed = parseFile(file, text)
  const body = parsed.program.body as unknown as Node[]
  const odd = body.find((node) => node.type !== "ExportNamedDeclaration" && node.type !== "ExportAllDeclaration")
  if (odd !== undefined) return { foreign: `line ${String(lineAt(text, odd.start))} is not a re-export` }
  const entries: DoorEntry[] = []
  for (const statement of parsed.module.staticExports) {
    for (const entry of statement.entries) {
      const specifier = entry.moduleRequest?.value
      const name = entry.exportName.kind === "Default" ? "default" : entry.exportName.name
      const said = `line ${String(lineAt(text, statement.start))} exports ${name ?? "a name"} that ts-packwerk does not write`
      if (specifier === undefined) return { foreign: said }
      if (entry.importName.kind === "All") return said
      const source = resolveSpecifier(root, file, specifier)
      if (name === null || name === undefined) entries.push({ file: source, imported: "*", exported: "*", type: entry.isType })
      else entries.push({ file: source, imported: entry.importName.name ?? name, exported: name, type: entry.isType })
    }
  }
  return { kind: "door", entries }
}

const readListMeaning = (root: string, file: string, text: string): Meaning | string | Foreign => {
  const parsed = parseFile(file, text)
  const locals = new Map<string, Omit<ListItem, "local">>()
  for (const statement of parsed.module.staticImports) {
    for (const entry of statement.entries) {
      if (entry.isType)
        return `line ${String(lineAt(text, statement.start))} imports ${entry.localName.value} as a type, and a list holds values`
      const imported = entry.importName.kind === "Default" ? "default" : (entry.importName.name ?? "*")
      locals.set(entry.localName.value, { file: resolveSpecifier(root, file, statement.moduleRequest.value), imported })
    }
  }
  const body = parsed.program.body as unknown as Node[]
  const exports = body.filter((node) => node.type !== "ImportDeclaration")
  const [only] = exports
  if (only === undefined) return "it holds no list"
  const declaration = only?.declaration as { kind?: string; declarations?: { id?: Node; init?: Node }[] } | undefined
  const [declarator] = declaration?.declarations ?? []
  const elements = declarator?.init?.type === "ArrayExpression" ? (declarator.init.elements as (Node | null)[]) : undefined
  if (exports.length !== 1 || only?.type !== "ExportNamedDeclaration" || declaration?.kind !== "const" || elements === undefined)
    return { foreign: `line ${String(lineAt(text, (exports[1] ?? only)?.start ?? 0))} is not the one exported list` }
  const items: ListItem[] = []
  for (const element of elements) {
    const local = element?.type === "Identifier" ? String(element.name) : undefined
    const found = local === undefined ? undefined : locals.get(local)
    if (local === undefined || found === undefined) return { foreign: "the list holds an item that is not an import" }
    items.push({ local, ...found })
  }
  return { kind: "list", name: String(declarator?.id?.name ?? ""), items }
}

export type Foreign = { readonly foreign: string }

export const readMeaning = (root: string, planned: Planned): Meaning | string | Foreign => {
  const full = path.join(root, planned.file)
  if (!existsSync(full)) return "it does not exist"
  const text = readFileSync(full, "utf8")
  const errors = parseFile(planned.file, text).errors
  if (errors.length > 0) return `it does not parse: ${errors[0]?.message ?? ""}`
  return planned.meaning.kind === "door" ? readDoorMeaning(root, planned.file, text) : readListMeaning(root, planned.file, text)
}

const entryText = (entry: DoorEntry): string =>
  entry.exported === "*" ? `${entry.type ? "the types of " : ""}everything from ${entry.file}` : `${entry.type ? "type " : ""}${namedText(entry)} from ${entry.file}`

const entryKey = (entry: DoorEntry): string => (entry.exported === "*" ? `* ${entry.file}` : entry.exported)

const doorDifference = (pack: string, expected: readonly DoorEntry[], actual: readonly DoorEntry[]): string | undefined => {
  const want = new Map(expected.map((entry) => [entryKey(entry), entry]))
  const have = new Map<string, DoorEntry>()
  for (const entry of actual) {
    const key = entryKey(entry)
    if (have.has(key)) return `it exports ${entry.exported} twice`
    have.set(key, entry)
  }
  const at = `${pack === "." ? "" : `${pack}/`}${manifestFile}`
  for (const key of [...new Set([...want.keys(), ...have.keys()])].sort(byText)) {
    const wanted = want.get(key)
    const held = have.get(key)
    if (held === undefined && wanted !== undefined) return `it lacks ${entryText(wanted)}, which ${at} door lists`
    if (wanted === undefined && held !== undefined) return `it exports ${entryText(held)}, which ${at} door does not list`
    if (wanted !== undefined && held !== undefined && entryText(wanted) !== entryText(held))
      return `it exports ${entryText(held)} where ${at} door gives ${entryText(wanted)}`
  }
  return undefined
}

const itemText = (item: ListItem): string =>
  `${item.local} (${item.imported === item.local ? "" : `${item.imported} `}from ${item.file})`

const listDifference = (expected: Meaning & { kind: "list" }, actual: Meaning & { kind: "list" }): string | undefined => {
  if (expected.name !== actual.name) return `it exports the list ${actual.name}, not ${expected.name}`
  const count = Math.max(expected.items.length, actual.items.length)
  for (let at = 0; at < count; at += 1) {
    const wanted = expected.items[at]
    const held = actual.items[at]
    if (wanted === undefined) return `item ${String(at + 1)} is ${itemText(held ?? { local: "", file: "", imported: "" })}, which no file gives`
    if (held === undefined) return `it lacks ${itemText(wanted)}`
    if (itemText(wanted) !== itemText(held)) return `item ${String(at + 1)} is ${itemText(held)}, not ${itemText(wanted)}`
  }
  return undefined
}

export const difference = (root: string, planned: Planned): string | undefined => {
  const actual = readMeaning(root, planned)
  if (typeof actual === "string") return actual
  if ("foreign" in actual) return actual.foreign
  const expected = planned.meaning
  if (expected.kind === "door" && actual.kind === "door") return doorDifference(planned.pack, expected.entries, actual.entries)
  if (expected.kind === "list" && actual.kind === "list") return listDifference(expected, actual)
  return "it is not the kind of file ts-packwerk writes here"
}

export type Written = { readonly file: string; readonly difference: string }

export const holdsCode = (root: string, planned: readonly Planned[], next = "ts-packwerk generate"): string[] =>
  planned.flatMap((item) => {
    const found = readMeaning(root, item)
    return typeof found === "object" && "foreign" in found
      ? [`${item.file} holds code ts-packwerk does not write (${found.foreign}); move that code into a source file or delete ${item.file}, then run ${next}`]
      : []
  })

export const writeGenerated = (root: string, planned: readonly Planned[], dryRun: boolean): { written: Written[]; current: string[] } => {
  const written: Written[] = []
  const current: string[] = []
  for (const item of planned) {
    const found = difference(root, item)
    if (found === undefined) {
      current.push(item.file)
      continue
    }
    written.push({ file: item.file, difference: found })
    if (dryRun) continue
    mkdirSync(path.dirname(path.join(root, item.file)), { recursive: true })
    writeFileSync(path.join(root, item.file), item.text)
  }
  return { written, current }
}

const finding = (pack: string, file: string, message: string): Finding => ({
  rule: "generated",
  file,
  line: 0,
  column: 0,
  fromPack: pack,
  toPack: "",
  target: file,
  message,
})

export const generatedFindings = (workspace: Workspace): Finding[] => {
  if (!hasGenerated(workspace.packs)) return []
  const { planned, problems } = planGenerated(workspace)
  return [
    ...problems.map((problem) => finding(problem.pack, problem.pack === "." ? manifestFile : `${problem.pack}/${manifestFile}`, problem.message)),
    ...planned.flatMap((item) => {
      const found = difference(workspace.root, item)
      return found === undefined ? [] : [finding(item.pack, item.file, `${item.file} is stale: ${found}; run ts-packwerk generate`)]
    }),
  ]
}
