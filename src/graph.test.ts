import { afterEach, describe, expect, it } from "vitest"
import { runCli } from "./cli.ts"
import { app, makeRepo, type Repo } from "./fixture.ts"

let repo: Repo
afterEach(() => repo.remove())

const kit = {
  "apps/web/src/kit/index.ts": 'export const button = "button"\nexport { shape } from "./shape.js"\n',
  "apps/web/src/kit/shape.ts": 'import type { Theme } from "./theme.js"\nexport const shape = (theme: Theme) => theme\n',
  "apps/web/src/kit/theme.ts":
    'import { shape } from "./shape.js"\nimport { draw } from "./draw.js"\nexport type Theme = { ink: string }\nexport const look = [shape, draw]\n',
  "apps/web/src/kit/draw.ts": 'import { pen } from "./pen.js"\nexport const draw = pen\n',
  "apps/web/src/kit/pen.ts": 'import { draw } from "./draw.js"\nimport type { Theme } from "./theme.js"\nexport const pen = () => draw\nexport type Ink = Theme\n',
  "apps/web/src/kit/pen.test.ts": 'import { pen } from "./pen.js"\nimport { button } from "./index.js"\nexport const seen = [pen, button]\n',
}

const run = async (argv: string[], extra: Record<string, string> = {}) => {
  repo = makeRepo({ ...app, ...kit, ...extra })
  repo.link("apps/web/node_modules/@acme/core", "packages/core")
  const out: string[] = []
  const code = await runCli([...argv, "--root", repo.root], {
    out: (text) => out.push(text),
    err: (text) => out.push(text),
  })
  return { code, out: out.join("\n") }
}

describe("graph", () => {
  it("counts value and type edges among non-test files and says how each cycle closes", async () => {
    const result = await run(["graph", "apps/web/src/kit"])
    expect(result.code).toBe(0)
    expect(result.out).toBe(
      [
        "# apps/web/src/kit graph",
        "",
        "5 files, 7 imports: 5 value, 2 type only",
        "most imported: draw.ts 2, shape.ts 2, theme.ts 2, pen.ts 1",
        "cycles: 1, 1 through value imports",
        "  value imports through draw.ts, pen.ts, in 4 files: draw.ts, pen.ts, shape.ts, theme.ts",
      ].join("\n"),
    )
  })

  it("gives every file's imports with --json", async () => {
    const result = await run(["graph", "apps/web/src/kit", "--json"])
    const graph = JSON.parse(result.out) as {
      files: { file: string; imports: unknown[] }[]
      cycles: { files: string[]; valueLoops: string[][] }[]
    }
    expect(graph.files.find((node) => node.file === "apps/web/src/kit/pen.ts")?.imports).toEqual([
      { file: "apps/web/src/kit/draw.ts", typeOnly: false },
      { file: "apps/web/src/kit/theme.ts", typeOnly: true },
    ])
    expect(graph.cycles[0]?.valueLoops).toEqual([["apps/web/src/kit/draw.ts", "apps/web/src/kit/pen.ts"]])
  })

  it("names a cycle that closes only through type imports", async () => {
    const result = await run(["graph", "apps/web/src/kit"], {
      "apps/web/src/kit/pen.ts": 'import type { Theme } from "./theme.js"\nexport const pen = 1\nexport type Ink = Theme\n',
    })
    expect(result.out).toContain(
      "cycles: 1, 0 through value imports\n  type imports only, 4 files: draw.ts, pen.ts, shape.ts, theme.ts",
    )
  })
})
