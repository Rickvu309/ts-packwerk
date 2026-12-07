import path from "node:path"

const plain = /^[\w.-]+$/

const isLiteral = (pattern: string): boolean =>
  pattern.split("/").every((piece) => plain.test(piece) && piece !== "." && piece !== "..")

export const matchesGlob = (file: string, pattern: string): boolean =>
  isLiteral(pattern) ? file === pattern : path.matchesGlob(file, pattern)
