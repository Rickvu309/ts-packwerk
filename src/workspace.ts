import { existsSync, globSync, lstatSync, readFileSync, realpathSync, statSync, type Dirent } from "node:fs"
import path from "node:path"
import { exportTarget } from "./package-exports.ts"
import { typeGapsIn, type TypeGap } from "./public-types.ts"
import type { TableUse } from "./tables.ts"
import { matchesGlob } from "./glob-match.ts"
import { scanFile, scanSource, type Located, type Scan, type ScanJob } from "./scan.ts"
import { scanHere, scanInWorkers } from "./scan-pool.ts"
import { newResolver, resolvedOf, withoutQuery, type Resolved } from "./resolver.ts"
import { maxFilesProblems } from "./max-files.ts"
import { forgetTracked, listing as listingOf } from "./tracked.ts"

import {
  configFile,
  manifestFile,
  posix,
  isTestPath,
  readConfig,
  readPack,
  skipDirectory,
  unitProblems,
  type Config,
  type Pack,
} from "./manifests.ts"

export { isTestPath }

export { configFile, manifestFile, readConfig, type Config, type Pack }
export const todoFile = "pack_todo.yml"

type Declared = "runtime" | "dev" | "missing"

export type Target =
  | { readonly kind: "file"; readonly file: string; readonly declared?: Declared }
  | { readonly kind: "package"; readonly name: string; readonly declared: Declared }
  | { readonly kind: "builtin" }
  | { readonly kind: "unresolved"; readonly reason: string }

export type Reference = {
  readonly file: string
  readonly line: number
  readonly column: number
  readonly specifier: string
  readonly typeOnly: boolean
  readonly reexport: boolean
  readonly names: readonly string[]
  readonly target: Target
}

export type Workspace = {
  readonly root: string
  readonly config: Config
  readonly packs: readonly Pack[]
  readonly files: readonly string[]
  readonly references: readonly Reference[]
  readonly packageRoots: readonly string[]
  readonly tableUses: readonly TableUse[]
  readonly typeGaps: readonly TypeGap[]
  readonly problems: readonly string[]
}

const owners = new WeakMap<readonly Pack[], Map<string, Pack | undefined>>()

export const packOf = (packs: readonly Pack[], file: string): Pack | undefined => {
  const known = owners.get(packs) ?? new Map<string, Pack | undefined>()
  owners.set(packs, known)
  if (known.has(file)) return known.get(file)
  let owner: Pack | undefined
  for (const pack of packs) {
    const inside = pack.name === "." || file === pack.name || file.startsWith(`${pack.name}/`)
    if (inside && (owner === undefined || pack.name.length > owner.name.length || owner.name === ".")) owner = pack
  }
  known.set(file, owner)
  return owner
}

export const packageRootOf = (packageRoots: readonly string[], file: string): string | undefined => {
  let owner: string | undefined
  for (const root of packageRoots) {
    const inside = root === "." || file.startsWith(`${root}/`)
    if (inside && (owner === undefined || owner === "." || root.length > owner.length)) owner = root
  }
  return owner
}

export const covers = (paths: readonly string[], file: string): boolean =>
  paths.some((entry) => file === entry || file.startsWith(`${entry.replace(/\/$/, "")}/`))

export const isPublic = (pack: Pack, file: string): boolean => covers(pack.publicPaths, file)

const jsonc = (text: string): string =>
  text
    .replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_match, quoted: string | undefined) => quoted ?? "")
    .replace(/,(\s*[}\]])/g, "$1")

const packageNameOf = (specifier: string): string => {
  const parts = specifier.split("/")
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? specifier)
}

const isBare = (specifier: string): boolean =>
  !specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("#") && !/^[a-z]+:/.test(specifier)

type Manifest = { directory: string; name: string | undefined; runtime: Set<string>; dev: Set<string> }

const extensionSwaps: Record<string, readonly string[]> = {
  ".js": [".ts", ".tsx", ".js"],
  ".jsx": [".tsx", ".jsx"],
  ".mjs": [".mts", ".mjs"],
  ".cjs": [".cts", ".cjs"],
  ".d.ts": [".ts", ".tsx"],
}

