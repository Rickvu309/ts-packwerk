import { ResolverFactory } from "oxc-resolver"

export type Resolved = { readonly path?: string | undefined; readonly error?: string | undefined; readonly builtin?: unknown }

export const newResolver = (): ResolverFactory =>
  new ResolverFactory({
    tsconfig: "auto",
    conditionNames: ["import", "module", "default"],
    extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"],
    extensionAlias: { ".js": [".ts", ".tsx", ".js"], ".jsx": [".tsx", ".jsx"], ".mjs": [".mts", ".mjs"] },
    builtinModules: true,
  })

export const withoutQuery = (specifier: string): string => specifier.replace(/\?.*$/s, "")

export const resolvedOf = (resolver: ResolverFactory, absolute: string, specifier: string): Resolved => {
  const found = resolver.resolveFileSync(absolute, withoutQuery(specifier))
  return { path: found.path, error: found.error, builtin: found.builtin }
}
