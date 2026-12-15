import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { parseSync } from "oxc-parser"
import { parseFile } from "./parsed.ts"
import YAML, { isMap, isScalar, isSeq } from "yaml"
import { door, publicNames, type DoorName } from "./door.ts"
import { exportWalker } from "./exports.ts"
import { holdsCode, planGenerated, writeGenerated } from "./generate.ts"
import { advisedLimit } from "./headroom.ts"
import type { DoorSource } from "./generated-manifest.ts"
import { manifestFile } from "./manifests.ts"
import { namesRead } from "./names.ts"
import { packOf, type Pack, type Workspace } from "./workspace.ts"

type Io = { readonly out: (line: string) => void; readonly err: (line: string) => void }

export type Shrunk = {
  readonly pack: string
  readonly dryRun: boolean
  readonly removed: readonly string[]
  readonly namespace: { readonly names: readonly string[]; readonly files: readonly string[] }
  readonly own: readonly string[]
  readonly kept: readonly { readonly names: readonly string[]; readonly reason: string }[]
  readonly unseen: readonly { readonly files: readonly string[]; readonly names: readonly string[] }[]
  readonly budget: { readonly from: number; readonly to: number } | null
  readonly written: readonly string[]
}

const plural = (count: number): string => `${String(count)} ${count === 1 ? "name" : "names"}`

const manifestOf = (pack: Pack): string => (pack.name === "." ? manifestFile : `${pack.name}/${manifestFile}`)

const inside = (pack: Pack, file: string): string => (pack.name === "." ? file : path.posix.relative(pack.name, file))

const exportedOf = (text: string): string => {
  const found = /\s+as\s+(\S+)$/.exec(text.trim())
  return found?.[1] ?? text.trim()
}

type Specifier = { readonly start: number; readonly end: number; readonly exported: { readonly name?: string; readonly value?: string } }

type Statement = {
  readonly type: string
  readonly start: number
  readonly end: number
  readonly exportKind?: string
  readonly source?: { readonly start: number; readonly end: number } | null
  readonly specifiers?: readonly Specifier[]
}

const parses = (file: string, text: string): boolean =>
  file.endsWith(".yml") ? YAML.parseDocument(text).errors.length === 0 : parseSync(file, text).errors.length === 0

const specifierName = (item: Specifier): string => item.exported.name ?? item.exported.value ?? ""

const handEdit = (text: string, file: string, remove: ReadonlySet<string>): { text: string; removed: Set<string> } => {
  const body = parseFile(file, text).program.body as unknown as Statement[]
  const removed = new Set<string>()
  let result = ""
  let at = 0
  for (const statement of body) {
    if (statement.type !== "ExportNamedDeclaration" || statement.source == null || statement.specifiers === undefined) continue
    const kept = statement.specifiers.filter((item) => !remove.has(specifierName(item)))
    if (kept.length === statement.specifiers.length) continue
    for (const item of statement.specifiers) if (remove.has(specifierName(item))) removed.add(specifierName(item))
    result += text.slice(at, statement.start)
    at = statement.end
    if (kept.length === 0) {
      if (text[at] === ";") at += 1
      if (text[at] === "\n") at += 1
      continue
    }
    const head = statement.exportKind === "type" ? "export type {" : "export {"
    const names = kept.map((item) => text.slice(item.start, item.end))
    const from = text.slice(statement.source.start, statement.source.end)
    const written = text.slice(statement.start, statement.end)
    const ending = written.trimEnd().endsWith(";") ? ";" : ""
    result += written.includes("\n")
      ? `${head}\n${names.map((name) => `  ${name},`).join("\n")}\n} from ${from}${ending}`
      : `${head} ${names.join(", ")} } from ${from}${ending}`
  }
  const edited = result + text.slice(at)
  return { text: edited.trim() === "" ? "export {}\n" : edited, removed }
}

const ownReads = (
  workspace: Workspace,
  pack: Pack,
  faceFiles: readonly string[],
  doorFiles: readonly string[],
  exported: readonly { name: string; type: boolean }[],
): Set<string> => {
  const read = new Set<string>()
  for (const reference of workspace.references) {
    if (reference.target.kind !== "file" || !faceFiles.includes(reference.target.file)) continue
    if (doorFiles.includes(reference.file) || packOf(workspace.packs, reference.file) !== pack) continue
    for (const name of namesRead(reference.names, exported)) read.add(name)
  }
  return read
}

const sourceText = (pack: Pack, source: DoorSource): string => inside(pack, source.source)

