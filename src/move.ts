import { execFileSync } from "node:child_process"
import { existsSync, globSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync, type BigIntStats } from "node:fs"
import path from "node:path"
import YAML from "yaml"
import { configFile, manifestFile, posix, readConfig, readPack, skipDirectory } from "./manifests.ts"
import { lineStarts, position } from "./positions.ts"
import { forgetStrings, stringsCached, warmStrings } from "./strings.ts"
import { openSetup, todoFile } from "./workspace.ts"

export type MoveMap = {
  readonly files: Readonly<Record<string, string>>
  readonly folders: Readonly<Record<string, string>>
  readonly keep?: readonly string[]
}

type Pair = { readonly from: string; readonly to: string; readonly folder: boolean; readonly sibling?: boolean }

type Step = Pair & { readonly git: boolean }

export type LeftBehind = { readonly file: string; readonly line: number; readonly note: string }

type Change = { readonly file: string; readonly line: number; readonly before: string; readonly after: string }

type Alias = { readonly prefix: string; readonly directory: string }

export type MovePlan = {
  readonly root: string
  readonly moves: readonly Step[]
  readonly references: readonly Change[]
  readonly cited: readonly Change[]
  readonly texts: ReadonlyMap<string, string>
  readonly leftBehind: readonly LeftBehind[]
  readonly problems: readonly string[]
}

type Node = { readonly type?: unknown; readonly [key: string]: unknown }

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null


const extension = /\.(?:d\.ts|[cm]?[jt]sx?|json)$/
const stem = (file: string): string => file.replace(extension, "")
const dirname = (file: string): string => path.posix.dirname(file)
const basename = (file: string): string => path.posix.basename(file)
const joined = (directory: string, spec: string): string =>
  path.posix.normalize(path.posix.join(directory, spec)).replace(/\/$/, "")
const isRelative = (spec: string): boolean =>
  spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../")

const relativeSpec = (from: string, target: string): string => {
  const relative = path.posix.relative(dirname(from), target)
  if (relative === "") return "."
  return relative === ".." || relative.startsWith("../") ? relative : `./${relative}`
}

const writtenAs = (written: string, target: string): ((next: string) => string) | undefined => {
  if (written === target) return (next) => next
  const bare = stem(target)
  if (written === bare) return stem
  if (stem(written) === bare && extension.test(written)) {
    const tail = written.slice(bare.length)
    return (next) => stem(next) + tail
  }
  if (basename(bare) === "index" && written === dirname(target))
    return (next) => (basename(stem(next)) === "index" ? dirname(next) : stem(next))
  return undefined
}

const aliasOf = (spec: string, target: string): Alias | undefined => {
  for (let at = spec.indexOf("/") + 1; at > 0; at = spec.indexOf("/", at) + 1) {
    const rest = spec.slice(at)
    if (rest === "") return undefined
    const forms = [target, stem(target), stem(target) + (extension.exec(rest)?.[0] ?? ""), dirname(target)]
    for (const form of forms) {
      if (form.endsWith(`/${rest}`) && writtenAs(form, target) !== undefined)
        return { prefix: spec.slice(0, at), directory: form.slice(0, form.length - rest.length) }
    }
  }
  return undefined
}

const testSibling = /^\.(?:test|spec)\.[cm]?[jt]sx?$/

const startingWith = (sorted: readonly string[], prefix: string): string[] => {
  let low = 0
  let high = sorted.length
  while (low < high) {
    const middle = (low + high) >> 1
    if ((sorted[middle] ?? "") < prefix) low = middle + 1
    else high = middle
  }
  const found: string[] = []
  for (let at = low; at < sorted.length && (sorted[at] ?? "").startsWith(prefix); at += 1) found.push(sorted[at] ?? "")
  return found
}

