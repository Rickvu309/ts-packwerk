import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { parseFile } from "./parsed.ts"
import YAML, { isMap, visit } from "yaml"
import { resolveSpecifier } from "./generate.ts"
import { namedText, type Named } from "./generated-manifest.ts"
import { manifestFile } from "./manifests.ts"
import { isPublic, type Pack } from "./workspace.ts"

export type Adopted = {
  readonly manifest: string
  readonly key: string
  readonly sources: number
  readonly names: number
  readonly changed: boolean
}

type Node = { readonly type: string; readonly start: number }

const lineAt = (text: string, offset: number): number => text.slice(0, offset).split("\n").length

const byText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

const sourcesOf = (root: string, file: string, inside: (target: string) => string): Map<string, "all" | Named[]> | string => {
  const then = `; then run ts-packwerk generate --adopt ${file}`
  const text = readFileSync(path.join(root, file), "utf8")
  const parsed = parseFile(file, text)
  if (parsed.errors.length > 0) return `${file} does not parse: ${parsed.errors[0]?.message ?? ""}${then}`
  const odd = (parsed.program.body as unknown as Node[]).find(
    (node) => node.type !== "ExportNamedDeclaration" && node.type !== "ExportAllDeclaration",
  )
  if (odd !== undefined)
    return `${file}:${String(lineAt(text, odd.start))} is not a re-export, which a door declaration cannot express; move it into a source file and re-export it${then}`
  const sources = new Map<string, "all" | Named[]>()
  for (const statement of parsed.module.staticExports) {
    const where = `${file}:${String(lineAt(text, statement.start))}`
    for (const entry of statement.entries) {
      const specifier = entry.moduleRequest?.value
      const name = entry.exportName.kind === "Default" ? "default" : entry.exportName.name
      if (specifier === undefined)
        return `${where} exports ${name ?? "a name"} declared in the door itself, which a door declaration cannot express; move it into a source file and re-export it${then}`
      if (entry.importName.kind === "All")
        return `${where} exports * as ${name ?? ""}, which a door declaration cannot express; re-export the names instead${then}`
      const target = resolveSpecifier(root, file, specifier)
      if (!specifier.startsWith(".") || target === specifier)
        return `${where} re-exports ${specifier}, which is not a file in the repository; a door lists the pack's own files${then}`
      const source = inside(target)
      const held = sources.get(source)
      if (name === null || name === undefined) {
        if (held !== undefined && held !== "all")
          return `${where} exports everything from ${specifier}, which another line also names; keep one${then}`
        sources.set(source, "all")
        continue
      }
      if (held === "all") return `${where} names ${name} from ${specifier}, which another line exports whole; keep one${then}`
      const imported = entry.importName.name ?? name
      sources.set(source, [...(held ?? []), { imported, exported: name }])
    }
  }
  return sources
}

export const adopt = (root: string, pack: Pack, file: string, dryRun: boolean): Adopted | string => {
  const manifest = pack.name === "." ? manifestFile : `${pack.name}/${manifestFile}`
  if (!isPublic(pack, file))
    return `${file} is not one of ${pack.name}'s public files; add it to public in ${manifest}, then run ts-packwerk generate --adopt ${file}`
  const inside = (target: string): string => (pack.name === "." ? target : path.posix.relative(pack.name, target))
  const sources = sourcesOf(root, file, inside)
  if (typeof sources === "string") return sources
  const entry = Object.fromEntries(
    [...sources]
      .sort(([left], [right]) => byText(left, right))
      .map(([source, names]) => [
        source,
        names === "all" ? "all" : [...names].sort((left, right) => byText(left.exported, right.exported)).map(namedText),
      ]),
  )
  const before = readFileSync(path.join(root, manifest), "utf8")
  const document = YAML.parseDocument(before)
  const key = inside(file)
  const node = document.createNode(entry)
  visit(node, { Seq: (_, seq) => void (seq.flow = true) })
  const doors = document.get("door")
  if (isMap(doors)) doors.set(key, node)
  else document.set("door", document.createNode({ [key]: node }))
  const text = document.toString({ lineWidth: 0, flowCollectionPadding: false })
  const changed = text !== before
  if (changed && !dryRun) writeFileSync(path.join(root, manifest), text)
  const names = [...sources.values()].reduce((sum, item) => sum + (item === "all" ? 0 : item.length), 0)
  return { manifest, key, sources: sources.size, names, changed }
}
