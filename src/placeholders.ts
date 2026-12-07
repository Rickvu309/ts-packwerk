import { compileTemplate } from "./template.ts"

const placeholder = /<([A-Za-z_][A-Za-z0-9_]*)>/g

export const placeholdersOf = (text: string): string[] => [
  ...new Set([...text.matchAll(placeholder)].map((found) => found[1] ?? "")),
]

export const matcherOf = (text: string) => {
  const template = compileTemplate(text)
  return {
    names: template.placeholders,
    match: (file: string): Readonly<Record<string, string>> | undefined => template.regex.exec(file)?.groups,
  }
}

export const fillTemplate = (text: string, binding: Readonly<Record<string, string>>, shape = (value: string) => value): string =>
  text.replace(placeholder, (whole, name: string) => (binding[name] === undefined ? whole : shape(binding[name])))

export const camelCase = (text: string): string =>
  text
    .split(/[^A-Za-z0-9$_]+/)
    .filter((part) => part !== "")
    .map((part, index) => (index === 0 ? part : `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`))
    .join("")