export const openSetup = (given: string, onJob: (job: ScanJob) => void = () => undefined) => {
  const root = realpathSync(given)
  const problems: string[] = []
  const config = readConfig(root, problems)
  const listing = listingOf(root)
  const kept = listing.fromGit ? listing.files.filter((file) => !file.split("/").some(skipDirectory)) : []
  const held = new Set(kept)
  const hasFile = (absolute: string): boolean =>
    listing.fromGit ? held.has(posix(path.relative(root, absolute))) : existsSync(absolute)
  const manifests = listing.files.filter((file) => path.posix.basename(file) === manifestFile)
  const packs = manifests
    .map((manifest) => readPack(root, path.join(root, manifest), config, problems))
    .sort((left, right) => left.name.localeCompare(right.name))
  const names = new Set(packs.map((pack) => pack.name))
  const byName = new Map(packs.map((pack) => [pack.name, pack]))
  for (const pack of packs) {
    for (const [other, faces] of pack.interfaceDependencies) {
      for (const face of faces) {
        if (byName.get(other)?.interfaces.has(face) === false) {
          problems.push(
            `${pack.name}/${manifestFile} depends on ${other}#${face}, which is not one of its public interfaces; name one of the interfaces in ${other}/${manifestFile} public; then run ts-packwerk check`,
          )
        }
      }
    }
  }
  problems.push(...maxFilesProblems(root, packs))
  const tableOwners = new Map<string, string>()
  for (const pack of packs) {
    for (const table of pack.ownsTables) {
      const other = tableOwners.get(table)
      if (other !== undefined) problems.push(`${table} is owned by both ${other} and ${pack.name}; remove it from owns_tables in one of their pack.yml files; then run ts-packwerk check`)
      tableOwners.set(table, pack.name)
    }
  }
  const tables = [...tableOwners.keys()]
  for (const pack of packs) {
    for (const dependency of pack.dependencies) {
      if (!names.has(dependency))
        problems.push(`${pack.name}/${manifestFile} depends on ${dependency}, which is not a pack; fix the name or remove it; then run ts-packwerk check`)
    }
    for (const name of pack.visibleTo ?? []) {
      if (!names.has(name)) problems.push(`${pack.name}/${manifestFile} visible_to names ${name}, which is not a pack; fix the name or remove it; then run ts-packwerk check`)
    }
  }

  const matches = (file: string, patterns: readonly string[]) =>
    patterns.some((pattern) => matchesGlob(file, pattern))
  const unreadable: string[] = []
  const included: [string, Pick<Dirent, "isFile" | "isSymbolicLink">][] = listing.fromGit
    ? kept.flatMap((file) => {
        if (!matches(file, config.include)) return []
        const entry = lstatSync(path.join(root, file), { throwIfNoEntry: false })
        return entry === undefined ? [] : [[file, entry]]
      })
    : globSync([...config.include], { cwd: root, withFileTypes: true, exclude: (entry) => skipDirectory(entry.name) }).map(
        (entry) => [posix(path.relative(root, path.join(entry.parentPath, entry.name))), entry],
      )
  const files = included
    .flatMap(([file, entry]) => {
      if (entry.isFile()) return [file]
      if (!entry.isSymbolicLink()) return []
      const target = statSync(path.join(root, file), { throwIfNoEntry: false })
      if (target === undefined) unreadable.push(file)
      return target?.isFile() === true ? [file] : []
    })
    .filter((file) => {
      if (matches(file, config.testExempt)) return false
      const excluded = matches(file, config.exclude)
      return !excluded || (config.tests && isTestPath(file))
    })
    .sort()
  for (const file of unreadable.filter((item) => !matches(item, config.testExempt) && !matches(item, config.exclude)).sort())
    problems.push(`${file} matches include but cannot be read; fix or remove it, or add it to exclude in ${configFile}; then run ts-packwerk check`)
  const fileSet = new Set(files)
  const job: ScanJob = { root, files, tables, tableExempt: config.tableExempt }
  onJob(job)
  for (const pack of packs) {
    if (pack.units.length === 0) continue
    problems.push(...unitProblems(pack, files.filter((file) => packOf(packs, file) === pack)))
  }

  const manifestsByDirectory = new Map<string, Manifest | undefined>()
  const nearestManifest = (directory: string): Manifest | undefined => {
    if (manifestsByDirectory.has(directory)) return manifestsByDirectory.get(directory)
    const file = path.join(directory, "package.json")
    let found: Manifest | undefined
    if (hasFile(file)) {
      const json = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
      const keys = (field: string) => Object.keys((json[field] as Record<string, string> | undefined) ?? {})
      found = {
        directory: posix(path.relative(root, directory)) || ".",
        name: typeof json.name === "string" ? json.name : undefined,
        runtime: new Set([...keys("dependencies"), ...keys("peerDependencies"), ...keys("optionalDependencies")]),
        dev: new Set(keys("devDependencies")),
      }
    } else if (path.dirname(directory) !== directory && directory !== root) {
      found = nearestManifest(path.dirname(directory))
    }
    manifestsByDirectory.set(directory, found)
    return found
  }

  const outputs = new Map<string, { out: string; source: string } | undefined>()
  const buildOutput = (directory: string): { out: string; source: string } | undefined => {
    if (outputs.has(directory)) return outputs.get(directory)
    const tsconfig = path.join(directory, "tsconfig.json")
    let found: { out: string; source: string } | undefined
    if (hasFile(path.join(directory, "package.json"))) {
      if (hasFile(tsconfig)) {
        const options = (
          JSON.parse(jsonc(readFileSync(tsconfig, "utf8"))) as { compilerOptions?: Record<string, unknown> }
        ).compilerOptions
        const out = options?.outDir
        const source = options?.rootDir
        if (typeof out === "string") {
          found = {
            out: path.join(directory, out),
            source: path.join(directory, typeof source === "string" ? source : "."),
          }
        }
      }
    } else if (path.dirname(directory) !== directory && directory !== root) {
      found = buildOutput(path.dirname(directory))
    }
    outputs.set(directory, found)
    return found
  }

  const toSource = (absolute: string): string => {
    const relative = posix(path.relative(root, absolute))
    if (fileSet.has(relative)) return relative
    const build = buildOutput(path.dirname(absolute))
    if (build === undefined || !absolute.startsWith(`${build.out}${path.sep}`)) return relative
    const inside = path.join(build.source, path.relative(build.out, absolute))
    const extension = inside.endsWith(".d.ts") ? ".d.ts" : path.extname(inside)
    const stem = inside.slice(0, inside.length - extension.length)
    for (const swap of extensionSwaps[extension] ?? [extension]) {
      const candidate = posix(path.relative(root, `${stem}${swap}`))
      if (fileSet.has(candidate) || existsSync(`${stem}${swap}`)) return candidate
    }
    return relative
  }

  const resolver = newResolver()

  const workspacePackages = new Map<string, { directory: string; manifest: Record<string, unknown> }>()
  const packageFiles = listing.fromGit
    ? kept.filter((file) => path.posix.basename(file) === "package.json")
    : globSync("**/package.json", { cwd: root, exclude: (entry) => skipDirectory(path.basename(entry)) })
  for (const file of packageFiles) {
    const manifest = JSON.parse(readFileSync(path.join(root, file), "utf8")) as Record<string, unknown>
    if (typeof manifest.name === "string")
      workspacePackages.set(manifest.name, { directory: path.join(root, path.dirname(file)), manifest })
  }

  const unbuilt = (specifier: string): string | undefined => {
    const name = packageNameOf(specifier)
    const found = workspacePackages.get(name)
    if (found === undefined) return undefined
    const subpath = `.${specifier.slice(name.length)}`
    const target = exportTarget(found.manifest, subpath)
    return target === undefined ? undefined : toSource(path.join(found.directory, target))
  }

  const rootDev = nearestManifest(root)?.dev ?? new Set<string>()
  const declaredIn = (file: string, name: string): Declared => {
    const manifest = nearestManifest(path.dirname(path.join(root, file)))
    if (manifest === undefined || manifest.name === name || manifest.runtime.has(name)) return "runtime"
    if (manifest.dev.has(name)) return "dev"
    return config.tests && isTestPath(file) && rootDev.has(name) ? "dev" : "missing"
  }

  const classify = (file: string, written: string, resolved: Resolved): Target => {
    const specifier = withoutQuery(written)
    if (resolved.builtin !== undefined || specifier.startsWith("node:")) return { kind: "builtin" }
    const bare = isBare(specifier)
    const local = (source: string): Target =>
      bare && workspacePackages.has(packageNameOf(specifier))
        ? { kind: "file", file: source, declared: declaredIn(file, packageNameOf(specifier)) }
        : { kind: "file", file: source }
    if (resolved.path === undefined && bare) {
      const source = unbuilt(specifier)
      if (source !== undefined) return local(source)
    }
    const external = resolved.path === undefined || resolved.path.includes(`${path.sep}node_modules${path.sep}`)
    if (resolved.path !== undefined && !external) return local(toSource(resolved.path))
    if (!bare) return { kind: "unresolved", reason: resolved.error ?? "not found" }
    const name = packageNameOf(specifier)
    return { kind: "package", name, declared: declaredIn(file, name) }
  }

  const targetOfSync = (file: string, specifier: string): Target =>
    classify(file, specifier, resolvedOf(resolver, path.join(root, file), specifier))

  const ownerOf = (file: string): string | undefined => nearestManifest(path.dirname(path.join(root, file)))?.directory


  const allPackageRoots = [...workspacePackages.values()]
    .map((found) => posix(path.relative(root, found.directory)) || ".")
    .sort()

  return { root, problems, config, packs, files, fileSet, classify, resolver, targetOfSync, ownerOf, job, allPackageRoots }
}

