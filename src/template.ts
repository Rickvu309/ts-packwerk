export type Template = {
  readonly text: string
  readonly path: string
  readonly optional: boolean
  readonly required: boolean
  readonly placeholders: readonly string[]
  readonly regex: RegExp
  readonly last: RegExp
  readonly literalLast: boolean
}

const special = /[\\^$.+()|[\]{}*?<>]/g

const escape = (text: string): string => text.replace(special, "\\$&")

const placeholderName = /^[A-Za-z_][A-Za-z0-9_]*$/

type Built = { source: string; names: string[]; pattern: boolean }

const piece = (text: string, seen: Set<string>, problems: string[]): Built => {
  let source = ""
  const names: string[] = []
  let pattern = false
  for (let at = 0; at < text.length; ) {
    const char = text[at] ?? ""
    if (char === "*") {
      source += "[^/]*"
      pattern = true
      at += 1
    } else if (char === "<") {
      const end = text.indexOf(">", at)
      const name = end < 0 ? "" : text.slice(at + 1, end)
      if (!placeholderName.test(name)) {
        problems.push("a placeholder is a name of letters, digits and _ in <>")
        return { source, names, pattern }
      }
      source += seen.has(name) ? `\\k<${name}>` : `(?<${name}>[^/.]+)`
      if (!seen.has(name)) names.push(name)
      seen.add(name)
      at = end + 1
    } else if (char === "{") {
      const end = text.indexOf("}", at)
      if (end < 0) {
        problems.push("{ has no closing }")
        return { source, names, pattern }
      }
      if (text.slice(at + 1, end).includes("<")) {
        problems.push("a placeholder cannot sit inside {}")
        return { source, names, pattern }
      }
      const choices = text.slice(at + 1, end).split(",")
      source += `(?:${choices.map((choice) => escape(choice).replace(/\\\*/g, "[^/]*")).join("|")})`
      pattern = true
      at = end + 1
    } else if (char === "?" || char === ">" || char === "}") {
      problems.push(char === "?" ? "? marks an entry optional and goes at its end" : `${char} has no opening ${char === ">" ? "<" : "{"}`)
      return { source, names, pattern }
    } else {
      source += escape(char)
      at += 1
    }
  }
  return { source, names, pattern }
}

export const compileTemplate = (text: string, problems: string[] = []): Template => {
  const optional = text.endsWith("?")
  const path = optional ? text.slice(0, -1) : text
  const pieces = path.split("/")
  if (path === "" || path.startsWith("/") || pieces.some((item) => item === "" || item === "." || item === ".."))
    problems.push("an entry is a path inside the pack, with no / at its start and no empty, . or .. pieces")
  const seen = new Set<string>()
  const names: string[] = []
  let pattern = false
  let source = ""
  let lastSource = ""
  let literalLast = true
  pieces.forEach((item, index) => {
    const final = index === pieces.length - 1
    if (item === "**") {
      pattern = true
      source += final ? ".*" : "(?:[^/]+/)*"
      if (final) {
        lastSource = "[^/]*"
        literalLast = false
      }
      return
    }
    if (item.includes("**")) problems.push("** stands for whole folders, as a piece of its own")
    const built = piece(item, seen, problems)
    names.push(...built.names)
    pattern ||= built.pattern
    source += built.source + (final ? "" : "/")
    if (final) {
      lastSource = piece(item, new Set(), []).source
      literalLast = !built.pattern && built.names.length === 0
    }
  })
  return {
    text,
    path,
    optional,
    required: !optional && !pattern,
    placeholders: names,
    regex: new RegExp(`^${source}$`),
    last: new RegExp(`^${lastSource}$`),
    literalLast,
  }
}

export const fill = (template: Template, values: Readonly<Record<string, string>>): string =>
  template.path.replace(/<([A-Za-z_][A-Za-z0-9_]*)>/g, (whole, name: string) => values[name] ?? whole)