const declaredDoorEdit = (pack: Pack, removeFor: (file: string) => ReadonlySet<string>, from: ReadonlyMap<string, string>) => {
  const removed = new Map<string, Set<string>>()
  const behind = new Map<string, string[]>()
  const doors = pack.doors.map((entry) => {
    const remove = removeFor(entry.file)
    const gone = new Set<string>()
    removed.set(entry.file, gone)
    return {
      ...entry,
      sources: entry.sources.flatMap((source): DoorSource[] => {
        if (source.names === "all") {
          const held = [...remove].filter((name) => {
            const file = from.get(name) ?? ""
            return file === source.source || path.posix.matchesGlob(file, source.source)
          })
          const key = sourceText(pack, source)
          if (held.length > 0) behind.set(key, [...new Set([...(behind.get(key) ?? []), ...held])])
          return [source]
        }
        const kept = source.names.filter((item) => !remove.has(item.exported))
        for (const item of source.names) if (remove.has(item.exported)) gone.add(item.exported)
        return kept.length === 0 ? [] : [{ ...source, names: kept }]
      }),
    }
  })
  return { doors, removed, behind }
}

const editManifest = (
  text: string,
  rooted: (key: string) => string,
  removed: ReadonlyMap<string, ReadonlySet<string>>,
  budget: number | undefined,
): string => {
  const document = YAML.parseDocument(text)
  const doors = document.get("door")
  if (isMap(doors)) {
    for (const entry of doors.items) {
      const sources = entry.value
      const gone = isScalar(entry.key) ? removed.get(rooted(String(entry.key.value))) : undefined
      if (!isMap(sources) || gone === undefined || gone.size === 0) continue
      for (const source of [...sources.items]) {
        const names = source.value
        if (!isSeq(names)) continue
        names.items = names.items.filter((item) => !(isScalar(item) && gone.has(exportedOf(String(item.value)))))
        if (names.items.length === 0) sources.delete(source.key)
      }
    }
  }
  if (budget !== undefined) {
    const node = document.get("max_public_names", true)
    if (isScalar(node)) node.value = budget
  }
  return document.toString({ lineWidth: 0, flowCollectionPadding: false })
}

export const shrink = (workspace: Workspace, pack: Pack, dryRun: boolean): Shrunk | string => {
  const root = workspace.root
  const manifest = manifestOf(pack)
  const walker = exportWalker(workspace)
  const everyFace = door(workspace, pack, walker)
  const faces = everyFace.filter((face) => face.name !== "testing")
  const faceFiles = [...new Set(faces.flatMap((face) => face.files))]
  const publicFiles = [...new Set(everyFace.flatMap((face) => face.files))]
  const all = faces.flatMap((face) => face.names)
  const removable = (item: DoorName): boolean => item.use === "none"
  const unseen = faces
    .filter((face) => face.names.length > 0 && face.names.every(removable))
    .map((face) => ({ files: face.files, names: face.names.map((item) => item.name) }))
  const ownNames = new Set<string>()
  const removeOf = new Map(
    everyFace.map((face) => {
      if (face.name === "testing" || (face.names.length > 0 && face.names.every(removable))) return [face, new Set<string>()] as const
      const own = ownReads(workspace, pack, face.files, publicFiles, face.names)
      for (const item of face.names) if (removable(item) && own.has(item.name)) ownNames.add(item.name)
      return [face, new Set(face.names.filter((item) => removable(item) && !own.has(item.name)).map((item) => item.name))] as const
    }),
  )
  const removeFor = (file: string): Set<string> => {
    const sets = everyFace.filter((face) => face.files.includes(file)).map((face) => removeOf.get(face) ?? new Set<string>())
    return new Set([...(sets[0] ?? [])].filter((name) => sets.every((set) => set.has(name))))
  }
  const whole = all.filter((item) => item.use === "namespace")
  const from = new Map(all.map((item) => [item.name, item.from]))
  const kept: { names: string[]; reason: string }[] = []
  const written: string[] = []
  const writes: (() => void)[] = []
  const texts: { file: string; text: string }[] = []
  const declared = pack.doors.filter((entry) => faceFiles.includes(entry.file))
  const plain = faceFiles.filter((file) => !declared.some((entry) => entry.file === file))
  const edit = declaredDoorEdit({ ...pack, doors: declared }, removeFor, from)
  const removedFrom = new Map(edit.removed)
  for (const [source, names] of edit.behind)
    kept.push({
      names,
      reason: `behind ${source}: all in ${manifest}: ${names.join(", ")}; list the names ${source} should export instead of all`,
    })
  const hand = new Map<string, string>()
  for (const file of plain) {
    const before = readFileSync(path.join(root, file), "utf8")
    const result = handEdit(before, file, removeFor(file))
    removedFrom.set(file, result.removed)
    if (result.text !== before) hand.set(file, result.text)
  }
  const behind = new Set([...edit.behind.values()].flat())
  for (const file of faceFiles) {
    const gone = removedFrom.get(file) ?? new Set<string>()
    const stuck = [...removeFor(file)].filter((name) => !gone.has(name) && !behind.has(name))
    if (stuck.length > 0)
      kept.push({ names: stuck, reason: `${plain.includes(file) ? file : manifest} does not re-export by name: ${stuck.join(", ")}; remove them by hand` })
  }
  const removing = new Set([...removedFrom.values()].flatMap((names) => [...names]))
  const order = [...new Set(all.map((item) => item.name).filter((name) => removing.has(name)))]
  const left = new Set(
    faces.flatMap((face) =>
      face.names
        .filter((item) => !face.files.every((file) => removedFrom.get(file)?.has(item.name) === true))
        .map((item) => item.name),
    ),
  )
  const count = publicNames(walker, pack).names.size - order.filter((name) => !left.has(name)).length
  const headroom = workspace.config.budgetHeadroom
  const next = headroom === undefined || count === 0 ? count : advisedLimit("max_public_names", count, headroom)
  const budget =
    order.length > 0 && pack.maxPublicNames !== undefined && next < pack.maxPublicNames ? { from: pack.maxPublicNames, to: next } : null
  const rooted = (key: string): string => (pack.name === "." ? key : `${pack.name}/${key}`)
  if (order.length > 0) {
    const before = readFileSync(path.join(root, manifest), "utf8")
    const after = editManifest(before, rooted, edit.removed, budget?.to)
    if (after !== before) {
      texts.push({ file: manifest, text: after })
      writes.push(() => writeFileSync(path.join(root, manifest), after))
      written.push(manifest)
    }
  }
  for (const [file, text] of hand) {
    texts.push({ file, text })
    writes.push(() => writeFileSync(path.join(root, file), text))
    written.push(file)
  }
  if (declared.length > 0 && [...edit.removed.values()].some((names) => names.size > 0)) {
    const shrunk = { ...pack, doors: pack.doors.map((entry) => edit.doors.find((item) => item.file === entry.file) ?? entry) }
    const packs = workspace.packs.map((item) => (item === pack ? shrunk : item))
    const { planned, problems } = planGenerated({ ...workspace, packs }, [shrunk])
    const refused = [...problems.map((problem) => problem.message), ...holdsCode(root, planned)]
    if (refused.length > 0) return refused[0] ?? ""
    const doorFiles = new Set([...edit.removed].filter(([, names]) => names.size > 0).map(([file]) => file))
    const doorsOnly = planned.filter((item) => doorFiles.has(item.file))
    texts.push(...doorsOnly)
    writes.push(() => void writeGenerated(root, doorsOnly, false))
    written.push(...doorsOnly.map((item) => item.file))
  }
  const broken = texts.find((item) => !parses(item.file, item.text))
  if (broken !== undefined)
    return `shrink would write ${broken.file} that does not parse, so it wrote nothing; fix ${broken.file} by hand, then run ts-packwerk shrink ${pack.name}`
  if (!dryRun) for (const write of writes) write()
  return {
    pack: pack.name,
    dryRun,
    removed: order,
    namespace: { names: whole.map((item) => item.name), files: [...new Set(whole.flatMap((item) => item.namespace))].sort() },
    own: [...new Set(all.filter((item) => ownNames.has(item.name)).map((item) => item.name))],
    unseen,
    kept,
    budget,
    written: [...new Set(written)],
  }
}

