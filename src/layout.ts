import path from "node:path"
import { advisedLimit, driftWords } from "./headroom.ts"
import { manifestFile, type Pack } from "./manifests.ts"
import type { Finding } from "./rules.ts"
import { matcherOf } from "./placeholders.ts"
import { fill, type Template } from "./template.ts"
import { trackedFiles } from "./tracked.ts"
import { packOf, todoFile } from "./workspace.ts"

type Packs = { readonly root: string; readonly packs: readonly Pack[] }

type Sized = Packs & {
  readonly config: { readonly maxFiles: number | undefined; readonly budgetHeadroom: number | undefined }
}

export type Candidate = { readonly path: string; readonly pack: string; readonly entry: string }

export type Where = {
  readonly path: string
  readonly admitted: { readonly pack: string; readonly entry: string | null } | null
  readonly candidates: readonly Candidate[]
}

const inside = (pack: Pack, file: string): string => (pack.name === "." ? file : file.slice(pack.name.length + 1))

const rooted = (pack: Pack, file: string): string => (pack.name === "." ? file : `${pack.name}/${file}`)

const own = new Set([manifestFile, todoFile])

const specificity = (template: Template): number => template.path.replace(/\*\*|\*|\{[^}]*\}/g, "").length

const admitting = (pack: Pack, file: string): Template | undefined => {
  const local = inside(pack, file)
  const matched = (pack.layout ?? []).filter((entry) => entry.regex.test(local))
  return matched.sort((left, right) => specificity(right) - specificity(left))[0]
}

const placed = (template: Template, name: string): string => {
  const values = template.last.exec(name)?.groups ?? {}
  const pieces = fill(template, values).split("/")
  return [...pieces.slice(0, -1).filter((item) => item !== "**"), name].join("/")
}

const suffixOf = (name: string): string => name.slice(name.indexOf(".") >>> 0)

type UnitShape = { readonly prefix: string; readonly unit: string; readonly suffix: string } | null

const unitShapes = new WeakMap<Template, UnitShape>()

const unitShape = (template: Template): UnitShape => {
  const known = unitShapes.get(template)
  if (known !== undefined) return known
  const pieces = template.path.split("/")
  const first = pieces.findIndex((item) => item.includes("<"))
  const last = pieces.at(-1) ?? ""
  const unit = /^<([A-Za-z_][A-Za-z0-9_]*)>$/.exec(pieces.at(-2) ?? "")?.[1]
  const shape =
    !template.literalLast || first < 0 || unit === undefined || !last.includes(".")
      ? null
      : { prefix: pieces.slice(0, first).join("/"), unit, suffix: suffixOf(last) }
  unitShapes.set(template, shape)
  return shape
}

const asUnit = (template: Template, folder: string, name: string): string | undefined => {
  const shape = unitShape(template)
  const dot = name.indexOf(".")
  if (shape === null || shape.prefix !== folder || dot <= 0 || shape.suffix !== suffixOf(name)) return undefined
  return fill(template, { [shape.unit]: name.slice(0, dot) }).split("/").filter((item) => item !== "**").join("/")
}

const literalLength = (template: Template): number =>
  (template.path.split("/").at(-1) ?? "").replace(/<[^>]*>|\{[^}]*\}|\*/g, "").length

const shared = (given: readonly string[], entry: string): number => {
  let count = 0
  let at = 0
  for (;;) {
    const end = entry.indexOf("/", at)
    if (end < 0 || count >= given.length || entry.slice(at, end) !== given[count]) return count
    count += 1
    at = end + 1
  }
}

const globbed = (candidate: string): boolean => /[*{}[\]]/.test(path.posix.dirname(candidate))

