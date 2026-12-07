import { existsSync, lstatSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { whereText, whereTo } from "./layout.ts"
import { manifestFile } from "./manifests.ts"
import { camelCase, fillTemplate, matcherOf } from "./placeholders.ts"
import { compileTemplate, fill, type Template } from "./template.ts"
import { openSetup, packOf, type Pack } from "./workspace.ts"

type Io = { readonly out: (line: string) => void; readonly err: (line: string) => void }

type Binding = Readonly<Record<string, string>>

const code = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"])

export const starterText = (file: string): string => {
  const extension = path.posix.extname(file)
  if (code.has(extension)) return "export {}\n"
  return extension === ".json" ? "{}\n" : ""
}

const inside = (pack: Pack, file: string): string => (pack.name === "." ? file : file === pack.name ? "" : file.slice(pack.name.length + 1))

const manifestOf = (pack: Pack): string => (pack.name === "." ? manifestFile : `${pack.name}/${manifestFile}`)

const rooted = (pack: Pack, file: string): string => (pack.name === "." ? file : `${pack.name}/${file}`)

const folders = new WeakMap<Template, RegExp | null>()

const folderOf = (template: Template): RegExp | null => {
  const known = folders.get(template)
  if (known !== undefined) return known
  const folder = path.posix.dirname(template.path)
  const regex = folder === "." ? /^$/ : folder.includes("**") ? null : compileTemplate(folder).regex
  folders.set(template, regex)
  return regex
}

type Found = { binding: Binding; file: Template | undefined }

const widest = (found: readonly Found[]): Found | undefined =>
  found.reduce<Found | undefined>((best, item) => (best === undefined || Object.keys(item.binding).length > Object.keys(best.binding).length ? item : best), undefined)

const bindingOf = (entries: readonly Template[], local: string, folder: boolean): Found | undefined => {
  const files = folder
    ? []
    : entries.flatMap((entry): Found[] => {
        const groups = entry.regex.exec(local)
        return groups === null ? [] : [{ binding: groups.groups ?? {}, file: entry }]
      })
  const folders = entries.flatMap((entry): Found[] => {
    const groups = folderOf(entry)?.exec(local)
    return groups === null || groups === undefined ? [] : [{ binding: groups.groups ?? {}, file: undefined }]
  })
  const bound = (item: Found): boolean => Object.keys(item.binding).length > 0
  return widest(files.filter(bound)) ?? widest(folders.filter(bound)) ?? files[0] ?? folders[0]
}

const present = (file: string): boolean => lstatSync(file, { throwIfNoEntry: false }) !== undefined

const dangling = (file: string): boolean => present(file) && statSync(file, { throwIfNoEntry: false }) === undefined

export const relativePath = (root: string, given: string): string | undefined => {
  const text = given.replace(/\\/g, "/").trim()
  const real = realpathSync(root)
  const relative = path.isAbsolute(text) ? path.relative(real, text).split(path.sep).join("/") : text
  const file = path.posix.normalize(relative).replace(/^\.\//, "").replace(/\/$/, "")
  if (file === "" || file === ".." || file.startsWith("../") || path.isAbsolute(file)) return undefined
  return file
}

const blockedBy = (root: string, file: string): string | undefined => {
  for (let at = path.posix.dirname(file); at !== "."; at = path.posix.dirname(at)) {
    const full = path.join(root, at)
    if (present(full) && statSync(full, { throwIfNoEntry: false })?.isDirectory() !== true) return at
  }
  return undefined
}

const generatedFiles = (pack: Pack, binding: Binding): Set<string> =>
  new Set([...pack.doors.map((entry) => entry.file), ...pack.lists.map((list) => fillTemplate(list.file, binding))])

const listLines = (pack: Pack, created: readonly string[]): string[] =>
  pack.lists.flatMap((list) => {
    const items = matcherOf(list.items)
    return created.flatMap((file) => {
      const binding = items.match(file)
      if (binding === undefined) return []
      const placeholder = /^<([A-Za-z_][A-Za-z0-9_]*)>$/.exec(list.export)?.[1]
      const name =
        list.export === "default"
          ? "export default"
          : placeholder === undefined
            ? list.export
            : camelCase(binding[placeholder] ?? "")
      return [`write ${name} in ${file}, then run ts-packwerk generate`]
    })
  })

const newPack = (root: string, given: string | undefined, dryRun: boolean, io: Io): number => {
  const folder = given === undefined ? undefined : relativePath(root, given)
  if (folder === undefined) {
    io.err("new pack needs a folder inside the repository, as in ts-packwerk new pack <folder>")
    return 2
  }
  const manifest = `${folder}/${manifestFile}`
  if (dangling(path.join(root, manifest))) {
    io.err(`${manifest} is a link to nothing; remove it, then run ts-packwerk new pack ${folder}`)
    return 1
  }
  if (existsSync(path.join(root, manifest))) {
    io.err(`${manifest} already exists; run ts-packwerk explain ${folder} to see it`)
    return 1
  }
  const setup = openSetup(root)
  let packaged = false
  for (let at = folder; ; at = path.posix.dirname(at)) {
    if (existsSync(path.join(root, at, "package.json"))) packaged = true
    if (at === "." || packaged) break
  }
  if (!packaged && packOf(setup.packs, folder) === undefined) {
    io.err(`${folder} is in no package and no pack; add a package.json to it or a folder above it, then run ts-packwerk new pack ${folder}`)
    return 1
  }
  const blocked = blockedBy(root, manifest)
  if (blocked !== undefined) {
    io.err(`${blocked} is a file, so ${manifest} cannot be written; pick another folder and run ts-packwerk new pack <folder>`)
    return 1
  }
  if (!dryRun) {
    mkdirSync(path.join(root, folder), { recursive: true })
    writeFileSync(path.join(root, manifest), "dependencies: []\n")
  }
  io.out(`${dryRun ? "would write" : "wrote"} ${manifest}; add the packs it uses to dependencies, then run ts-packwerk check`)
  return 0
}

export const runNew = (root: string, rest: readonly string[], dryRun: boolean, io: Io): number => {
  if (rest[0] === "pack" && rest.length <= 2) return newPack(root, rest[1], dryRun, io)
  const given = rest.length === 1 ? relativePath(root, rest[0] ?? "") : undefined
  if (given === undefined) {
    io.err("new needs one unit folder or file inside the repository, as in ts-packwerk new packages/taste/src/blocks/show/quote")
    return 2
  }
  const setup = openSetup(root)
  if (setup.problems.length > 0) {
    for (const problem of setup.problems) io.err(`config  ${problem}`)
    return 2
  }
  const pack = packOf(setup.packs, given)
  if (pack !== undefined && pack.layout === undefined) {
    io.err(
      `${pack.name} has no layout, and new needs one to know which files to create; add layout to ${manifestOf(pack)}, or run ts-packwerk where ${given}`,
    )
    return 1
  }
  const asFolder = /[\\/]$/.test((rest[0] ?? "").trim()) || statSync(path.join(root, given), { throwIfNoEntry: false })?.isDirectory() === true
  const found = pack?.layout === undefined ? undefined : bindingOf(pack.layout, inside(pack, given), asFolder)
  if (pack?.layout === undefined || found === undefined) {
    io.out(whereText(whereTo(setup, given)).join("\n"))
    return 1
  }
  const keys = Object.keys(found.binding)
  const generated = generatedFiles(pack, found.binding)
  const wanted = pack.layout
    .filter((entry) => entry.required && entry.placeholders.length > 0 && entry.placeholders.every((name) => keys.includes(name)))
    .map((entry) => rooted(pack, fill(entry, found.binding)))
  if (found.file !== undefined) wanted.push(given)
  const files = [...new Set(wanted)]
    .filter((file) => !generated.has(file) && packOf(setup.packs, file) === pack && statSync(path.join(root, file), { throwIfNoEntry: false }) === undefined)
    .sort()
  const broken = files.filter((file) => dangling(path.join(root, file)))
  if (broken.length > 0) {
    for (const file of broken) io.err(`${file} is a link to nothing; remove it, then run ts-packwerk new ${given}`)
    return 1
  }
  if (wanted.length === 0) {
    io.out(
      `${given}: no required entry of ${pack.name}'s layout names a file here, so nothing was created; an entry with *, **, {} or a closing ? is never required, so list each file the unit needs on its own line in ${pack.name}/pack.yml layout, then run ts-packwerk new ${given}`,
    )
    return 1
  }
  if (files.length === 0) {
    io.out(`${given}: every file ${pack.name}'s layout needs is there; nothing created`)
    return 0
  }
  const blocked = files.map((file) => [file, blockedBy(root, file)] as const).filter(([, at]) => at !== undefined)
  if (blocked.length > 0) {
    for (const [file, at] of blocked)
      io.err(`${at ?? ""} is a file, so ${file} cannot be created; move ${at ?? ""} away, then run ts-packwerk new ${given}`)
    return 1
  }
  if (!dryRun)
    for (const file of files) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
      writeFileSync(path.join(root, file), starterText(file), { flag: "wx" })
    }
  io.out([...files.map((file) => `${dryRun ? "would create" : "created"} ${file}`), ...listLines(pack, files)].join("\n"))
  return 0
}
