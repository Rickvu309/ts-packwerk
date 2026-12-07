import type { Face } from "./door.ts"

export type FaceDiff = { readonly name: string; readonly added: readonly string[]; readonly removed: readonly string[] }

export type SavedDoor = ReadonlyMap<string, ReadonlySet<string>>

export const parseSavedDoor = (text: string): SavedDoor | string => {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return "is not JSON"
  }
  const faces = (data as { interfaces?: unknown } | null)?.interfaces
  if (!Array.isArray(faces)) return "has no interfaces list; save it with door <pack> --json"
  const saved = new Map<string, Set<string>>()
  for (const face of faces as unknown[]) {
    const { name, names } = (face ?? {}) as { name?: unknown; names?: unknown }
    if (typeof name !== "string" || !Array.isArray(names)) return "has an interface without a name and names"
    saved.set(
      name,
      new Set(names.flatMap((item: unknown) => {
        const named = (item as { name?: unknown } | null)?.name
        return typeof named === "string" ? [named] : []
      })),
    )
  }
  return saved
}

export const doorDiff = (current: readonly Face[], saved: SavedDoor): FaceDiff[] => {
  const now = new Map(current.map((face) => [face.name, new Set(face.names.map((item) => item.name))]))
  const faces = [...new Set([...now.keys(), ...saved.keys()])].sort()
  return faces.map((name) => {
    const after = now.get(name) ?? new Set<string>()
    const before = saved.get(name) ?? new Set<string>()
    return {
      name,
      added: [...after].filter((item) => !before.has(item)).sort(),
      removed: [...before].filter((item) => !after.has(item)).sort(),
    }
  })
}

const named = (verb: string, names: readonly string[]): string =>
  `${String(names.length)} ${verb}${names.length === 0 ? "" : `: ${names.join(", ")}`}`

export const doorDiffText = (pack: string, against: string, diff: readonly FaceDiff[]): string[] => [
  `# ${pack} door against ${against}`,
  ...diff.map((face) =>
    face.added.length === 0 && face.removed.length === 0
      ? `${face.name}: no change`
      : `${face.name}: ${named("added", face.added)}; ${named("removed", face.removed)}`,
  ),
]
