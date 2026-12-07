import path from "node:path"
import { parentOf } from "./access.ts"
import { door, type Face, type Use } from "./door.ts"
import { health, type Headroom } from "./health.ts"
import { isTestPath } from "./manifests.ts"
import { loopMembers, unusedPublic } from "./report.ts"
import { lineCounts, publicNameCount, referenceLoops } from "./rules.ts"
import { readTodos } from "./todo.ts"
import { trackedFiles } from "./tracked.ts"
import { packOf, type Pack, type Workspace } from "./workspace.ts"

const counted = (items: readonly string[]): Map<string, number> => {
  const counts = new Map<string, number>()
  for (const item of [...items].sort()) counts.set(item, (counts.get(item) ?? 0) + 1)
  return counts
}

const countedText = (counts: ReadonlyMap<string, number>): string[] =>
  [...counts].map(([item, count]) => `${item} (${String(count)})`)

const crossing = (workspace: Workspace, pack: Pack): { uses: Map<string, number>; usedBy: Map<string, number> } => {
  const outgoing: string[] = []
  const incoming: string[] = []
  for (const reference of workspace.references) {
    if (reference.target.kind !== "file") continue
    const from = packOf(workspace.packs, reference.file)
    const to = packOf(workspace.packs, reference.target.file)
    if (from === undefined || to === undefined || from === to) continue
    if (from === pack) outgoing.push(to.name)
    if (to === pack) incoming.push(from.name)
  }
  return { uses: counted(outgoing), usedBy: counted(incoming) }
}

const enforced = (pack: Pack): string[] =>
  [
    pack.enforceDependencies && "dependencies",
    pack.enforcePrivacy && "privacy",
    pack.enforceLayers && pack.layer !== undefined && "layers",
    pack.enforcePublicTypes && "public types",
  ].filter((item) => item !== false)

const folderPrivacy = (workspace: Workspace, pack: Pack): string =>
  pack.enforceFolderPrivacy
    ? `on, only ${parentOf(workspace.packs, pack)?.name ?? "the repository root"} and packs in its folder may use it`
    : "off"

const loopOf = (workspace: Workspace, pack: Pack) => referenceLoops(workspace).find((item) => item.packs.includes(pack.name))

const loopLines = (workspace: Workspace, pack: Pack): string[] => {
  const loop = loopOf(workspace, pack)
  if (loop === undefined) return ["loop: none"]
  const undeclared = loop.undeclared.filter(([from]) => from === pack.name).map(([, to]) => to)
  return [`loop: ${loopMembers(loop)}`, `undeclared in the loop: ${undeclared.join(", ") || "none"}`]
}

const budgetText = (limit: number | undefined): string => (limit === undefined ? "no budget" : `budget ${String(limit)}`)

export const explainLines = (workspace: Workspace, pack: Pack): string[] => {
  const owned = workspace.files.filter((file) => packOf(workspace.packs, file) === pack)
  const { uses, usedBy } = crossing(workspace, pack)
  const todos = readTodos(workspace.root, [pack]).get(pack.name) ?? []
  return [
    `# ${pack.name}`,
    "",
    `layer: ${pack.layer ?? "none"}`,
    `enforces: ${enforced(pack).join(", ") || "nothing"}`,
    `files: ${String(owned.length)}`,
    `public: ${[...pack.interfaces].map(([face, paths]) => (face === "default" ? paths.join(", ") : `${face}: ${paths.join(", ")}`)).join("; ") || "none"}`,
    `unused public: ${unusedPublic(workspace).get(pack.name)?.join(", ") || "none"}`,
    `public names: ${String(publicNameCount(workspace, pack))} (${budgetText(pack.maxPublicNames)})`,
    `non-test lines: ${String(lineCounts(workspace, [pack]).get(pack.name) ?? 0)} (${budgetText(pack.maxLines)})`,
    `units: ${pack.units.join(", ") || "none"}`,
    `owns tables: ${pack.ownsTables.join(", ") || "none"}`,
    `visible to: ${pack.visibleTo?.join(", ") ?? "every pack"}`,
    `folder privacy: ${folderPrivacy(workspace, pack)}`,
    `declared dependencies: ${pack.dependencies.join(", ") || "none"}`,
    `uses: ${countedText(uses).join(", ") || "nothing"}`,
    `used by: ${countedText(usedBy).join(", ") || "nothing"}`,
    ...loopLines(workspace, pack),
    `open todos: ${String(todos.length)}`,
  ]
}

export type DoorUse = { readonly name: string; readonly packs: number; readonly use: Use }

export type Context = {
  readonly pack: string
  readonly layer: string | null
  readonly enforces: readonly string[]
  readonly files: number
  readonly lines: number
  readonly publicNames: number
  readonly depth: number | null
  readonly dependencies: readonly string[]
  readonly visibleTo: readonly string[] | null
  readonly folderPrivacy: boolean
  readonly usedBy: Readonly<Record<string, number>>
  readonly door: readonly { readonly name: string; readonly files: readonly string[]; readonly names: readonly DoorUse[] }[]
  readonly layout: readonly string[] | null
  readonly maxFiles: number | Readonly<Record<string, number>> | null
  readonly budgets: readonly Headroom[]
  readonly todos: Readonly<Record<string, number>>
  readonly loop: readonly string[] | null
  readonly tests: Readonly<Record<string, number>>
  readonly nested: readonly { readonly pack: string; readonly files: number; readonly publicNames: number }[]
  readonly commands: readonly (readonly [command: string, does: string])[]
}