export const whereTo = (space: { readonly packs: readonly Pack[] }, given: string, isPath = given.includes("/")): Where => {
  const file = path.posix.normalize(given.split(path.sep).join("/")).replace(/^\.\//, "")
  const holder = packOf(space.packs, file)
  if (holder !== undefined) {
    if (holder.layout === undefined) return { path: file, admitted: { pack: holder.name, entry: null }, candidates: [] }
    const entry = own.has(inside(holder, file)) ? manifestFile : admitting(holder, file)?.text
    if (entry !== undefined) return { path: file, admitted: { pack: holder.name, entry }, candidates: [] }
  }
  const name = path.posix.basename(file)
  const folder = path.posix.dirname(file)
  const pieces = folder.split("/")
  const ranked = space.packs.flatMap((pack) => {
    if (pack.layout === undefined)
      return pack === holder ? [{ rank: 0, literal: 0, near: 0, candidate: { path: rooted(pack, name), pack: pack.name, entry: "" } }] : []
    return pack.layout.flatMap((template) => {
      const base = pack === holder ? 0 : 2
      const near = shared(pieces, rooted(pack, template.path))
      const candidate = (at: string) => ({ path: rooted(pack, at), pack: pack.name, entry: template.text })
      if (template.last.test(name) && (pack === holder || template.literalLast || !isPath))
        return [
          {
            rank: base + (template.literalLast ? 0 : 1),
            literal: literalLength(template),
            near,
            candidate: candidate(placed(template, name)),
          },
        ]
      const unit = pack === holder ? asUnit(template, inside(pack, folder), name) : undefined
      return unit === undefined
        ? []
        : [{ rank: base + (template.optional ? 0.75 : 0.5), literal: 0, near, candidate: candidate(unit) }]
    })
  })
  const seen = new Set<string>()
  const candidates = ranked
    .sort((left, right) => left.rank - right.rank || right.literal - left.literal || right.near - left.near)
    .map((item) => item.candidate)
    .filter((item) => item.path !== file && !globbed(item.path) && !seen.has(item.path) && seen.add(item.path))
    .slice(0, 5)
  return { path: file, admitted: null, candidates }
}

export const whereText = (answer: Where): string[] => {
  const { admitted, candidates } = answer
  if (admitted !== null)
    return [
      admitted.entry === null
        ? `${answer.path}: ${admitted.pack}, which declares no layout, so any file fits`
        : `${answer.path}: ${admitted.pack}, layout entry ${admitted.entry}`,
    ]
  if (candidates.length === 0)
    return [`${answer.path} fits no layout entry; add an entry for it to the layout of the pack.yml that should hold it`]
  return [
    `${answer.path} fits no layout as given; it could go:`,
    ...candidates.map((item) =>
      item.entry === "" ? `  ${item.path}  (${item.pack}, no layout)` : `  ${item.path}  (${item.pack}, layout entry ${item.entry})`,
    ),
  ]
}

const finding = (rule: "layout" | "folder_size", file: string, pack: string, message: string): Finding => ({
  rule,
  file,
  line: 0,
  column: 0,
  fromPack: pack,
  toPack: pack,
  target: file,
  message,
})

const misplaced = (space: Packs, pack: Pack, file: string): Finding => {
  const best = whereTo(space, file).candidates[0]
  const could = best === undefined ? `add an entry for it to ${rooted(pack, manifestFile)} layout` : `it could go ${best.path}`
  return finding("layout", file, pack.name, `${file} is not in ${pack.name}'s layout; ${could}; run ts-packwerk where ${file}`)
}

const covering = (template: Template, entries: readonly Template[]): Template[] =>
  entries.filter((other) => template.placeholders.every((name) => other.placeholders.includes(name)))

const makeIt = (pack: Pack, missing: string): string =>
  pack.doors.some((entry) => entry.file === missing) || pack.lists.some((list) => matcherOf(list.file).match(missing) !== undefined)
    ? "run ts-packwerk generate"
    : `run ts-packwerk new ${path.posix.dirname(missing) === "." ? missing : path.posix.dirname(missing)}`

const packLayoutFindings = (space: Packs, pack: Pack, held: readonly string[]): Finding[] => {
  const entries = pack.layout ?? []
  const plain = new Set(entries.filter((entry) => entry.required && entry.placeholders.length === 0).map((entry) => entry.path))
  const patterned = entries.filter((entry) => !plain.has(entry.path))
  const binding = patterned.filter((entry) => entry.placeholders.length > 0)
  const requiredBinding = binding.filter((entry) => entry.required)
  const present = new Set(held)
  const found: Finding[] = []
  const bound = new Map<string, string>()
  for (const file of held) {
    const local = inside(pack, file)
    if (own.has(local) || plain.has(local)) continue
    if (!patterned.some((entry) => entry.regex.test(local))) {
      found.push(misplaced(space, pack, file))
      continue
    }
    const matched = binding.filter((entry) => entry.regex.test(local))
    for (const required of requiredBinding) {
      for (const entry of covering(required, matched)) {
        const groups = entry.regex.exec(local)?.groups ?? {}
        const missing = rooted(pack, fill(required, groups))
        if (!present.has(missing) && !bound.has(missing)) bound.set(missing, file)
      }
    }
  }
  for (const entry of entries) {
    if (!entry.required || entry.placeholders.length > 0) continue
    const missing = rooted(pack, entry.path)
    if (!present.has(missing))
      found.push(finding("layout", missing, pack.name, `${missing} is missing; ${pack.name}'s layout needs it; ${makeIt(pack, missing)}`))
  }
  for (const [missing, by] of bound)
    found.push(
      finding("layout", missing, pack.name, `${missing} is missing; ${pack.name}'s layout needs it beside ${by}; ${makeIt(pack, missing)}`),
    )
  return found
}

export const layoutFindings = (space: Packs): Finding[] => {
  const laid = space.packs.filter((pack) => pack.layout !== undefined)
  if (laid.length === 0) return []
  const held = new Map<Pack, string[]>(laid.map((pack) => [pack, []]))
  const prefixes = laid.map((pack) => (pack.name === "." ? "" : `${pack.name}/`))
  for (const file of trackedFiles(space.root)) {
    if (!prefixes.some((prefix) => file.startsWith(prefix))) continue
    const pack = packOf(space.packs, file)
    if (pack !== undefined) held.get(pack)?.push(file)
  }
  return laid.flatMap((pack) => packLayoutFindings(space, pack, held.get(pack) ?? []))
}

type Folder = {
  readonly folder: string
  readonly pack: Pack | undefined
  readonly count: number
  readonly limit: number
  readonly local: string
  readonly named: boolean
}

export const filesPerFolder = (root: string): Map<string, number> => {
  const counts = new Map<string, number>()
  for (const file of trackedFiles(root)) {
    const folder = path.posix.dirname(file)
    counts.set(folder, (counts.get(folder) ?? 0) + 1)
  }
  return counts
}

const folders = (space: Sized): Folder[] => {
  const sized = space.config.maxFiles !== undefined || space.packs.some((pack) => pack.maxFiles !== undefined)
  if (!sized) return []
  return [...filesPerFolder(space.root)].flatMap(([folder, count]) => {
    const pack = packOf(space.packs, folder)
    const limits = pack?.maxFiles
    const local = pack === undefined || folder === pack.name ? "." : inside(pack, folder)
    const named = limits instanceof Map ? limits.get(local) : undefined
    const limit = named ?? (typeof limits === "number" ? limits : space.config.maxFiles)
    return limit === undefined ? [] : [{ folder, pack, count, limit, local, named: named !== undefined }]
  })
}

const files = (count: number): string => `${String(count)} ${count === 1 ? "file" : "files"}`

export const folderFindings = (space: Sized): Finding[] =>
  folders(space).flatMap((item) => {
    if (item.count <= item.limit) return []
    const headroom = space.config.budgetHeadroom
    const raised = headroom === undefined ? "" : `raise max_files to ${String(advisedLimit("max_files", item.count, headroom))}, or `
    return [
      finding(
        "folder_size",
        item.folder,
        item.pack?.name ?? "",
        `${item.folder} holds ${files(item.count)}, over its max_files of ${String(item.limit)}; move files into subfolders, or ${raised}split the pack with ts-packwerk plan; to move one, run ts-packwerk move ${item.folder}/<file> ${item.folder}/<subfolder>/<file>`,
      ),
    ]
  })

export const folderDriftFindings = (space: Sized): Finding[] => {
  const headroom = space.config.budgetHeadroom
  if (headroom === undefined) return []
  return folders(space).flatMap((item) => {
    if (!item.named || item.pack === undefined) return []
    const budget = `max_files ${item.local}`
    const words = driftWords(budget, item.limit, item.count, headroom)
    if (words === undefined) return []
    return [
      {
        rule: "budget_drift",
        file: item.pack.name === "." ? manifestFile : `${item.pack.name}/${manifestFile}`,
        line: 1,
        column: 1,
        fromPack: item.pack.name,
        toPack: item.pack.name,
        target: budget,
        message: `${item.pack.name} ${words}`,
      },
    ]
  })
}

export const folderNotes = (space: Sized): string[] =>
  space.config.budgetHeadroom !== undefined
    ? []
    : folders(space).flatMap((item) =>
        item.named && item.count < item.limit
          ? [`${item.folder} holds ${files(item.count)} under its max_files of ${String(item.limit)}; lower it to ${String(item.count)}`]
          : [],
      )
