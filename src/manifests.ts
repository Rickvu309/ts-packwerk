import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import YAML from "yaml"
import { compileTemplate, type Template } from "./template.ts"
import { importExtensions, readDoors, readLists, type Door, type ImportExtension, type List } from "./generated-manifest.ts"

export const configFile = "packwerk.yml"
export const manifestFile = "pack.yml"

export type Config = {
  readonly include: readonly string[]
  readonly exclude: readonly string[]
  readonly layers: readonly string[]
  readonly tableExempt: readonly string[]
  readonly tests: boolean
  readonly testExempt: readonly string[]
  readonly homes: boolean
  readonly maxFiles: number | undefined
  readonly budgetHeadroom: number | undefined
  readonly importExtension: ImportExtension
  readonly testFiles: readonly string[]
  readonly testInputs: readonly TestInput[]
}

export type TestInput = { readonly files: string; readonly readers: readonly string[] }

export type Pack = {
  readonly name: string
  readonly layer: string | undefined
  readonly enforceDependencies: boolean
  readonly enforcePrivacy: boolean
  readonly enforceLayers: boolean
  readonly dependencies: readonly string[]
  readonly interfaceDependencies: ReadonlyMap<string, readonly string[]>
  readonly declaredInterfaces: ReadonlyMap<string, readonly string[]>
  readonly publicPaths: readonly string[]
  readonly publicDeclared: boolean
  readonly interfaces: ReadonlyMap<string, readonly string[]>
  readonly enforcePublicTypes: boolean
  readonly ownsTables: readonly string[]
  readonly maxPublicNames: number | undefined
  readonly maxLines: number | undefined
  readonly units: readonly string[]
  readonly layout: readonly Template[] | undefined
  readonly maxFiles: number | ReadonlyMap<string, number> | undefined
  readonly doors: readonly Door[]
  readonly lists: readonly List[]
  readonly visibleTo: readonly string[] | undefined
  readonly enforceFolderPrivacy: boolean
  readonly metadata: Readonly<Record<string, unknown>>
}

export const budgetKeys = { maxPublicNames: "max_public_names", maxLines: "max_lines" } as const

export type Budget = keyof typeof budgetKeys

export const budgetOf = (value: unknown, where: string, problems: string[]): number | undefined => {
  if (value === undefined) return undefined
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value
  problems.push(`${where} must be a whole number; then run ts-packwerk check`)
  return undefined
}

const headroomOf = (value: unknown, problems: string[]): number | undefined => {
  if (value === undefined) return undefined
  if (typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 1) return value
  problems.push(`${configFile} budget_headroom must be a fraction above 0 and at most 1, such as 0.1 for 10%; then run ts-packwerk check`)
  return undefined
}

const defaultConfig: Config = {
  include: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
  exclude: ["**/node_modules/**", "**/dist/**"],
  layers: [],
  tableExempt: [],
  tests: false,
  testExempt: [],
  homes: false,
  maxFiles: undefined,
  budgetHeadroom: undefined,
  importExtension: "js",
  testFiles: ["**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
  testInputs: [],
}

export const isTestPath = (file: string): boolean =>
  /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file) || file.split("/").includes("testing")

export const defaultPublic = ["index.ts", "index.tsx", "src/index.ts", "src/index.tsx"]

export const posix = (file: string): string => file.split(path.sep).join("/")

const strings = (value: unknown, where: string, problems: string[]): string[] | undefined => {
  if (value === undefined) return undefined
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value
  problems.push(`${where} must be a list of strings; then run ts-packwerk check`)
  return undefined
}

const flag = (value: unknown, where: string, problems: string[], fallback: boolean): boolean => {
  if (value === undefined) return fallback
  if (typeof value === "boolean") return value
  problems.push(`${where} must be true or false; then run ts-packwerk check`)
  return fallback
}

export const yamlProblem = (name: string, error: unknown): string =>
  `${name} is not valid YAML: ${(error instanceof Error ? error.message : String(error)).split("\n")[0] ?? ""}; fix it; then run ts-packwerk check`