const doorUses = (face: Face): DoorUse[] =>
  face.names
    .map((item) => ({ name: item.name, packs: new Set([...Object.keys(item.product), ...Object.keys(item.tests)]).size, use: item.use }))
    .sort((left, right) => right.packs - left.packs || left.name.localeCompare(right.name))

const testFolders = (workspace: Workspace, pack: Pack): Record<string, number> => {
  const folders = trackedFiles(workspace.root)
    .filter((file) => isTestPath(file) && packOf(workspace.packs, file) === pack)
    .map((file) => {
      const folder = path.posix.dirname(file)
      return pack.name === "." ? folder : folder === pack.name ? "." : folder.slice(pack.name.length + 1)
    })
  return Object.fromEntries([...counted(folders)].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)))
}

const generateCommand = (pack: Pack): readonly [string, string][] => {
  if (pack.doors.length > 0 || pack.lists.length > 0)
    return [[`ts-packwerk generate ${pack.name}`, "rewrite its door and lists from pack.yml"]]
  const door = pack.publicPaths.find((file) => /\.[cm]?[jt]sx?$/.test(file))
  return door === undefined ? [] : [[`ts-packwerk generate --adopt ${door}`, "let generate write its door from pack.yml"]]
}

export const context = (workspace: Workspace, pack: Pack): Context => {
  const inner = workspace.packs.filter((item) => item !== pack && parentOf(workspace.packs, item) === pack)
  const [measured, ...nested] = health(workspace, [pack, ...inner])
  const todos = readTodos(workspace.root, [pack]).get(pack.name) ?? []
  const limits = pack.maxFiles
  return {
    pack: pack.name,
    layer: pack.layer ?? null,
    enforces: enforced(pack),
    files: measured?.files ?? 0,
    lines: measured?.lines ?? 0,
    publicNames: measured?.publicNames ?? 0,
    depth: measured?.depth ?? null,
    dependencies: pack.dependencies,
    visibleTo: pack.visibleTo ?? null,
    folderPrivacy: pack.enforceFolderPrivacy,
    usedBy: Object.fromEntries(crossing(workspace, pack).usedBy),
    door: door(workspace, pack).map((face) => ({ name: face.name, files: face.files, names: doorUses(face) })),
    layout: pack.layout?.map((entry) => entry.text) ?? null,
    maxFiles: limits === undefined ? null : typeof limits === "number" ? limits : Object.fromEntries(limits),
    budgets: measured?.budgets ?? [],
    todos: Object.fromEntries(counted(todos.map((entry) => entry.rule))),
    loop: loopOf(workspace, pack)?.packs ?? null,
    tests: testFolders(workspace, pack),
    nested: nested.map((item) => ({ pack: item.pack, files: item.files, publicNames: item.publicNames })),
    commands: [
      ["ts-packwerk where <path>", "where a file of this pack goes"],
      ["ts-packwerk new <unit folder>", "create a unit its layout declares"],
      ...generateCommand(pack),
      [`ts-packwerk door ${pack.name}`, "every public name and who uses it"],
      [`ts-packwerk shrink ${pack.name}`, "remove the public names nobody uses"],
      ["ts-packwerk tests <changed file>", "the tests a change can break"],
      ["ts-packwerk check", "every rule, each failure with the command that fixes it"],
    ],
  }
}

type List = { readonly title: string; readonly items: readonly string[]; readonly what: string; readonly also: string; readonly wrap: boolean }

type Block = { readonly text: string } | List

const width = 100

const wrapped = (title: string, items: readonly string[], wrap: boolean): string[] => {
  if (!wrap) return [title, ...items.map((item) => `  ${item}`)]
  const lines: string[] = []
  let line = title
  let first = true
  for (const item of items) {
    const piece = first ? ` ${item}` : `, ${item}`
    if (!first && line.length + piece.length > width) {
      lines.push(`${line},`)
      line = `    ${item}`
    } else line += piece
    first = false
  }
  return [...lines, line]
}

const cutAt = (block: List, allowed: number, more: string): string[] => {
  const full = wrapped(block.title, block.items, block.wrap)
  if (full.length <= allowed) return full
  let kept = block.items.length
  while (kept > 0 && wrapped(block.title, block.items.slice(0, kept), block.wrap).length > allowed - 1) kept -= 1
  return [
    ...wrapped(block.title, block.items.slice(0, kept), block.wrap),
    `  ... and ${String(block.items.length - kept)} more ${block.what}; run ${more}${block.also}`,
  ]
}

