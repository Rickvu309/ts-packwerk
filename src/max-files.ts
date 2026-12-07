import { existsSync, statSync } from "node:fs"
import path from "node:path"
import { manifestFile, type Pack } from "./manifests.ts"
import { packOf } from "./workspace.ts"

const rooted = (pack: Pack, file: string): string => (pack.name === "." ? file : `${pack.name}/${file}`)

export const maxFilesProblems = (root: string, packs: readonly Pack[]): string[] =>
  packs.flatMap((pack) => {
    if (!(pack.maxFiles instanceof Map)) return []
    const where = rooted(pack, manifestFile)
    return [...pack.maxFiles.keys()].flatMap((key) => {
      const folder = key === "." ? pack.name : rooted(pack, key)
      const real = !key.split("/").includes("..") && existsSync(path.join(root, folder)) && statSync(path.join(root, folder)).isDirectory()
      if (!real)
        return [`${where} max_files ${key} names no folder of ${pack.name}; name a folder inside the pack, or . for the pack folder, then run ts-packwerk check`]
      const owner = packOf(packs, folder)
      if (owner === undefined || owner === pack) return []
      return [`${where} max_files ${key} names ${folder}, which is its own pack; set max_files in ${rooted(owner, manifestFile)}, then run ts-packwerk check`]
    })
  })