const readYaml = (file: string, name: string, problems: string[]): Record<string, unknown> => {
  let parsed: unknown
  try {
    parsed = YAML.parse(readFileSync(file, "utf8")) ?? {}
  } catch (error) {
    problems.push(yamlProblem(name, error))
    return {}
  }
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  problems.push(`${name} must hold a mapping of settings; then run ts-packwerk check`)
  return {}
}

const configKeys = [
  "include",
  "exclude",
  "layers",
  "table_exempt",
  "tests",
  "test_exempt",
  "cited",
  "homes",
  "max_files",
  "budget_headroom",
  "import_extension",
  "test_files",
  "test_inputs",
  "metadata",
]

const packKeys = [
  "layer",
  "dependencies",
  "public",
  "enforce_dependencies",
  "enforce_privacy",
  "enforce_layers",
  "owns_tables",
  "enforce_public_types",
  budgetKeys.maxPublicNames,
  budgetKeys.maxLines,
  "units",
  "layout",
  "max_files",
  "door",
  "lists",
  "visible_to",
  "enforce_folder_privacy",
  "metadata",
]

const distance = (left: string, right: string): number => {
  let row = Array.from({ length: right.length + 1 }, (_, index) => index)
  for (let at = 1; at <= left.length; at += 1) {
    const next = [at]
    for (let other = 1; other <= right.length; other += 1)
      next[other] = Math.min(
        (row[other] ?? 0) + 1,
        (next[other - 1] ?? 0) + 1,
        (row[other - 1] ?? 0) + (left[at - 1] === right[other - 1] ? 0 : 1),
      )
    row = next
  }
  return row[right.length] ?? 0
}

const isNear = (key: string, known: string): boolean => {
  const words = new Set(known.split("_"))
  return distance(key, known) <= Math.max(2, Math.floor(known.length / 3)) || key.split("_").some((word) => words.has(word))
}

const unknownKeys = (raw: Record<string, unknown>, known: readonly string[], where: string, problems: string[], free: boolean) => {
  for (const key of Object.keys(raw)) {
    if (known.includes(key)) continue
    const nearest = [...known].sort((left, right) => distance(key, left) - distance(key, right))[0] ?? ""
    if (isNear(key, nearest)) problems.push(`${where} ${key} is not a setting; rename it to ${nearest} if that is what it means; then run ts-packwerk check`)
    else if (!free)
      problems.push(`${where} ${key} is not a setting; if another tool reads it, put it under metadata, as in metadata: { ${key}: ... }; then run ts-packwerk check`)
  }
}

const importExtensionOf = (value: unknown, problems: string[]): ImportExtension => {
  if (value === undefined) return defaultConfig.importExtension
  const found = importExtensions.find((item) => item === value)
  if (found === undefined) problems.push(`${configFile} import_extension must be one of ${importExtensions.join(", ")}; then run ts-packwerk check`)
  return found ?? defaultConfig.importExtension
}

const globList = (value: unknown): string[] | undefined =>
  typeof value === "string"
    ? [value]
    : Array.isArray(value) && value.every((item) => typeof item === "string")
      ? value
      : undefined

const testFilesOf = (value: unknown, problems: string[]): readonly string[] => {
  if (value === undefined) return defaultConfig.testFiles
  const found = globList(value)
  if (found === undefined) problems.push(`${configFile} test_files must be a glob or a list of globs`)
  return found ?? defaultConfig.testFiles
}

const testInputsOf = (value: unknown, problems: string[]): TestInput[] => {
  if (value === undefined) return []
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    problems.push(`${configFile} test_inputs must map a glob of files to a glob or list of globs of the files that read them`)
    return []
  }
  return Object.entries(value).flatMap(([files, readers]) => {
    const found = globList(readers)
    if (found === undefined) problems.push(`${configFile} test_inputs.${files} must be a glob or a list of globs`)
    return found === undefined ? [] : [{ files, readers: found }]
  })
}