const pairsOf = (map: MoveMap, listed: readonly string[], problems: string[]): Pair[] => {
  const pairs: Pair[] = []
  const keep = new Set(map.keep ?? [])
  const add = (from: string, to: string, folder: boolean, sibling = false) => {
    for (const entry of [from, to]) {
      if (entry === "" || path.posix.isAbsolute(entry) || entry.split("/").includes(".."))
        problems.push(`${entry || "an empty path"} must be a path inside the repository`)
    }
    if (from === to) problems.push(`${from} moves to itself`)
    if (folder && to.startsWith(`${from}/`)) problems.push(`${from} cannot move into its own folder ${to}`)
    if (!pairs.some((pair) => pair.from === from)) pairs.push({ from, to, folder, sibling })
  }
  for (const [from, to] of Object.entries(map.folders)) add(from.replace(/\/$/, ""), to.replace(/\/$/, ""), true)
  for (const [from, to] of Object.entries(map.files)) {
    add(from, to, false)
    for (const [here, there] of [
      [from, to],
      [to, from],
    ] as const) {
      const prefix = stem(here)
      for (const file of startingWith(listed, prefix)) {
        const rest = file.slice(prefix.length)
        if (!testSibling.test(rest)) continue
        const sibling = stem(there) + rest
        if (keep.has(here === from ? file : sibling)) continue
        if (here === from) add(file, sibling, false, true)
        else add(sibling, file, false, true)
      }
    }
  }
  return pairs
}

const within = (entry: string, folder: string): boolean => entry === folder || entry.startsWith(`${folder}/`)

const ancestors = (file: string): string[] => {
  const found: string[] = []
  for (let at = file.indexOf("/"); at > 0; at = file.indexOf("/", at + 1)) found.push(file.slice(0, at))
  return found
}

const inOrder = (moves: readonly Pair[], problems: string[]): Pair[] => {
  const waits = new Map(moves.map((pair) => [pair, new Set<Pair>()]))
  for (const folder of moves.filter((pair) => pair.folder))
    for (const pair of moves) {
      if (pair === folder) continue
      if (within(pair.from, folder.from)) waits.get(folder)?.add(pair)
      if (within(pair.to, folder.to)) waits.get(pair)?.add(folder)
    }
  const ordered: Pair[] = []
  while (waits.size > 0) {
    const ready = [...waits].filter(([, before]) => before.size === 0).map(([pair]) => pair)
    if (ready.length === 0) {
      for (const [pair, before] of waits) {
        const folder = [...before].find((other) => other.folder && waits.get(other)?.has(pair))
        if (folder === undefined || pair.sibling === true) continue
        const moved = folder.to + pair.from.slice(folder.from.length)
        problems.push(
          `${pair.from} leaves ${folder.from} for a path inside ${folder.to}, where that folder moves; one run cannot do both, so run two: first this map without the ${pair.from} entry, then ts-packwerk move ${moved} ${pair.to}`,
        )
        return ordered
      }
      problems.push(`${[...waits.keys()].map((pair) => pair.from).join(", ")} each need another moved first; move them in two runs`)
      return ordered
    }
    for (const pair of ready) {
      ordered.push(pair)
      waits.delete(pair)
    }
    for (const before of waits.values()) for (const pair of ready) before.delete(pair)
  }
  return ordered
}

const pathPattern = (paths: readonly string[], before: string): RegExp =>
  paths.length === 0
    ? /(?!)/g
    : new RegExp(
        `${before}(${[...paths]
          .sort((left, right) => right.length - left.length)
          .map((entry) => entry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join("|")})(?![\\w-]|\\.\\w)`,
        "g",
      )

const repoPath = "(?<![\\w-])(?<![^.]/)"