const referencesOf = (file: string, requests: readonly Located[], targets: readonly Target[]): Reference[] =>
  requests.map((request, index) => ({
    file,
    line: request.line,
    column: request.column,
    specifier: request.specifier,
    typeOnly: request.typeOnly,
    reexport: request.reexport,
    names: request.names,
    target: targets[index] ?? { kind: "unresolved", reason: "not resolved" },
  }))

export const loadWorkspace = async (given: string): Promise<Workspace> => {
  forgetTracked()
  return openWorkspace(given)
}

export const openWorkspace = async (given: string): Promise<Workspace> => {
  let scanning: Promise<Scan[]> | undefined
  const { root, problems, config, packs, files, fileSet, classify, resolver, ownerOf, job } = openSetup(given, (early) => {
    scanning = scanInWorkers(early)
  })
  const packageRoots = new Set<string>()
  const tableUses: TableUse[] = []
  const perFile = (await (scanning ?? scanHere(job, resolver))).map(({ file, requests, resolved, tableUses: uses }) => {
    const owner = ownerOf(file)
    if (owner !== undefined) packageRoots.add(owner)
    tableUses.push(...uses)
    return referencesOf(
      file,
      requests,
      requests.map((request, index) => classify(file, request.specifier, resolved[index] ?? {})),
    )
  })

  const references = perFile.flat()
  const typeGaps: TypeGap[] = []
  for (const pack of packs.filter((item) => item.enforcePublicTypes)) {
    const reached = new Set(pack.publicPaths.filter((file) => fileSet.has(file)))
    const queue = [...reached]
    while (queue.length > 0) {
      const file = queue.pop() ?? ""
      for (const reference of references) {
        if (reference.file !== file || !reference.reexport || reference.target.kind !== "file") continue
        const next = reference.target.file
        if (!reached.has(next) && fileSet.has(next) && packOf(packs, next) === pack) {
          reached.add(next)
          queue.push(next)
        }
      }
    }
    for (const file of [...reached].sort())
      typeGaps.push(...typeGapsIn(file, readFileSync(path.join(root, file), "utf8")))
  }
  return {
    root,
    config,
    packs,
    files,
    references,
    packageRoots: [...packageRoots].sort(),
    tableUses,
    typeGaps,
    problems,
  }
}

export const referencesIn = (setup: ReturnType<typeof openSetup>, file: string): Reference[] => {
  const { requests } = scanFile(setup.job, file)
  return referencesOf(file, requests, requests.map((request) => setup.targetOfSync(file, request.specifier)))
}

const setups = new Map<string, ReturnType<typeof openSetup>>()

export const fileWorkspace = (root: string, file: string, text?: string): Workspace => {
  const setup = setups.get(root) ?? openSetup(root)
  setups.set(root, setup)
  const { problems, config, packs, targetOfSync, job, allPackageRoots } = setup
  const source = text ?? readFileSync(path.join(root, file), "utf8")
  const { requests, tableUses } = scanSource(job, file, source)
  const targets = requests.map((request) => targetOfSync(file, request.specifier))
  return {
    root,
    config,
    packs,
    files: [file],
    references: referencesOf(file, requests, targets),
    packageRoots: allPackageRoots,
    tableUses,
    typeGaps: [],
    problems,
  }
}
