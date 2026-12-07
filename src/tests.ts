import { existsSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import { git, GitError, renamesSince } from "./git.ts"
import { configFile, posix, type Config } from "./manifests.ts"
import { unitOf } from "./report.ts"
import { withoutQuery } from "./resolver.ts"
import { trackedFiles } from "./tracked.ts"
import { fileWorkspace, type Reference, type Workspace } from "./workspace.ts"

type TestSettings = Pick<Config, "testFiles" | "testInputs">

export type Unknown = {
  readonly file: string
  readonly owner: string
  readonly through?: readonly string[]
  readonly maybeImportedBy?: string
}

export type Moved = { readonly from: string; readonly to: string }

export type Selection = {
  readonly tests: readonly string[]
  readonly total: number
  readonly changed: number
  readonly cannotTell: readonly Unknown[]
  readonly deleted: readonly string[]
  readonly stillImported: readonly string[]
  readonly moved: readonly Moved[]
  readonly strict: boolean
  readonly types: boolean
}

const code = /\.[cm]?[jt]sx?$/

const undot = (text: string): string => text.replace(/(^|\/)\.(?=[^./])/g, "$1\u2024")

const matches = (file: string, patterns: readonly string[]): boolean =>
  patterns.some((pattern) => path.matchesGlob(file, pattern) || path.matchesGlob(undot(file), undot(pattern)))

const moduleCall = /\b(?:require|vi\.(?:mock|doMock|importActual|importMock))\(\s*(["'`])([^"'`$\\]+)\1/g

const moduleCallReferences = (root: string, file: string): Reference[] => {
  const source = readFileSync(path.join(root, file), "utf8")
  const specifiers = [...source.matchAll(moduleCall)].map((match) => match[2] ?? "")
  if (specifiers.length === 0) return []
  const text = specifiers.map((specifier) => `import ${JSON.stringify(specifier)}\n`).join("")
  return [...fileWorkspace(root, file, text).references]
}

const everyReference = (workspace: Workspace, starts: readonly string[], tests: readonly string[]): Reference[] => {
  const references = [...workspace.references]
  const read = new Set(workspace.files)
  const queue = [...starts, ...references.flatMap((item) => (item.target.kind === "file" ? [item.target.file] : []))]
  for (const test of tests) {
    if (!code.test(test) || !existsSync(path.join(workspace.root, test))) continue
    for (const reference of moduleCallReferences(workspace.root, test)) {
      references.push(reference)
      if (reference.target.kind === "file") queue.push(reference.target.file)
    }
  }
  while (queue.length > 0) {
    const file = queue.pop() ?? ""
    if (read.has(file) || !code.test(file) || !existsSync(path.join(workspace.root, file))) continue
    read.add(file)
    for (const reference of fileWorkspace(workspace.root, file).references) {
      references.push(reference)
      if (reference.target.kind === "file" && !read.has(reference.target.file)) queue.push(reference.target.file)
    }
  }
  return references
}

const swaps: Record<string, readonly string[]> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
}

const wouldResolveTo = (target: string, deleted: string): boolean => {
  if (deleted === target) return true
  const extension = path.posix.extname(deleted)
  const stem = deleted.slice(0, deleted.length - extension.length)
  if (stem === target || stem === `${target}/index`) return true
  const written = path.posix.extname(target)
  return target.slice(0, target.length - written.length) === stem && (swaps[written] ?? []).includes(extension)
}

const isRelative = (specifier: string): boolean => specifier.startsWith(".") || specifier.startsWith("/")

const mayName = (specifier: string, deleted: string): boolean => {
  const name = path.posix.basename(deleted).replace(/\.[^.]*$/, "")
  const last = path.posix.basename(specifier).replace(/\.[^.]*$/, "")
  return last === name || (name === "index" && last === path.posix.basename(path.posix.dirname(deleted)))
}

const broken = (reference: Reference): boolean =>
  reference.target.kind === "unresolved" || (reference.target.kind === "package" && reference.target.declared === "missing")

export const selectTests = (
  workspace: Workspace,
  settings: TestSettings,
  given: readonly string[],
  options: { readonly strict: boolean; readonly types: boolean; readonly renames?: ReadonlyMap<string, string> },
): Selection => {
  const found = (patterns: readonly string[]): string[] => {
    const wanted = patterns.filter((pattern) => !pattern.startsWith("!"))
    const unwanted = patterns.filter((pattern) => pattern.startsWith("!")).map((pattern) => pattern.slice(1))
    if (wanted.length === 0) return []
    return trackedFiles(workspace.root).filter((file) => matches(file, wanted) && !matches(file, unwanted))
  }
  const exists = (file: string): boolean => existsSync(path.join(workspace.root, file))
  const moved: Moved[] = []
  const changed = [...new Set(given)].sort().map((file) => {
    const to = options.renames?.get(file)
    if (to === undefined || exists(file) || !exists(to)) return file
    moved.push({ from: file, to })
    return to
  })
  const all = found(settings.testFiles)
  const inputs = found(settings.testInputs.map((input) => input.files))
  const isTest = new Set(all)
  const importers = new Map<string, Set<string>>()
  const nodes = new Set([...all, ...inputs])
  const imported = new Set<string>()
  const read = (input: string, reader: string): void => {
    importers.set(input, (importers.get(input) ?? new Set()).add(reader))
  }
  const references = everyReference(workspace, [...all, ...inputs], all)
  for (const reference of references) {
    if (reference.target.kind !== "file") continue
    nodes.add(reference.file)
    nodes.add(reference.target.file)
    imported.add(reference.target.file)
    if (reference.typeOnly && !options.types) continue
    read(reference.target.file, reference.file)
  }
  for (const input of settings.testInputs) {
    const readers = [...nodes].filter((node) => matches(node, input.readers))
    for (const file of [...nodes, ...changed].filter((item) => matches(item, [input.files]))) {
      imported.add(file)
      for (const reader of readers) read(file, reader)
    }
  }
  const unresolved = references.filter(broken)

  const seeds = new Set<string>()
  const cannotTell: Unknown[] = []
  const deleted: string[] = []
  const stillImported: string[] = []
  const unknown = (file: string, extra: Partial<Unknown> = {}): void => {
    cannotTell.push({ file, owner: unitOf(workspace, file) ?? ".", ...extra })
  }
  for (const file of new Set(changed)) {
    if (isTest.has(file) || imported.has(file)) {
      seeds.add(file)
      continue
    }
    if (exists(file)) {
      unknown(file)
      continue
    }
    const readers = unresolved.filter(
      (reference) =>
        isRelative(reference.specifier) &&
        (!reference.typeOnly || options.types) &&
        wouldResolveTo(path.posix.normalize(path.posix.join(path.posix.dirname(reference.file), withoutQuery(reference.specifier))), file),
    )
    const alias = unresolved.find((reference) => !isRelative(reference.specifier) && mayName(withoutQuery(reference.specifier), file))
    if (alias !== undefined) unknown(file, { maybeImportedBy: alias.file })
    else if (readers.length > 0) stillImported.push(file)
    else if (code.test(file) || matches(file, settings.testFiles)) deleted.push(file)
    else unknown(file)
    for (const reader of readers) seeds.add(reader.file)
  }

  const reached = new Set<string>()
  for (const seed of [...seeds].sort()) {
    const from = new Map<string, string>([[seed, ""]])
    const queue = [seed]
    let top: string | undefined
    let tests = 0
    while (queue.length > 0) {
      const file = queue.shift() ?? ""
      reached.add(file)
      if (isTest.has(file)) tests += 1
      else if (!imported.has(file) && top === undefined && changed.includes(seed)) top = file
      for (const importer of importers.get(file) ?? []) {
        if (from.has(importer)) continue
        from.set(importer, file)
        queue.push(importer)
      }
    }
    if (tests > 0 || top === undefined) continue
    const chain = [top]
    for (let at = from.get(top) ?? ""; at !== ""; at = from.get(at) ?? "") chain.unshift(at)
    unknown(seed, { through: chain.slice(1) })
  }
  const tests = new Set(all.filter((file) => reached.has(file)))
  if (options.strict) {
    for (const { owner } of cannotTell)
      for (const file of all) if (owner === "." || file.startsWith(`${owner}/`)) tests.add(file)
  }
  return {
    tests: [...tests].sort(),
    total: all.length,
    changed: new Set(changed).size,
    cannotTell: cannotTell.sort((left, right) => (left.file < right.file ? -1 : left.file > right.file ? 1 : 0)),
    deleted,
    stillImported,
    moved,
    strict: options.strict,
    types: options.types,
  }
}

const quoted = (file: string): string => (/^[\w./@+-]+$/.test(file) ? file : `'${file.replaceAll("'", `'\\''`)}'`)

export const commandLines = (tests: readonly string[], run: string, batch: number | undefined): string[] => {
  const size = batch ?? Math.max(tests.length, 1)
  const lines: string[] = []
  for (let at = 0; at < tests.length; at += size) lines.push([run, ...tests.slice(at, at + size).map(quoted)].join(" "))
  return lines
}

const plural = (count: number, word: string): string => `${String(count)} ${word}${count === 1 ? "" : "s"}`

const reasonOf = (item: Unknown): string => {
  if (item.through !== undefined)
    return `  through ${item.through.join(" -> ")}, which no test reaches and no file imports`
  if (item.maybeImportedBy !== undefined) return `  deleted, and ${item.maybeImportedBy} has an import that no longer resolves`
  return ""
}

export const selectionText = (selection: Selection, commands: readonly string[] | undefined): string[] => {
  const lines = [
    `${String(selection.tests.length)} of ${plural(selection.total, "test")} reach ${plural(selection.changed, "changed file")}`,
    ...(commands ?? selection.tests),
  ]
  for (const { from, to } of selection.moved)
    lines.push(`${from} moved to ${to}, so the list follows ${to}; run ts-packwerk tests ${to} to see its tests alone`)
  for (const file of selection.stillImported)
    lines.push(`${file} is deleted and still imported; the tests that import it are in the list; run ts-packwerk check to see the broken imports`)
  if (selection.deleted.length > 0)
    lines.push(
      `${selection.deleted.join(", ")} ${selection.deleted.length === 1 ? "is" : "are"} deleted and nothing imports ${selection.deleted.length === 1 ? "it" : "them"}, so no test reaches ${selection.deleted.length === 1 ? "it" : "them"}; run ts-packwerk check to confirm`,
    )
  if (selection.cannotTell.length === 0) return lines
  lines.push(
    selection.strict
      ? `cannot tell ${plural(selection.cannotTell.length, "file")}, so every test of its pack is in the list:`
      : `cannot tell ${plural(selection.cannotTell.length, "file")}; no test is known to reach it:`,
  )
  for (const item of selection.cannotTell) lines.push(`  ${item.file}  ${item.owner}${reasonOf(item)}`)
  if (!selection.strict)
    lines.push(
      `rerun with --strict to take every test of its pack, or map it to its tests under test_inputs in ${configFile}`,
    )
  return lines
}

export const renamesFrom = (root: string, base: string): Map<string, string> => {
  for (const ref of [base, "HEAD"]) {
    try {
      const fork = git(root, ["merge-base", "HEAD", ref]).trim()
      return new Map(renamesSince(root, fork))
    } catch (error) {
      if (!(error instanceof GitError)) throw error
    }
  }
  return new Map()
}

export const givenFiles = (root: string, files: readonly string[]): string[] =>
  files.map((file) => {
    if (!path.isAbsolute(file)) return posix(path.normalize(file))
    const folder = path.dirname(file)
    const real = existsSync(folder) ? path.join(realpathSync(folder), path.basename(file)) : file
    return posix(path.relative(root, real))
  })

type Io = { readonly out: (line: string) => void; readonly err: (line: string) => void }

type Options = {
  readonly run: string | undefined
  readonly batch: string | undefined
  readonly json: boolean
  readonly flags: ReadonlySet<string>
  readonly base: string
}

export const testsCommand = (workspace: Workspace, changed: readonly string[], options: Options, io: Io): number => {
  const outside = changed.filter((file) => file.startsWith("../"))
  if (outside.length > 0) {
    io.err(`${outside.join(", ")} is outside ${workspace.root}; pass paths inside it, or set --root`)
    return 2
  }
  const batch = options.batch === undefined ? undefined : Number(options.batch)
  if (batch !== undefined && !(Number.isInteger(batch) && batch > 0)) {
    io.err(`--batch takes a whole number above 0, not ${options.batch ?? ""}; as in ts-packwerk tests --run "<test command>" --batch 20`)
    return 2
  }
  if (batch !== undefined && options.run === undefined) {
    io.err('--batch splits --run lines; add --run "<test command>"')
    return 2
  }
  const selection = selectTests(workspace, workspace.config, changed, {
    strict: options.flags.has("--strict"),
    types: options.flags.has("--types"),
    renames: changed.some((file) => !existsSync(path.join(workspace.root, file)))
      ? renamesFrom(workspace.root, options.base)
      : new Map(),
  })
  const commands = options.run === undefined ? undefined : commandLines(selection.tests, options.run, batch)
  io.out(
    options.json
      ? JSON.stringify({ ...selection, ...(commands === undefined ? {} : { commands }) }, null, 2)
      : selectionText(selection, commands).join("\n"),
  )
  return selection.cannotTell.length > 0 && !selection.strict ? 1 : 0
}