const anyOf = (texts: readonly string[]): RegExp =>
  texts.length === 0 ? /(?!)/ : new RegExp(texts.map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"))

const pathChar = /[\w./-]/

const pathBefore = (content: string, end: number): string => {
  let start = end
  while (start > 0 && pathChar.test(content.charAt(start - 1))) start -= 1
  return content.slice(start, end)
}

const readTexts = new Map<string, { readonly stamp: string; readonly text: string }>()

const stampOf = (stats: BigIntStats): string =>
  `${String(stats.ino)}:${String(stats.size)}:${String(stats.mtimeNs)}:${String(stats.ctimeNs)}`

const readText = (file: string, stats: BigIntStats | undefined): string => {
  const stamp = stats === undefined ? undefined : stampOf(stats)
  const known = readTexts.get(file)
  if (stamp !== undefined && known?.stamp === stamp) return known.text
  const text = readFileSync(file, "utf8")
  if (stamp !== undefined) readTexts.set(file, { stamp, text })
  return text
}


export const forgetTexts = (): void => {
  readTexts.clear()
  forgetStrings()
}

export const planMove = async (given: string, map: MoveMap): Promise<MovePlan> => {
  const setup = openSetup(given)
  const root = setup.root
  const problems: string[] = []
  const tracked = new Set<string>()
  let listed: string[]
  try {
    listed = execFileSync("git", ["-C", root, "ls-files", "-z", "-t", "--cached", "--others", "--exclude-standard"], {
      encoding: "utf8",
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split("\0")
      .filter((entry) => entry !== "")
      .map((entry) => {
        const file = entry.slice(2)
        if (!entry.startsWith("?")) tracked.add(file)
        return file
      })
  } catch {
    listed = globSync("**/*", { cwd: root, exclude: (entry) => skipDirectory(path.basename(entry)) }).map(posix)
  }
  const stats = new Map<string, BigIntStats>()
  listed = [...new Set(listed)]
    .filter((file) => {
      const found = statSync(path.join(root, file), { bigint: true, throwIfNoEntry: false })
      if (found?.isFile() !== true) return false
      stats.set(file, found)
      return true
    })
    .sort()
  const pairs = pairsOf(map, listed, problems)
  const kindOf = (entry: string): "file" | "folder" | undefined => {
    try {
      return statSync(path.join(root, entry)).isDirectory() ? "folder" : "file"
    } catch {
      return undefined
    }
  }
  const pending: Pair[] = []
  const traded = new Set<string>()
  for (const pair of pairs) {
    const [from, to] = [kindOf(pair.from), kindOf(pair.to)]
    const want = pair.folder ? "folder" : "file"
    if (from === "file" && to === "folder")
      problems.push(`${pair.to} is a folder; name the file's new path, such as ${pair.to}/${basename(pair.from)}`)
    else if (from !== undefined && from !== want) problems.push(`${pair.from} is a ${from}; list it under ${from}s`)
    else if (to !== undefined && to !== want) problems.push(`${pair.to} is a ${to}; a ${want} cannot move onto it`)
    else if (from !== undefined && to !== undefined) {
      const leaving = pairs.find((other) => other !== pair && other.from === pair.to)
      if (leaving === undefined) problems.push(`${pair.from} and ${pair.to} both exist`)
      else if (pair.sibling === true || traded.has(pair.to)) continue
      else if (leaving.to === pair.from) {
        traded.add(pair.from)
        const spare = pair.folder ? `${pair.to}-swap` : `${stem(pair.to)}-swap${pair.to.slice(stem(pair.to).length)}`
        problems.push(
          `${pair.from} and ${pair.to} trade places, which one run cannot do; run three: first ts-packwerk move ${pair.to} ${spare}, then this map without the ${pair.to} entry, then ts-packwerk move ${spare} ${pair.from}`,
        )
      } else
        problems.push(
          `${pair.from} moves to ${pair.to}, which moves on to ${leaving.to}; one run cannot do both, so run two: first this map without the ${pair.from} entry, then ts-packwerk move ${pair.from} ${pair.to}`,
        )
    }
    else if (from !== undefined) pending.push(pair)
    else if (to === undefined) problems.push(`neither ${pair.from} nor ${pair.to} exists`)
  }
  for (const pair of pending) {
    const blocker = ancestors(pair.to).find((entry) => kindOf(entry) === "file")
    if (blocker !== undefined) problems.push(`${pair.to} needs a folder where the file ${blocker} is`)
  }
  for (const pair of pairs)
    for (const folder of pairs)
      if (folder.folder && folder !== pair && within(pair.to, folder.from) && pair.to !== folder.from)
        problems.push(`${pair.to} lies inside ${folder.from}, which moves to ${folder.to}; name its path under ${folder.to}`)
  const empty = { root, moves: [], references: [], cited: [], texts: new Map(), leftBehind: [] }
  if (problems.length > 0) return { ...empty, problems }

  const ordered = [...pairs]
  ordered.sort((left, right) => Number(left.folder) - Number(right.folder) || right.from.length - left.from.length)
  const exact = { from: new Map<string, string>(), to: new Map<string, string>() }
  for (const pair of ordered.filter((item) => !item.folder)) {
    if (!exact.from.has(pair.from)) exact.from.set(pair.from, pair.to)
    if (!exact.to.has(pair.to)) exact.to.set(pair.to, pair.from)
  }
  const folders = ordered.filter((pair) => pair.folder)
  const across = (entry: string, side: "from" | "to") => {
    const other = side === "from" ? "to" : "from"
    const known = exact[side].get(entry)
    if (known !== undefined) return known
    for (const pair of folders) {
      if (entry === pair[side]) return pair[other]
      if (entry.startsWith(`${pair[side]}/`)) return pair[other] + entry.slice(pair[side].length)
    }
    return entry
  }
  const finalOf = (entry: string) => across(entry, "from")
  const originOf = (entry: string) => across(entry, "to")

  const landing = new Map<string, string>()
  for (const file of listed) {
    const final = finalOf(file)
    const other = landing.get(final)
    if (other === undefined) landing.set(final, file)
    else problems.push(`${other} and ${file} both move to ${final}`)
  }
  const moves = inOrder(pending, problems).map((pair) => ({
    ...pair,
    git: pair.folder ? listed.some((file) => within(file, pair.from) && tracked.has(file)) : tracked.has(pair.from),
  }))
  if (problems.length > 0) return { ...empty, problems }

  const tokens = new Set(
    pairs.flatMap((pair) =>
      [pair.from, pair.to].map((entry) =>
        !pair.folder && basename(stem(entry)) === "index" ? basename(dirname(entry)) : basename(stem(entry)),
      ),
    ),
  )
  const texts = new Map<string, string>()
  const textOf = (file: string) => {
    const known = texts.get(file)
    if (known !== undefined) return known
    const text = readText(path.join(root, file), stats.get(file))
    texts.set(file, text)
    return text
  }
  const tokenPattern = anyOf([...tokens])
  const code = listed.filter(
    (file) =>
      /\.[cm]?[jt]sx?$/.test(file) &&
      (finalOf(file) !== file || originOf(file) !== file || tokenPattern.test(textOf(file))),
  )
  await warmStrings(
    code.flatMap((file) => {
      try {
        return [{ file, source: textOf(file) }]
      } catch {
        return []
      }
    }),
  )
  const parsed = code.flatMap((file) => {
    try {
      const source = textOf(file)
      return [{ file, source, found: stringsCached(file, source) }]
    } catch {
      return []
    }
  })

  const leftBehind: LeftBehind[] = []
  const targetOf = (from: string, spec: string): string | undefined => {
    const target = setup.targetOfSync(from, spec)
    return target.kind === "file" && target.declared === undefined ? target.file : undefined
  }
  const aliases = new Map<string, Alias[]>()
  for (const { file, found } of parsed) {
    const owner = setup.ownerOf(file) ?? "."
    for (const item of found) {
      if (item.kind !== "module" || isRelative(item.value)) continue
      const target = targetOf(file, item.value)
      const alias = target === undefined ? undefined : aliasOf(item.value, target)
      const known = aliases.get(owner) ?? []
      if (alias !== undefined && !known.some((entry) => entry.prefix === alias.prefix))
        aliases.set(owner, [...known, alias])
    }
  }

  const rewriteModule = (file: string, spec: string, line: number): string | undefined => {
    const final = finalOf(file)
    let alias: Alias | undefined
    if (!isRelative(spec)) {
      alias = (aliases.get(setup.ownerOf(file) ?? ".") ?? [])
        .filter((entry) => spec.startsWith(entry.prefix))
        .sort((left, right) => right.prefix.length - left.prefix.length)[0]
      if (alias === undefined) return undefined
    }
    const bases = alias === undefined ? [...new Set([file, final, originOf(file)])] : [file]
    for (const base of bases) {
      const written =
        alias === undefined ? joined(dirname(base), spec) : alias.directory + spec.slice(alias.prefix.length)
      const target = targetOf(base, spec)
      let next: string | undefined
      if (target !== undefined) {
        if (base === file && final === file && finalOf(target) === target) return undefined
        next = writtenAs(written, target)?.(finalOf(target))
        if (next === undefined) {
          if (finalOf(target) !== target)
            leftBehind.push({ file, line, note: `${spec} reaches the moved ${target} in a way move does not rewrite` })
          return undefined
        }
      } else if (finalOf(written) !== written) {
        next = finalOf(written)
      } else {
        const old = pairs.find((pair) => !pair.folder && writtenAs(written, pair.from) !== undefined)
        if (old === undefined) continue
        next = writtenAs(written, old.from)?.(old.to)
      }
      if (next === undefined) continue
      const rendered =
        alias !== undefined && next.startsWith(alias.directory)
          ? alias.prefix + next.slice(alias.directory.length)
          : relativeSpec(final, next) + (spec.endsWith("/") ? "/" : "")
      return rendered === spec ? undefined : rendered
    }
    return undefined
  }

  const rewritePath = (file: string, spec: string): string | undefined => {
    const negated = spec.startsWith("!")
    const body = negated ? spec.slice(1) : spec
    if (!isRelative(body)) return undefined
    const written = joined(dirname(file), body)
    const next = finalOf(written)
    if (next === written && finalOf(file) === file) return undefined
    const rendered = (negated ? "!" : "") + relativeSpec(finalOf(file), next) + (body.endsWith("/") ? "/" : "")
    return rendered === spec ? undefined : rendered
  }

  const references: Change[] = []
  for (const { file, source, found } of parsed) {
    const edits: { start: number; end: number; text: string }[] = []
    const starts = lineStarts(source)
    for (const item of found) {
      const line = position(starts, item.start).line
      const next = item.kind === "module" ? rewriteModule(file, item.value, line) : rewritePath(file, item.value)
      if (next === undefined) continue
      edits.push({ start: item.start, end: item.end, text: next })
      references.push({ file, line, before: item.value, after: next })
    }
    texts.set(file, edited(source, edits))
  }

  const rewriteRelative = (file: string, value: string): string | undefined => {
    const glob = value.search(/[*?{[]/)
    const head = glob < 0 ? value : value.slice(0, value.lastIndexOf("/", glob) + 1)
    const body = head.replace(/\/$/, "")
    if (body === "" || body === "." || path.posix.isAbsolute(body) || /^[\w-]+:/.test(body)) return undefined
    const written = joined(dirname(file), body)
    if (written === ".." || written.startsWith("../")) return undefined
    const steps = body.split("/")
    const anchor = steps.slice(0, steps.findIndex((step) => step !== "." && step !== "..") + 1).join("/")
    if (kindOf(joined(dirname(file), anchor)) === undefined) return undefined
    const [final, next] = [finalOf(file), finalOf(written)]
    if (next === written && final === file) return undefined
    const relative = path.posix.relative(dirname(final), next) || "."
    const dotted = body.startsWith("./") && !relative.startsWith("../") ? `./${relative}` : relative
    const rendered = dotted + head.slice(body.length) + value.slice(head.length)
    return rendered === value ? undefined : rendered
  }
  const holdsRelative = /(?:^|\/)(?:pack\.yml|package\.json|[jt]sconfig(?:\.[\w-]+)?\.json)$/
  for (const file of listed.filter((entry) => holdsRelative.test(entry))) {
    const source = textOf(file)
    const starts = lineStarts(source)
    const edits: { start: number; end: number; text: string }[] = []
    const values = file.endsWith(".json")
      ? /"((?:[^"\\]|\\.)*)"/g
      : /"((?:[^"\\]|\\.)*)"|'([^']*)'|(?<=^|[\s[,])([^\s"'[\],#]+)/gm
    for (const match of source.matchAll(values)) {
      const value = match[1] ?? match[2] ?? match[3] ?? ""
      if (/^\s*:/.test(source.slice(match.index + match[0].length))) continue
      const next = rewriteRelative(file, value)
      if (next === undefined) continue
      const start = match.index + match[0].indexOf(value)
      edits.push({ start, end: start + value.length, text: next })
      references.push({ file, line: position(starts, start).line, before: value, after: next })
    }
    texts.set(file, edited(source, edits))
  }
  const packConfig = readConfig(root, [])
  for (const file of listed.filter((entry) => basename(entry) === manifestFile)) {
    let declared: unknown
    try {
      declared = YAML.parse(textOf(file))
    } catch {
      continue
    }
    if (isNode(declared) && declared.public !== undefined) continue
    const [home, moved] = [dirname(file), dirname(finalOf(file))]
    for (const entry of readPack(root, path.join(root, file), packConfig, []).publicPaths) {
      const [before, after] = [path.posix.relative(home, entry), path.posix.relative(moved, finalOf(entry))]
      if (before === after) continue
      leftBehind.push({
        file: finalOf(file),
        line: 1,
        note: `its default public file ${before} moves to ${after}; add public: [${after}]`,
      })
    }
  }

  const raw: unknown = existsSync(path.join(root, configFile))
    ? YAML.parse(readFileSync(path.join(root, configFile), "utf8"))
    : undefined
  const citedGlobs = [
    configFile,
    `**/${manifestFile}`,
    `**/${todoFile}`,
    ...(isNode(raw) && Array.isArray(raw.cited) ? raw.cited.filter((item) => typeof item === "string") : []),
  ]
  const olds = new Map(pairs.map((pair) => [pair.from, pair.to]))
  const oldPaths = pathPattern([...olds.keys()], repoPath)
  const cited: Change[] = []
  for (const file of listed.filter((entry) => citedGlobs.some((glob) => path.matchesGlob(entry, glob)))) {
    const source = textOf(file)
    if (source.includes("\0")) continue
    const starts = lineStarts(source)
    const text = source.replace(oldPaths, (match: string, _old: string, offset: number) => {
      const after = olds.get(match) ?? match
      cited.push({ file, line: position(starts, offset).line, before: match, after })
      return after
    })
    texts.set(file, text)
  }

  const homes = new Map<string, string[]>()
  const home = (text: string, folder: string) => homes.set(text, [...(homes.get(text) ?? []), folder])
  for (const pair of pairs.filter((item) => !item.folder)) {
    home(basename(pair.from), `${dirname(pair.from)}/`)
    const [inside, moved] = [pair.from, pair.to].map((entry) => stem(entry).split("/src/"))
    const built = inside?.slice(1).join("/src/")
    if (built === undefined || built === "" || built === moved?.slice(1).join("/src/")) continue
    for (const suffix of [".js", ".d.ts"]) home(`dist/${built}${suffix}`, `${inside?.[0] ?? ""}/`)
  }
  const named = (pattern: RegExp, content: string): string | undefined => {
    pattern.lastIndex = 0
    for (let match = pattern.exec(content); match !== null; match = pattern.exec(content)) {
      const name = match[1] ?? match[0]
      const folders = homes.get(name)
      const before = pathBefore(content, match.index).replace(/^(?:\.\/)+/, "")
      if (folders === undefined || folders.some((folder) => folder.endsWith(before))) {
        pattern.lastIndex = 0
        return name
      }
    }
    return undefined
  }
  const names = [...homes.keys()]
  const checks: [string, RegExp][] = [
    ["old path", oldPaths],
    [
      "file name",
      pathPattern(
        names.filter((name) => !name.startsWith("dist/")),
        "(?<![\\w.-])",
      ),
    ],
    [
      "built path",
      pathPattern(
        names.filter((name) => name.startsWith("dist/")),
        "(?<![\\w-])",
      ),
    ],
  ]
  for (const file of listed) {
    const text = textOf(file)
    if (text.includes("\0") || checks.every(([, pattern]) => named(pattern, text) === undefined)) continue
    text.split("\n").forEach((content, index) => {
      for (const [what, pattern] of checks) {
        const found = named(pattern, content)
        if (found === undefined) continue
        leftBehind.push({
          file: finalOf(file),
          line: index + 1,
          note: `${what} ${found}  ${content.trim().slice(0, 160)}`,
        })
        return
      }
    })
  }

  const changed = new Set([...references, ...cited].map((item) => item.file))
  const writes = new Map([...texts].filter(([file]) => changed.has(file)))
  return { root, moves, references, cited, texts: writes, leftBehind, problems }
}

