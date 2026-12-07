import { packOf, type Pack, type Workspace } from "./workspace.ts"

export type Import = { readonly file: string; readonly typeOnly: boolean }

export type Node = { readonly file: string; readonly imports: readonly Import[]; readonly importedBy: number }

export type Cycle = { readonly files: readonly string[]; readonly valueLoops: readonly (readonly string[])[] }

export type PackGraph = {
  readonly pack: string
  readonly files: readonly Node[]
  readonly edges: number
  readonly valueEdges: number
  readonly typeEdges: number
  readonly cycles: readonly Cycle[]
}

const isTestFile = (file: string): boolean => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)

const loops = (adjacent: ReadonlyMap<string, readonly string[]>): string[][] => {
  let next = 0
  const index = new Map<string, number>()
  const low = new Map<string, number>()
  const stack: string[] = []
  const onStack = new Set<string>()
  const found: string[][] = []
  const strong = (file: string): void => {
    index.set(file, next)
    low.set(file, next)
    next += 1
    stack.push(file)
    onStack.add(file)
    for (const to of adjacent.get(file) ?? []) {
      if (!index.has(to)) {
        strong(to)
        low.set(file, Math.min(low.get(file) ?? 0, low.get(to) ?? 0))
      } else if (onStack.has(to)) low.set(file, Math.min(low.get(file) ?? 0, index.get(to) ?? 0))
    }
    if (low.get(file) !== index.get(file)) return
    const component: string[] = []
    for (let member = stack.pop(); member !== undefined; member = stack.pop()) {
      onStack.delete(member)
      component.push(member)
      if (member === file) break
    }
    if (component.length > 1 || adjacent.get(file)?.includes(file)) found.push(component.sort())
  }
  for (const file of adjacent.keys()) if (!index.has(file)) strong(file)
  return found
}

export const packGraph = (workspace: Workspace, pack: Pack): PackGraph => {
  const own = workspace.files.filter((file) => packOf(workspace.packs, file) === pack && !isTestFile(file))
  const inside = new Set(own)
  const imports = new Map(own.map((file) => [file, new Map<string, boolean>()]))
  for (const reference of workspace.references) {
    const from = imports.get(reference.file)
    if (from === undefined || reference.target.kind !== "file" || !inside.has(reference.target.file)) continue
    from.set(reference.target.file, (from.get(reference.target.file) ?? true) && reference.typeOnly)
  }
  const importedBy = new Map<string, number>()
  for (const targets of imports.values()) {
    for (const to of targets.keys()) importedBy.set(to, (importedBy.get(to) ?? 0) + 1)
  }
  const files = own.map((file) => ({
    file,
    imports: [...(imports.get(file) ?? [])].map(([to, typeOnly]) => ({ file: to, typeOnly })),
    importedBy: importedBy.get(file) ?? 0,
  }))
  const all = files.flatMap((node) => node.imports)
  const adjacent = (keep: (item: Import) => boolean) =>
    new Map(files.map((node) => [node.file, node.imports.filter(keep).map((item) => item.file)]))
  const valueLoops = loops(adjacent((item) => !item.typeOnly))
  const cycles = loops(adjacent(() => true))
    .map((members) => ({
      files: members,
      valueLoops: valueLoops.filter((loop) => members.includes(loop[0] ?? "")),
    }))
    .sort(
      (left, right) =>
        right.files.length - left.files.length || (left.files[0] ?? "").localeCompare(right.files[0] ?? ""),
    )
  const valueEdges = all.filter((item) => !item.typeOnly).length
  return { pack: pack.name, files, edges: all.length, valueEdges, typeEdges: all.length - valueEdges, cycles }
}

export const graphText = (graph: PackGraph, shown = 10): string[] => {
  const short = (file: string): string => file.slice(graph.pack === "." ? 0 : graph.pack.length + 1)
  const list = (files: readonly string[]): string => files.map(short).join(", ")
  const top = [...graph.files]
    .filter((node) => node.importedBy > 0)
    .sort((left, right) => right.importedBy - left.importedBy || left.file.localeCompare(right.file))
    .slice(0, shown)
  const throughValue = graph.cycles.filter((cycle) => cycle.valueLoops.length > 0).length
  return [
    `# ${graph.pack} graph`,
    "",
    `${String(graph.files.length)} files, ${String(graph.edges)} imports: ${String(graph.valueEdges)} value, ${String(graph.typeEdges)} type only`,
    `most imported: ${top.map((node) => `${short(node.file)} ${String(node.importedBy)}`).join(", ") || "none"}`,
    `cycles: ${String(graph.cycles.length)}, ${String(throughValue)} through value imports`,
    ...graph.cycles.map((cycle) => {
      const files = `${String(cycle.files.length)} files: ${list(cycle.files)}`
      if (cycle.valueLoops.length === 0) return `  type imports only, ${files}`
      const loopsText = cycle.valueLoops.map(list).join("; ")
      return loopsText === list(cycle.files)
        ? `  value imports, ${files}`
        : `  value imports through ${loopsText}, in ${files}`
    }),
  ]
}
