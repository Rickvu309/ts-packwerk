import { readFileSync } from "node:fs"
import path from "node:path"
import { trackedFiles } from "./tracked.ts"
import { exportWalker, type Exported, type ExportWalker, type Unread } from "./exports.ts"
import { everyName, everyValue, namesRead } from "./names.ts"
import { exportTarget } from "./package-exports.ts"
import { newResolver, resolvedOf } from "./resolver.ts"
import { unitOf } from "./report.ts"
import { isTestPath, packOf, type Pack, type Workspace } from "./workspace.ts"

export type Use = "product" | "tests" | "namespace" | "none"

export type DoorName = {
  readonly name: string
  readonly from: string
  readonly type: boolean
  readonly product: Readonly<Record<string, number>>
  readonly tests: Readonly<Record<string, number>>
  readonly namespace: readonly string[]
  readonly use: Use
}

export type Face = {
  readonly name: string
  readonly files: readonly string[]
  readonly names: readonly DoorName[]
  readonly unread: readonly Unread[]
}

const exportedBy = (walker: ExportWalker, files: readonly string[]): { names: Exported[]; unread: Unread[] } => {
  const names = new Map<string, Exported>()
  const unread: Unread[] = []
  for (const file of files) {
    const found = walker.exportsOf(file)
    for (const item of found.names) if (!names.has(item.name)) names.set(item.name, item)
    unread.push(...found.unread)
  }
  return { names: [...names.values()], unread }
}

export const publicNames = (walker: ExportWalker, pack: Pack): { names: Set<string>; unread: Unread[] } => {
  const found = exportedBy(
    walker,
    [...pack.interfaces].filter(([face]) => face !== "testing").flatMap(([, files]) => files),
  )
  return { names: new Set(found.names.map((item) => item.name)), unread: found.unread }
}

export const unreadText = (item: Unread): string =>
  `export * from ${item.specifier} in ${item.file}, which ts-packwerk cannot read`

const tally = (uses: Map<string, Set<string>>): Record<string, number> =>
  Object.fromEntries(
    [...uses].map(([unit, files]) => [unit, files.size] as const).sort(([a, x], [b, y]) => y - x || a.localeCompare(b)),
  )

const codeFile = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/

const escaped = (name: string): string => name.replace(/[$]/g, "\\$")

const stem = (file: string): string => {
  const bare = file.replace(/\.d\.[cm]?ts$/, "").replace(/\.[cm]?[jt]sx?$/, "")
  return path.posix.basename(bare) === "index" ? path.posix.dirname(bare) : bare
}

const packageOf = (root: string, file: string): { directory: string; manifest: Record<string, unknown> } | undefined => {
  for (let at = path.posix.dirname(file); ; at = path.posix.dirname(at)) {
    try {
      return { directory: at, manifest: JSON.parse(readFileSync(path.join(root, at, "package.json"), "utf8")) as Record<string, unknown> }
    } catch {
      if (at === ".") return undefined
    }
  }
}