const edited = (source: string, edits: readonly { start: number; end: number; text: string }[]): string => {
  let text = source
  for (const edit of [...edits].sort((left, right) => right.start - left.start))
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end)
  return text
}

const reason = (error: unknown): string => {
  const stderr = isNode(error) && error.stderr !== undefined ? String(error.stderr) : ""
  const text = stderr.trim() !== "" ? stderr : error instanceof Error ? error.message : String(error)
  return (
    text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .at(-1) ?? "unknown error"
  )
}

const batchable = (pair: Step): boolean => pair.git && !pair.folder && basename(pair.from) === basename(pair.to)

const gitMove = (root: string, pairs: readonly Step[]): void => {
  const [first, ...rest] = pairs
  if (first === undefined) return
  const target = rest.length === 0 ? first.to : dirname(first.to)
  try {
    execFileSync("git", ["-C", root, "mv", ...pairs.map((pair) => pair.from), target], { stdio: ["ignore", "ignore", "pipe"] })
    return
  } catch (error) {
    if (rest.length === 0) throw new Error(`stopped at ${first.from} -> ${first.to}: ${reason(error)}`, { cause: error })
  }
  for (const pair of pairs) gitMove(root, [pair])
}

export const applyMove = (plan: MovePlan): void => {
  for (const [file, text] of plan.texts) {
    readTexts.delete(path.join(plan.root, file))
    try {
      writeFileSync(path.join(plan.root, file), text)
    } catch (error) {
      throw new Error(`stopped writing ${file}: ${reason(error)}`, { cause: error })
    }
  }
  let batch: Step[] = []
  for (const pair of plan.moves) {
    readTexts.delete(path.join(plan.root, pair.from))
    readTexts.delete(path.join(plan.root, pair.to))
    const last = batch.at(-1)
    if (last !== undefined && !(batchable(pair) && dirname(pair.to) === dirname(last.to))) {
      gitMove(plan.root, batch)
      batch = []
    }
    try {
      mkdirSync(path.dirname(path.join(plan.root, pair.to)), { recursive: true })
      if (batchable(pair)) batch.push(pair)
      else if (pair.git) execFileSync("git", ["-C", plan.root, "mv", pair.from, pair.to], { stdio: ["ignore", "ignore", "pipe"] })
      else renameSync(path.join(plan.root, pair.from), path.join(plan.root, pair.to))
    } catch (error) {
      throw new Error(`stopped at ${pair.from} -> ${pair.to}: ${reason(error)}`, { cause: error })
    }
  }
  gitMove(plan.root, batch)
}

