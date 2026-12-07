import path from "node:path"
import { describe, expect, it } from "vitest"
import { matchesGlob } from "./glob-match.ts"

const files = ["a/b.ts", "a/b.tsx", ".x/a.ts", "A/b.ts", "a/b/c.ts", "b.ts", "a/.b.ts"]
const patterns = ["a/b.ts", "./a/b.ts", "a/b.ts/", "a//b.ts", "a/./b.ts", ".x/a.ts", "a/*.ts", "**/b.ts", "a/b.{ts,tsx}", "b.ts", "a/../b.ts", "a/b?ts"]

describe("matchesGlob", () => {
  it("answers as path.matchesGlob does, for literal paths and patterns alike", () => {
    for (const file of files)
      for (const pattern of patterns) expect([file, pattern, matchesGlob(file, pattern)]).toEqual([file, pattern, path.matchesGlob(file, pattern)])
  })
})