const loadedFrom = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*(["'`])([^"'`\n]+)\1/g

const withoutTop = (file: string): string => file.split("/").slice(1).join("/")

const loadsDoor = (root: string, doorFiles: readonly string[]) => {
  const stems = new Set(doorFiles.map(stem))
  const owners = doorFiles.map((file) => ({ file, found: packageOf(root, file) }))
  const byPackage = (specifier: string): boolean =>
    owners.some(({ file, found }) => {
      const name = found?.manifest.name
      if (found === undefined || typeof name !== "string" || (specifier !== name && !specifier.startsWith(`${name}/`))) return false
      const target = exportTarget(found.manifest, `.${specifier.slice(name.length)}`)
      if (target === undefined) return false
      const inside = path.posix.relative(found.directory, file)
      const exported = path.posix.normalize(target)
      const exportedStems = [stem(exported), stem(withoutTop(exported))]
      return exportedStems.includes(stem(inside)) || exportedStems.includes(stem(withoutTop(inside)))
    })
  const doors = new Set(doorFiles)
  const resolver = newResolver()
  const resolves = (file: string, specifier: string): boolean => {
    const found = resolvedOf(resolver, path.join(root, file), specifier).path
    return found !== undefined && doors.has(path.relative(root, found).split(path.sep).join("/"))
  }
  return (file: string, text: string): boolean => {
    for (const match of text.matchAll(loadedFrom)) {
      const specifier = match[2] ?? ""
      if (resolves(file, specifier)) return true
      if (specifier.startsWith(".")) {
        if (stems.has(stem(path.posix.join(path.posix.dirname(file), specifier)))) return true
      } else if (byPackage(specifier)) return true
    }
    return false
  }
}

export const namedOutside = (
  workspace: Workspace,
  doorFiles: readonly string[],
  names: readonly string[],
): Map<string, string[]> => {
  const found = new Map<string, string[]>()
  if (names.length === 0) return found
  const parsed = new Set(workspace.files)
  const word = new RegExp(`(?<![\\w$])(?:${names.map(escaped).join("|")})(?![\\w$])`, "g")
  const loads = loadsDoor(workspace.root, doorFiles)
  for (const file of trackedFiles(workspace.root)) {
    if (parsed.has(file) || !codeFile.test(file)) continue
    let text: string
    try {
      text = readFileSync(path.join(workspace.root, file), "utf8")
    } catch {
      continue
    }
    const read = loads(file, text) ? names : new Set(text.match(word) ?? [])
    for (const match of read) found.set(match, [...(found.get(match) ?? []), file])
  }
  return found
}

type Uses = Map<string, Record<"product" | "tests", Map<string, Set<string>>>>

type Wholes = Map<string, { files: Set<string>; product: boolean }>

type Seen = { readonly name: string; readonly files: readonly string[]; readonly found: { names: Exported[]; unread: Unread[] }; readonly uses: Uses; readonly wholes: Wholes }

const seenThrough = (workspace: Workspace, pack: Pack, walker: ExportWalker, name: string, files: readonly string[]): Seen => {
  const found = exportedBy(walker, files)
  const exported = new Map(found.names.map((item) => [item.name, item]))
  const uses: Uses = new Map()
  const wholes: Wholes = new Map()
  for (const reference of workspace.references) {
    if (reference.target.kind !== "file" || !files.includes(reference.target.file)) continue
    if (packOf(workspace.packs, reference.file) === pack) continue
    const unit = unitOf(workspace, reference.file) ?? "."
    const test = isTestPath(reference.file)
    const whole = reference.names.filter((key) => key === everyName || key === everyValue)
    for (const key of namesRead(whole, found.names)) {
      if (!exported.has(key)) continue
      const held = wholes.get(key) ?? { files: new Set<string>(), product: false }
      wholes.set(key, { files: held.files.add(reference.file), product: held.product || !test })
    }
    const named = reference.names.filter((key) => key !== everyName && key !== everyValue)
    for (const key of named) {
      if (!exported.has(key)) continue
      const use = uses.get(key) ?? { product: new Map(), tests: new Map() }
      uses.set(key, use)
      const bucket = test ? use.tests : use.product
      bucket.set(unit, (bucket.get(unit) ?? new Set()).add(reference.file))
    }
  }
  const unseen = [...exported.keys()].filter((key) => !uses.has(key) && !wholes.has(key))
  for (const [key, readers] of namedOutside(workspace, files, unseen))
    wholes.set(key, { files: new Set(readers), product: true })
  return { name, files, found, uses, wholes }
}

const passOn = (walker: ExportWalker, faces: readonly Seen[]): void => {
  for (const face of faces) {
    const exported = new Set(face.found.names.map((item) => item.name))
    for (const sibling of faces) {
      if (sibling === face) continue
      for (const item of sibling.found.names) {
        const use = sibling.uses.get(item.name)
        const whole = sibling.wholes.get(item.name)
        if (use === undefined && whole === undefined) continue
        const hop = sibling.files
          .flatMap((file) => walker.chain(file, item.name).slice(1))
          .find((step) => face.files.includes(step.file) && exported.has(step.name))
        if (hop === undefined) continue
        if (use !== undefined) {
          const into = face.uses.get(hop.name) ?? { product: new Map(), tests: new Map() }
          face.uses.set(hop.name, into)
          for (const bucket of ["product", "tests"] as const)
            for (const [unit, readers] of use[bucket]) into[bucket].set(unit, new Set([...(into[bucket].get(unit) ?? []), ...readers]))
        }
        if (whole !== undefined) {
          const held = face.wholes.get(hop.name) ?? { files: new Set<string>(), product: false }
          face.wholes.set(hop.name, { files: new Set([...held.files, ...whole.files]), product: held.product || whole.product })
        }
      }
    }
  }
}

export const door = (workspace: Workspace, pack: Pack, walker = exportWalker(workspace)): Face[] => {
  const faces = [...pack.interfaces].map(([name, files]) => seenThrough(workspace, pack, walker, name, files))
  passOn(walker, faces)
  return faces.map(({ name, files, found, uses, wholes }) => {
    const names = found.names.map((item): DoorName => {
      const use = uses.get(item.name)
      const whole = wholes.get(item.name)
      const product = tally(use?.product ?? new Map())
      const tests = tally(use?.tests ?? new Map())
      const state: Use =
        Object.keys(product).length > 0
          ? "product"
          : whole?.product === true
            ? "namespace"
            : Object.keys(tests).length > 0
              ? "tests"
              : whole === undefined
                ? "none"
                : "namespace"
      return { ...item, product, tests, namespace: [...(whole?.files ?? [])].sort(), use: state }
    })
    return { name, files, names, unread: found.unread }
  })
}

const counted = (names: readonly DoorName[], use: Use): string[] =>
  names.filter((item) => item.use === use).map((item) => item.name)

const listed = (names: readonly string[]): string => (names.length === 0 ? "" : `: ${names.join(", ")}`)

export const doorText = (pack: Pack, faces: readonly Face[]): string[] => {
  const lines = [`# ${pack.name} door`]
  for (const face of faces) {
    const product = counted(face.names, "product")
    const tests = counted(face.names, "tests")
    const none = counted(face.names, "none")
    const whole = face.names.filter((item) => item.use === "namespace")
    const via = [...new Set(whole.flatMap((item) => item.namespace))].sort()
    const types = face.names.filter((item) => item.type).length
    lines.push(
      "",
      `${face.name}: ${String(face.names.length)} names (${String(types)} types) in ${face.files.join(", ")}`,
      `used by product code: ${String(product.length)}`,
      `used only by tests: ${String(tests.length)}${face.name === "testing" ? "" : listed(tests)}`,
      ...(whole.length === 0 ? [] : [`reached only through a whole namespace or by files include leaves out: ${String(whole.length)} names, via ${via.join(", ")}`]),
      `used by nobody: ${String(none.length)}${listed(none)}`,
      ...face.unread.map((item) => `not counted: ${unreadText(item)}; its names are not in this door`),
    )
    const consumers = new Map<string, number>()
    for (const item of face.names) {
      for (const unit of Object.keys({ ...item.product, ...item.tests }))
        consumers.set(unit, (consumers.get(unit) ?? 0) + 1)
    }
    const top = [...consumers].sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    if (top.length > 0)
      lines.push(`names used per pack: ${top.map(([unit, count]) => `${unit} ${String(count)}`).join(", ")}`)
  }
  return lines
}