export const leftBehindText = (items: readonly LeftBehind[]): string[] => {
  if (items.length === 0) return []
  const byFile = new Map<string, LeftBehind[]>()
  for (const item of items) byFile.set(item.file, [...(byFile.get(item.file) ?? []), item])
  return [
    "left behind, which move does not rewrite; check each by hand:",
    ...[...byFile].map(([file, [first, ...rest]]) =>
      rest.length === 0
        ? `  ${file}:${String(first?.line)}  ${first?.note ?? ""}`
        : `  ${file}  ${String(rest.length + 1)} lines, the first at line ${String(first?.line)}: ${first?.note ?? ""}`,
    ),
    `a file that lists repository paths as data, such as a test timing file, belongs in cited in ${configFile}, and the next move rewrites it; fix the rest by hand, then run ts-packwerk check`,
  ]
}

const count = (amount: number, word: string): string => `${String(amount)} ${word}${amount === 1 ? "" : "s"}`

export const readMoveMap = (text: string): MoveMap => {
  const raw: unknown = JSON.parse(text)
  const entries = (value: unknown): Record<string, string> =>
    isNode(value)
      ? Object.fromEntries(
          Object.entries(value).flatMap(([from, to]) => (typeof to === "string" ? [[from, to] as const] : [])),
        )
      : {}
  return isNode(raw) ? { files: entries(raw.files), folders: entries(raw.folders) } : { files: {}, folders: {} }
}

