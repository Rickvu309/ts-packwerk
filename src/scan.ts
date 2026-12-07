import { readFileSync } from "node:fs"
import path from "node:path"
import type { EcmaScriptModule } from "oxc-parser"
import type { ResolverFactory } from "oxc-resolver"
import { resolvedOf, type Resolved } from "./resolver.ts"
import { matchesGlob } from "./glob-match.ts"
import { globRequestsIn } from "./globs.ts"
import { everyValue, importedNames, reexportedNames } from "./names.ts"
import { parseFile } from "./parsed.ts"
import { lineStarts, position } from "./positions.ts"
import { mentionsTables, tableUsesIn, type TableUse } from "./tables.ts"
import { mayHoldTypeImports, typeImportsIn } from "./type-imports.ts"
import { mayHoldRequires, requiresIn } from "./requires.ts"

type Request = { specifier: string; offset: number; typeOnly: boolean; reexport: boolean; names: readonly string[] }

const literal = /^\s*(["'`])([^"'`$\\]*)\1\s*$/

const requestsFrom = (module: EcmaScriptModule, source: string, program: () => unknown): Request[] => {
  const exportedLocals = new Set(
    module.staticExports.flatMap((item) =>
      item.entries.flatMap((entry) =>
        entry.moduleRequest === null && entry.localName.name !== null ? [entry.localName.name] : [],
      ),
    ),
  )
  const requests: Request[] = module.staticImports.map((item) => ({
    specifier: item.moduleRequest.value,
    offset: item.moduleRequest.start,
    typeOnly: item.entries.length > 0 && item.entries.every((entry) => entry.isType),
    reexport: false,
    names: importedNames(item, source, exportedLocals, program),
  }))
  for (const item of module.staticExports) {
    const reexports = item.entries.filter((entry) => entry.moduleRequest !== null)
    const first = reexports[0]?.moduleRequest
    if (first === undefined || first === null) continue
    requests.push({
      specifier: first.value,
      offset: first.start,
      typeOnly: reexports.every((entry) => entry.isType),
      reexport: true,
      names: reexportedNames(reexports),
    })
  }
  for (const item of module.dynamicImports) {
    const text = literal.exec(source.slice(item.moduleRequest.start, item.moduleRequest.end))
    if (text?.[2] !== undefined)
      requests.push({
        specifier: text[2],
        offset: item.moduleRequest.start,
        typeOnly: false,
        reexport: false,
        names: [everyValue],
      })
  }
  if (mayHoldTypeImports(source, new Set(module.dynamicImports.map((item) => item.start))))
    for (const item of typeImportsIn(program()))
      requests.push({ specifier: item.specifier, offset: item.start, typeOnly: true, reexport: false, names: item.names })
  if (mayHoldRequires(source))
    for (const item of requiresIn(program(), source))
      requests.push({ specifier: item.specifier, offset: item.start, typeOnly: item.typeOnly, reexport: false, names: item.names })
  return requests
}

export const allRequests = (
  file: string,
  source: string,
  parsed: { module: EcmaScriptModule; program: unknown },
  files: readonly string[],
): Request[] => {
  let program: unknown
  const programOf = (): unknown => (program ??= parsed.program)
  return [
  ...requestsFrom(parsed.module, source, programOf),
  ...globRequestsIn(file, source, programOf, files).map((glob) => ({
    ...glob,
    typeOnly: false,
    reexport: false,
    names: [everyValue],
  })),
  ]
}

export type Located = Request & { readonly line: number; readonly column: number }

export type Scan = {
  readonly file: string
  readonly requests: readonly Located[]
  readonly resolved: readonly Resolved[]
  readonly tableUses: readonly TableUse[]
}

export type ScanJob = {
  readonly root: string
  readonly files: readonly string[]
  readonly tables: readonly string[]
  readonly tableExempt: readonly string[]
}

export const tableUsesFor = (job: ScanJob, file: string, source: string): TableUse[] =>
  mentionsTables(source, job.tables) && !job.tableExempt.some((pattern) => matchesGlob(file, pattern))
    ? tableUsesIn(file, source, job.tables)
    : []

export const scanSource = (job: ScanJob, file: string, source: string, resolver?: ResolverFactory): Scan => {
  const requests = allRequests(file, source, parseFile(file, source), job.files)
  const starts = requests.length > 0 ? lineStarts(source) : []
  const absolute = path.join(job.root, file)
  return {
    file,
    requests: requests.map((request) => ({ ...request, ...position(starts, request.offset) })),
    resolved: resolver === undefined ? [] : requests.map((request) => resolvedOf(resolver, absolute, request.specifier)),
    tableUses: tableUsesFor(job, file, source),
  }
}

export const scanFile = (job: ScanJob, file: string, resolver?: ResolverFactory): Scan =>
  scanSource(job, file, readFileSync(path.join(job.root, file), "utf8"), resolver)
