import { afterEach, describe, expect, it } from "vitest"
import { runCli } from "./cli.ts"
import { makeRepo, type Repo } from "./fixture.ts"
import { loadWorkspace } from "./workspace.ts"

let repo: Repo
afterEach(() => repo.remove())

const run = async (...argv: string[]) => {
  const out: string[] = []
  const code = await runCli([...argv, "--root", repo.root], { out: (text) => out.push(text), err: (text) => out.push(text) })
  return { code, out: out.join("\n") }
}

const lib = {
  "packwerk.yml": 'include: ["**/*.{ts,cjs,js}"]\n',
  "package.json": JSON.stringify({ name: "r", type: "module" }),
  "lib/pack.yml": "public: [index.ts]\n",
  "lib/index.ts": "export const a1 = 1\nexport const a2 = 1\nexport const a3 = 1\nexport const a4 = 1\nexport const keep = 1\n",
  "app/k.ts": 'import { keep } from "../lib/index.ts"\nexport const k = keep\n',
}

describe("require", () => {
  it("is a reference: destructured names by name, anything else every value, import = require by member", async () => {
    repo = makeRepo({
      ...lib,
      "app/pack.yml": "dependencies: [lib]\n",
      "app/r.cjs": 'const { a1, "a2": two } = require("../lib/index.ts")\nmodule.exports = [a1, two]\n',
      "app/whole.cjs": 'module.exports = require(`../lib/index.ts`).a3\n',
      "app/eq.ts": 'import lib = require("../lib/index.ts")\nexport const e = lib.a4\n',
      "app/skip.cjs": 'const name = "x"\nmodule.exports = [require(name), require.resolve("../lib/index.ts")]\n',
    })
    const workspace = await loadWorkspace(repo.root)
    const of = (file: string) =>
      workspace.references.filter((item) => item.file === file).map((item) => [item.specifier, item.names, item.line, item.column])
    expect(of("app/r.cjs")).toEqual([["../lib/index.ts", ["a1", "a2"], 1, 35]])
    expect(of("app/whole.cjs")).toEqual([["../lib/index.ts", ["*value"], 1, 26]])
    expect(of("app/eq.ts")).toEqual([["../lib/index.ts", ["a4"], 1, 22]])
    expect(of("app/skip.cjs")).toEqual([])
  })

  it("is held to the boundary rules by check", async () => {
    repo = makeRepo({
      ...lib,
      "app/pack.yml": "dependencies: []\n",
      "app/k.ts": "export const k = 1\n",
      "app/r.cjs": 'const { a1 } = require("../lib/index.ts")\nmodule.exports = a1\n',
      "app/eq.ts": 'import lib = require("../lib/index.ts")\nexport const e = lib.a2\n',
    })
    const result = await run("check")
    expect(result.code).toBe(1)
    expect(result.out).toContain("app/r.cjs:1:24  dependency  app uses lib")
    expect(result.out).toContain("app/eq.ts:1:22  dependency  app uses lib")
  })

  it("counts the names it reads in door", async () => {
    repo = makeRepo({
      ...lib,
      "app/pack.yml": "dependencies: [lib]\n",
      "app/r.cjs": 'const { a1 } = require("../lib/index.ts")\nmodule.exports = a1\n',
      "app/eq.ts": 'import lib = require("../lib/index.ts")\nexport const e = lib.a2\n',
    })
    expect((await run("door", "lib")).out).toContain("used by nobody: 2: a3, a4")
  })
})