export const move = async (
  root: string,
  map: MoveMap,
  dryRun: boolean,
  io: { readonly out: (line: string) => void; readonly err: (line: string) => void },
): Promise<number> => {
  let plan: MovePlan
  try {
    plan = await planMove(root, map)
  } catch (error) {
    io.err(`move  ${reason(error)}`)
    return 2
  }
  if (plan.problems.length > 0) {
    for (const problem of plan.problems) io.err(`move  ${problem}`)
    return 2
  }
  if (dryRun) {
    for (const pair of plan.moves) io.out(`move  ${pair.from} -> ${pair.to}`)
    for (const item of plan.references) io.out(`${item.file}:${String(item.line)}  "${item.before}" -> "${item.after}"`)
    for (const item of plan.cited) io.out(`${item.file}:${String(item.line)}  cited ${item.before} -> ${item.after}`)
  } else {
    try {
      applyMove(plan)
    } catch (error) {
      io.err(`move  ${error instanceof Error ? error.message : String(error)}; run the same command again to finish`)
      return 2
    }
  }
  for (const line of leftBehindText(plan.leftBehind)) io.out(line)
  const files = plan.moves.filter((pair) => !pair.folder).length
  const folders = plan.moves.length - files
  const rewrites = `${count(plan.references.length, "reference")} and ${count(plan.cited.length, "cited path")} in ${count(plan.texts.size, "file")}`
  if (plan.moves.length === 0 && plan.texts.size === 0)
    io.out("nothing to move; every reference already names the new paths")
  else if (plan.moves.length === 0) io.out(`nothing to move; ${dryRun ? "would repair" : "repaired"} ${rewrites}`)
  else
    io.out(
      `${dryRun ? "would move" : "moved"} ${count(files, "file")} and ${count(folders, "folder")}; ${dryRun ? "would rewrite" : "rewrote"} ${rewrites}`,
    )
  return 0
}