export const readConfig =(root: string, problems: string[]): Config => {
  const file = path.join(root, configFile)
  if (!existsSync(file)) return defaultConfig
  const raw = readYaml(file, configFile, problems)
  unknownKeys(raw, configKeys, configFile, problems, false)
  return {
    include: strings(raw.include, `${configFile} include`, problems) ?? defaultConfig.include,
    exclude: [...defaultConfig.exclude, ...(strings(raw.exclude, `${configFile} exclude`, problems) ?? [])],
    layers: strings(raw.layers, `${configFile} layers`, problems) ?? defaultConfig.layers,
    tableExempt: strings(raw.table_exempt, `${configFile} table_exempt`, problems) ?? defaultConfig.tableExempt,
    tests: flag(raw.tests, `${configFile} tests`, problems, false),
    testExempt: strings(raw.test_exempt, `${configFile} test_exempt`, problems) ?? defaultConfig.testExempt,
    homes: flag(raw.homes, `${configFile} homes`, problems, false),
    maxFiles: budgetOf(raw.max_files, `${configFile} max_files`, problems),
    budgetHeadroom: headroomOf(raw.budget_headroom, problems),
    importExtension: importExtensionOf(raw.import_extension, problems),
    testFiles: testFilesOf(raw.test_files, problems),
    testInputs: testInputsOf(raw.test_inputs, problems),
  }
}

export const skipDirectory = (name: string): boolean => name === "node_modules" || name === "dist" || name === ".git"

export const packName = (root: string, manifest: string): string =>
  posix(path.relative(root, path.dirname(manifest))) || "."

export const readPack = (root: string, manifest: string, config: Config, problems: string[]): Pack => {
  const name = packName(root, manifest)
  const where = `${name}/${manifestFile}`
  const raw = readYaml(manifest, where, problems)
  unknownKeys(raw, packKeys, where, problems, false)
  const layer = raw.layer
  if (layer !== undefined && (typeof layer !== "string" || !config.layers.includes(layer))) {
    problems.push(`${where} layer ${String(layer)} is not one of ${configFile} layers; use one of them or add it there; then run ts-packwerk check`)
  }
  const directory = path.dirname(manifest)
  const rooted = (entry: string): string => (name === "." ? posix(entry) : `${name}/${posix(entry)}`)
  const interfaces = new Map<string, string[]>()
  const rawPublic = raw.public
  if (rawPublic === undefined) {
    interfaces.set("default", defaultPublic.filter((entry) => existsSync(path.join(directory, entry))).map(rooted))
  } else if (typeof rawPublic === "object" && rawPublic !== null && !Array.isArray(rawPublic)) {
    for (const [face, entries] of Object.entries(rawPublic)) {
      interfaces.set(face, (strings(entries, `${where} public.${face}`, problems) ?? []).map(rooted))
    }
  } else {
    interfaces.set("default", (strings(rawPublic, `${where} public`, problems) ?? []).map(rooted))
  }
  const doors = readDoors(raw.door, where, rooted, problems)
  if (rawPublic !== undefined) {
    for (const entry of [...interfaces.values()].flat()) {
      if (!existsSync(path.join(root, entry)) && !doors.some((door) => door.file === entry)) problems.push(`${where} public path ${entry} does not exist; fix the path or remove it; then run ts-packwerk check`)
    }
  }
  const publicPaths = [...new Set([...interfaces.values()].flat())]
  const listedDependencies = strings(raw.dependencies, `${where} dependencies`, problems) ?? []
  const declaredInterfaces = new Map<string, string[]>()
  for (const entry of listedDependencies) {
    const [pack, face] = entry.split("#")
    if (pack === undefined || face === undefined) continue
    declaredInterfaces.set(pack, [...(declaredInterfaces.get(pack) ?? []), face])
  }
  const bare = new Set(listedDependencies.filter((entry) => !entry.includes("#")))
  const interfaceDependencies = new Map([...declaredInterfaces].filter(([pack]) => !bare.has(pack)))
  const metadata = raw.metadata
  return {
    name,
    layer: typeof layer === "string" ? layer : undefined,
    enforceDependencies: flag(raw.enforce_dependencies, `${where} enforce_dependencies`, problems, true),
    enforcePrivacy: flag(raw.enforce_privacy, `${where} enforce_privacy`, problems, true),
    enforceLayers: flag(raw.enforce_layers, `${where} enforce_layers`, problems, true),
    dependencies: [...new Set(listedDependencies.map((entry) => entry.split("#")[0] ?? entry))],
    interfaceDependencies,
    declaredInterfaces,
    publicPaths,
    publicDeclared: rawPublic !== undefined,
    interfaces,
    enforcePublicTypes: flag(raw.enforce_public_types, `${where} enforce_public_types`, problems, false),
    ownsTables: strings(raw.owns_tables, `${where} owns_tables`, problems) ?? [],
    maxPublicNames: budgetOf(raw.max_public_names, `${where} max_public_names`, problems),
    maxLines: budgetOf(raw.max_lines, `${where} max_lines`, problems),
    units: strings(raw.units, `${where} units`, problems) ?? [],
    layout: layoutOf(raw.layout, where, problems),
    maxFiles: maxFilesOf(raw.max_files, where, problems),
    doors,
    lists: readLists(raw.lists, where, rooted, problems),
    visibleTo: strings(raw.visible_to, `${where} visible_to`, problems),
    enforceFolderPrivacy: flag(raw.enforce_folder_privacy, `${where} enforce_folder_privacy`, problems, false),
    metadata: typeof metadata === "object" && metadata !== null ? (metadata as Record<string, unknown>) : {},
  }
}