export const shrinkText = (result: Shrunk): string[] => {
  const lines: string[] = []
  const { pack, dryRun, removed } = result
  lines.push(
    removed.length === 0
      ? `nothing to remove from ${pack}; run ts-packwerk door ${pack} to see who uses each name`
      : `${dryRun ? "would remove" : "removed"} ${plural(removed.length)} from ${pack}: ${removed.join(", ")}; ${dryRun ? `run ts-packwerk shrink ${pack} to remove them` : "run ts-packwerk check"}`,
  )
  if (result.namespace.names.length > 0)
    lines.push(
      `kept ${plural(result.namespace.names.length)} reached only through a whole namespace: ${result.namespace.names.join(", ")}; look at ${result.namespace.files.join(", ")} and import the names it reads, then run ts-packwerk shrink ${pack}`,
    )
  if (result.own.length > 0)
    lines.push(`kept ${plural(result.own.length)} the pack's own files read through its door: ${result.own.join(", ")}; import them from their source files, then run ts-packwerk shrink ${pack}`)
  for (const face of result.unseen)
    lines.push(
      `kept ${plural(face.names.length)}: every name of ${face.files.join(", ")} looks unused, so something may load ${pack} in a way ts-packwerk cannot see, such as a script or a path in a string; check, then remove them by hand`,
    )
  for (const item of result.kept) lines.push(`cannot remove ${plural(item.names.length)} ${item.reason}`)
  if (result.budget !== null)
    lines.push(`max_public_names ${dryRun ? "would go" : "lowered"} from ${String(result.budget.from)} to ${String(result.budget.to)}`)
  return lines
}

export const runShrink = (workspace: Workspace, pack: Pack, dryRun: boolean, json: boolean, io: Io): number => {
  const result = shrink(workspace, pack, dryRun)
  if (typeof result === "string") {
    io.err(result)
    return 2
  }
  io.out(json ? JSON.stringify(result, null, 2) : shrinkText(result).join("\n"))
  return 0
}