const fitted = (blocks: readonly Block[], cap: number | undefined, more: string): string[] => {
  const whole = blocks.flatMap((block) => ("text" in block ? [block.text] : wrapped(block.title, block.items, block.wrap)))
  if (cap === undefined || whole.length <= cap) return whole
  const fixed = blocks.filter((block) => "text" in block).length
  const lists = blocks.flatMap((block) => ("text" in block ? [] : [wrapped(block.title, block.items, block.wrap).length]))
  let allowed = Math.max(...lists)
  while (allowed > 2 && fixed + lists.reduce((sum, size) => sum + Math.min(size, allowed), 0) > cap) allowed -= 1
  return blocks.flatMap((block) => ("text" in block ? [block.text] : cutAt(block, allowed, more)))
}

const valueOf = (counts: Readonly<Record<string, number>>): string[] =>
  Object.entries(counts).map(([item, count]) => `${item} (${String(count)})`)

const maxFilesText = (limits: Context["maxFiles"]): string =>
  limits === null
    ? "none"
    : typeof limits === "number"
      ? `${String(limits)} in each folder`
      : Object.entries(limits)
          .map(([folder, limit]) => `${folder} ${String(limit)}`)
          .join(", ")

const headroomText = (item: Headroom): string =>
  item.left < 0 ? `${item.budget} ${String(-item.left)} over` : `${item.budget} ${String(item.left)} left`

export const contextText = (found: Context, full: boolean): string[] => {
  const doorCommand = `, or ts-packwerk door ${found.pack}`
  const list = (title: string, items: readonly string[], what: string, wrap = true, also = ""): Block => ({ title, items, what, wrap, also })
  const text = (line: string): Block => ({ text: line })
  const testCount = Object.values(found.tests).reduce((sum, count) => sum + count, 0)
  const todoCount = Object.values(found.todos).reduce((sum, count) => sum + count, 0)
  const commandWidth = Math.max(...found.commands.map(([command]) => command.length)) + 2
  const blocks: Block[] = [
    text(`# ${found.pack}`),
    text(`layer: ${found.layer ?? "none"}`),
    text(`enforces: ${found.enforces.join(", ") || "nothing"}`),
    text(
      `size: ${String(found.files)} files, ${String(found.lines)} non-test lines, ${String(found.publicNames)} public names, depth ${found.depth === null ? "-" : found.depth.toFixed(1)}`,
    ),
    ...(found.nested.length === 0
      ? []
      : [
          list(
            `nested packs: ${String(found.nested.length)}; the pack keeps ${String(found.files)} files of its own`,
            found.nested.map(
              (item) =>
                `${item.pack}: ${String(item.files)} files, ${String(item.publicNames)} public names; run ts-packwerk context ${item.pack}`,
            ),
            "nested packs",
            false,
          ),
        ]),
    text(`dependencies: ${found.dependencies.join(", ") || "none"}`),
    text(
      `who may use it: ${found.visibleTo === null ? "every pack" : `${found.visibleTo.join(", ")} (visible_to)`}; folder privacy ${found.folderPrivacy ? "on" : "off"}`,
    ),
    Object.keys(found.usedBy).length === 0 ? text("used by: nothing") : list("used by:", valueOf(found.usedBy), "packs"),
    ...found.door.flatMap((face) => {
      const counts = (use: DoorUse["use"]) =>
        face.names.filter((item) => item.use === use).map((item) => `${item.name} ${String(item.packs)}`)
      const used = counts("product")
      const tests = counts("tests")
      const none = face.names.filter((item) => item.use === "none").map((item) => item.name)
      const whole = face.names.filter((item) => item.use === "namespace").map((item) => item.name)
      return [
        text(`${face.name === "default" ? "door" : `door ${face.name}`}: ${String(face.names.length)} names in ${face.files.join(", ")}`),
        used.length === 0
          ? text("  used by product code, with how many packs use each: none")
          : list("  used by product code, with how many packs use each:", used, "names", true, doorCommand),
        tests.length === 0 ? text("  used only by tests: none") : list("  used only by tests:", tests, "names", true, doorCommand),
        ...(whole.length === 0 ? [] : [list("  reached only through a whole namespace or by files include leaves out:", whole, "names", true, doorCommand)]),
        none.length === 0 ? text("  used by nobody: none") : list("  used by nobody:", none, "names", true, doorCommand),
      ]
    }),
    found.layout === null ? text("layout: none") : list("layout:", found.layout, "entries", false),
    text(`max_files: ${maxFilesText(found.maxFiles)}`),
    text(`budgets: ${found.budgets.map(headroomText).join(", ") || "none"}`),
    text(
      `open todos: ${todoCount === 0 ? "none" : `${String(todoCount)}: ${Object.entries(found.todos).map(([rule, count]) => `${rule} ${String(count)}`).join(", ")}`}`,
    ),
    text(`loop: ${found.loop === null ? "none" : `${found.loop.join(", ")} (${String(found.loop.length)} packs)`}`),
    testCount === 0
      ? text("tests: none")
      : list(`tests: ${String(testCount)} ${testCount === 1 ? "file" : "files"} in`, valueOf(found.tests), "folders"),
    text("commands:"),
    ...found.commands.map(([command, does]) => text(`  ${command.padEnd(commandWidth)}${does}`)),
  ]
  return fitted(blocks, full ? undefined : 200, `ts-packwerk context ${found.pack} --full`)
}