const layoutOf = (value: unknown, where: string, problems: string[]): Template[] | undefined =>
  strings(value, `${where} layout`, problems)?.map((entry) => {
    const found: string[] = []
    const template = compileTemplate(entry, found)
    for (const problem of found) problems.push(`${where} layout ${entry}: ${problem}; fix the entry; then run ts-packwerk check`)
    return template
  })

const maxFilesOf = (value: unknown, where: string, problems: string[]): number | Map<string, number> | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return budgetOf(value, `${where} max_files`, problems)
  const folders = new Map<string, number>()
  for (const [folder, limit] of Object.entries(value)) {
    const checked = budgetOf(limit, `${where} max_files ${folder}`, problems)
    if (checked !== undefined) folders.set(posix(folder).replace(/^\.\/|\/$/g, "") || ".", checked)
  }
  return folders
}

export const unitFolder = (pack: Pack, file: string): string | undefined => {
  const inside = pack.name === "." ? file : file.slice(pack.name.length + 1)
  const parts = inside.split("/")
  for (let depth = 1; depth < parts.length; depth += 1) {
    const folder = parts.slice(0, depth).join("/")
    if (pack.units.some((glob) => path.matchesGlob(folder, glob)))
      return pack.name === "." ? folder : `${pack.name}/${folder}`
  }
  return undefined
}

export const unitProblems = (pack: Pack, files: readonly string[]): string[] => {
  const problems = new Map<string, string>()
  const full = (folder: string): string => (pack.name === "." ? folder : `${pack.name}/${folder}`)
  for (const file of files) {
    const parts = (pack.name === "." ? file : file.slice(pack.name.length + 1)).split("/")
    let outer: { folder: string; glob: string } | undefined
    for (let depth = 1; depth < parts.length; depth += 1) {
      const folder = parts.slice(0, depth).join("/")
      const glob = pack.units.find((item) => path.matchesGlob(folder, item))
      if (glob === undefined) continue
      if (outer === undefined) {
        outer = { folder, glob }
        continue
      }
      const pair = outer.glob === glob ? `unit glob ${glob} picks folders that nest` : `units ${outer.glob} and ${glob} overlap`
      if (!problems.has(pair))
        problems.set(
          pair,
          `${pack.name === "." ? "" : `${pack.name}/`}${manifestFile} ${pair}: unit ${full(outer.folder)} holds unit ${full(folder)}; make the globs pick folders that do not nest; then run ts-packwerk check`,
        )
      break
    }
  }
  return [...problems.values()]
}
