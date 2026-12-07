import { existsSync, realpathSync, statSync } from "node:fs"
import path from "node:path"

export type WhereArgument = { readonly path: string; readonly isPath: boolean }

const realOf = (target: string): string => {
  const missing: string[] = []
  let at = target
  while (!existsSync(at) && path.dirname(at) !== at) {
    missing.unshift(path.basename(at))
    at = path.dirname(at)
  }
  return path.join(existsSync(at) ? realpathSync(at) : at, ...missing)
}

export const whereArgument = (root: string, given: string | undefined): WhereArgument | string => {
  const text = (given ?? "").replace(/\\/g, "/").trim()
  if (text === "") return "where needs a path or a file name, as in ts-packwerk where src/x.ts"
  const real = realpathSync(root)
  const relative = path.isAbsolute(text) ? path.relative(real, realOf(text)).split(path.sep).join("/") : text
  const file = path.posix.normalize(relative).replace(/^\.\//, "").replace(/\/$/, "")
  if (file === ".." || file.startsWith("../") || path.isAbsolute(file) || file === ".")
    return `${text} is outside the repository root ${real}; give a path inside it, as in ts-packwerk where src/x.ts`
  const full = path.join(real, file)
  if (existsSync(full) && statSync(full).isDirectory())
    return `${file} is a folder; where answers for a file, as in ts-packwerk where ${file}/x.ts`
  return { path: file, isPath: file.includes("/") || existsSync(full) }
}
