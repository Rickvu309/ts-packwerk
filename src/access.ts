import path from "node:path"
import type { Finding } from "./rules.ts"
import { manifestFile, packOf, type Pack, type Workspace } from "./workspace.ts"

const within = (outer: string, inner: string): boolean => outer === "." || inner === outer || inner.startsWith(`${outer}/`)

export const parentOf = (packs: readonly Pack[], pack: Pack): Pack | undefined =>
  pack.name === "." ? undefined : packOf(packs, path.posix.dirname(pack.name))

type From = Pick<Pack, "name">

const visible = (packs: readonly Pack[], from: From, to: Pack): boolean =>
  to.visibleTo === undefined ||
  within(to.name, from.name) ||
  to.visibleTo.some((name) => within(name, from.name)) ||
  parentOf(packs, to)?.name === from.name

const folderOpen = (packs: readonly Pack[], from: From, to: Pack): boolean =>
  !to.enforceFolderPrivacy || within(parentOf(packs, to)?.name ?? ".", from.name)

const throughParent = (packs: readonly Pack[], to: Pack): string => {
  const parent = parentOf(packs, to)
  if (parent === undefined) return ""
  const door = parent.publicPaths.length === 0 ? "" : ` (${parent.publicPaths.join(", ")})`
  return `import it through ${parent.name}'s door${door}`
}

const ending = (to: Pack): string => `run ts-packwerk explain ${to.name}`

const visibilityMessage = (packs: readonly Pack[], file: string, from: From | undefined, to: Pack): string => {
  const door = throughParent(packs, to)
  const add =
    from === undefined
      ? `move ${file} into a pack that may use it`
      : `add ${from.name} to visible_to in ${to.name}/${manifestFile} if it should use it`
  return `${file} uses ${to.name}, which is visible only to ${(to.visibleTo ?? []).join(", ")}; ${door === "" ? add : `${door}, or ${add}`}; ${ending(to)}`
}

const folderMessage = (packs: readonly Pack[], file: string, to: Pack): string => {
  const parent = parentOf(packs, to)?.name ?? "."
  return `${file} uses ${to.name}, which is private to ${parent}; ${throughParent(packs, to)} instead; ${ending(to)}`
}

export const accessFindings = (workspace: Workspace): Finding[] => {
  const { packs } = workspace
  if (packs.every((pack) => pack.visibleTo === undefined && !pack.enforceFolderPrivacy)) return []
  return workspace.references.flatMap((reference) => {
    if (reference.target.kind !== "file") return []
    const target = reference.target.file
    const to = packOf(packs, target)
    if (to === undefined || (to.visibleTo === undefined && !to.enforceFolderPrivacy)) return []
    const owner = packOf(packs, reference.file)
    const from: From = owner ?? { name: "." }
    if (owner === to) return []
    const at = {
      file: reference.file,
      line: reference.line,
      column: reference.column,
      fromPack: from.name,
      toPack: to.name,
      target,
    }
    const found: Finding[] = []
    if (!visible(packs, from, to))
      found.push({ ...at, rule: "visibility", message: visibilityMessage(packs, reference.file, owner, to) })
    if (!folderOpen(packs, from, to))
      found.push({ ...at, rule: "folder_privacy", message: folderMessage(packs, reference.file, to) })
    return found
  })
}
