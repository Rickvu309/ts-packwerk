import { defaultPublic, manifestFile } from "./manifests.ts"
import { unitOf } from "./report.ts"
import { isPublic, packOf, type Workspace } from "./workspace.ts"

export type Touched = { readonly pack: string; readonly public: readonly string[]; readonly private: readonly string[] }

export type Touches = { readonly packs: readonly Touched[]; readonly outside: readonly string[] }

const opensDoor = (workspace: Workspace, file: string): boolean => {
  const pack = packOf(workspace.packs, file)
  if (pack === undefined) return false
  const inside = pack.name === "." ? file : file.slice(pack.name.length + 1)
  return isPublic(pack, file) || inside === manifestFile || (!pack.publicDeclared && defaultPublic.includes(inside))
}

export const touches = (workspace: Workspace, changed: readonly string[]): Touches => {
  const packs = new Map<string, { public: string[]; private: string[] }>()
  const outside: string[] = []
  for (const file of [...new Set(changed)].sort()) {
    const unit = unitOf(workspace, file)
    if (unit === undefined) {
      outside.push(file)
      continue
    }
    const entry = packs.get(unit) ?? { public: [], private: [] }
    packs.set(unit, entry)
    entry[opensDoor(workspace, file) ? "public" : "private"].push(file)
  }
  return {
    packs: [...packs]
      .map(([pack, files]) => ({ pack, ...files }))
      .sort((left, right) => left.pack.localeCompare(right.pack)),
    outside,
  }
}

const files = (count: number): string => `${String(count)} ${count === 1 ? "file" : "files"}`

export const touchesText = (report: Touches, max: number | undefined): string[] => {
  const lines = report.packs.map((item) =>
    item.public.length === 0
      ? `${item.pack}  private only, ${files(item.private.length)}`
      : `${item.pack}  public: ${item.public.join(", ")}${item.private.length === 0 ? "" : `; private: ${files(item.private.length)}`}`,
  )
  if (report.outside.length > 0) lines.push(`outside any pack: ${files(report.outside.length)}`)
  const count = report.packs.length
  const over = max !== undefined && count > max ? `, more than --max ${String(max)}` : ""
  lines.push(`${String(count)} ${count === 1 ? "pack" : "packs"} edited${over}`)
  return lines
}
