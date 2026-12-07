import { execFileSync } from "node:child_process"
import { mkdirSync, rmSync } from "node:fs"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { runCli } from "./cli.ts"
import { makeRepo, type Repo } from "./fixture.ts"

let repo: Repo
afterEach(() => repo.remove())

const files = {
  "packwerk.yml": 'include:\n  - "packages/*/src/**/*.ts"\ntests: true\n',
  "package.json": JSON.stringify({ name: "root", private: true }),
  "packages/core/package.json": JSON.stringify({ name: "@acme/core", exports: { ".": "./src/index.ts" } }),
  "packages/core/src/pack.yml": "{}\n",
  "packages/core/src/index.ts": 'export { add } from "./math.ts"\nexport type { Shape } from "./shape.ts"\n',
  "packages/core/src/math.ts": "export const add = (a: number, b: number) => a + b\n",
  "packages/core/src/shape.ts": "export type Shape = { side: number }\n",
  "packages/core/src/area.ts":
    'import type { Shape } from "./shape.ts"\nexport const area = (shape: Shape) => shape.side ** 2\n',
  "packages/core/src/words.json": '{ "hello": "hi" }\n',
  "packages/core/src/read-words.ts":
    'import { readFileSync } from "node:fs"\nexport const words = () => JSON.parse(readFileSync(new URL("./words.json", import.meta.url), "utf8"))\n',
  "packages/core/src/math.test.ts": 'import { add } from "./math.ts"\nadd(1, 2)\n',
  "packages/core/src/area.test.ts": 'import { area } from "./area.ts"\narea({ side: 1 })\n',
  "packages/core/src/read-words.test.ts": 'import { words } from "./read-words.ts"\nwords()\n',
  "packages/app/package.json": JSON.stringify({ name: "app", dependencies: { "@acme/core": "workspace:*" } }),
  "packages/app/src/pack.yml": "{}\n",
  "packages/app/src/total.ts": 'import { add } from "@acme/core"\nexport const total = (xs: number[]) => xs.reduce(add, 0)\n',
  "packages/app/src/total.test.ts": 'import { total } from "./total.ts"\ntotal([1])\n',
  "packages/app/src/plain.test.ts": "export const plain = 1\n",
  "tests/helper.ts": 'export { total } from "../packages/app/src/total.ts"\n',
  "tests/total-replay.test.ts": 'import { total } from "./helper.ts"\ntotal([2])\n',
  "README.md": "# repo\n",
}

const open = (extra: Record<string, string> = {}) => {
  repo = makeRepo({ ...files, ...extra })
  repo.link("packages/app/node_modules/@acme/core", "packages/core")
}

const run = async (...argv: string[]) => {
  const out: string[] = []
  const err: string[] = []
  const code = await runCli([...argv, "--root", repo.root], {
    out: (text) => out.push(text),
    err: (text) => err.push(text),
  })
  return { code, out: out.join("\n"), err: err.join("\n") }
}

const json = async (...argv: string[]) => {
  const result = await run(...argv, "--json")
  return { code: result.code, ...(JSON.parse(result.out) as { tests: string[]; cannotTell: unknown[] }) }
}

describe("tests", () => {
  it("lists every test a file reaches through imports, however many steps away, and no other", async () => {
    open()
    const result = await run("tests", "packages/core/src/math.ts")
    expect(result.code).toBe(0)
    expect(result.out).toBe(
      [
        "3 of 6 tests reach 1 changed file",
        "packages/app/src/total.test.ts",
        "packages/core/src/math.test.ts",
        "tests/total-replay.test.ts",
      ].join("\n"),
    )
  })

  it("lists a changed test file itself", async () => {
    open()
    expect((await json("tests", "packages/app/src/plain.test.ts")).tests).toEqual(["packages/app/src/plain.test.ts"])
  })

  it("skips type-only imports, which cannot fail a test at run time, and follows them with --types", async () => {
    open()
    expect((await json("tests", "packages/core/src/shape.ts")).tests).toEqual([])
    expect((await json("tests", "packages/core/src/shape.ts", "--types")).tests).toEqual([
      "packages/app/src/total.test.ts",
      "packages/core/src/area.test.ts",
      "tests/total-replay.test.ts",
    ])
  })

  it("names a file no checked file imports as cannot tell, with its pack, and exits 1", async () => {
    open()
    const result = await run("tests", "packages/core/src/words.json", "README.md")
    expect(result.code).toBe(1)
    expect(result.out).toBe(
      [
        "0 of 6 tests reach 2 changed files",
        "cannot tell 2 files; no test is known to reach it:",
        "  README.md  .",
        "  packages/core/src/words.json  packages/core/src",
        "rerun with --strict to take every test of its pack, or map it to its tests under test_inputs in packwerk.yml",
      ].join("\n"),
    )
  })

  it("takes every test of the owning pack with --strict", async () => {
    open()
    const result = await json("tests", "packages/core/src/words.json", "--strict")
    expect(result.code).toBe(0)
    expect(result.tests).toEqual([
      "packages/core/src/area.test.ts",
      "packages/core/src/math.test.ts",
      "packages/core/src/read-words.test.ts",
    ])
  })

  it("follows test_inputs from data files to the tests that read them", async () => {
    open({
      "packwerk.yml": `${files["packwerk.yml"]}test_inputs:\n  "packages/core/src/*.json": packages/core/src/read-words.ts\n`,
    })
    const result = await json("tests", "packages/core/src/words.json")
    expect(result).toMatchObject({ code: 0, tests: ["packages/core/src/read-words.test.ts"], cannotTell: [] })
  })

  it("follows test_inputs through a setup file a runner loads for every test", async () => {
    open({
      "packwerk.yml": `${files["packwerk.yml"]}test_inputs:\n  setup.ts: "packages/app/**/*.test.ts"\n`,
      "setup.ts": 'import { area } from "./packages/core/src/area.ts"\narea({ side: 2 })\n',
    })
    expect((await json("tests", "packages/core/src/area.ts")).tests).toEqual([
      "packages/app/src/plain.test.ts",
      "packages/app/src/total.test.ts",
      "packages/core/src/area.test.ts",
    ])
  })

  it("finds tests in dot folders and lets ** in test_inputs reach them, as vitest does", async () => {
    open({
      "packwerk.yml": `${files["packwerk.yml"]}test_inputs:\n  setup.ts: "**/*.test.ts"\n`,
      "setup.ts": "export const ready = true\n",
      ".agents/skill/tool.test.ts": 'import { add } from "../../packages/core/src/math.ts"\nadd(1, 1)\n',
    })
    expect((await json("tests", "packages/core/src/math.ts")).tests).toContain(".agents/skill/tool.test.ts")
    expect((await json("tests", "setup.ts")).tests).toHaveLength(7)
  })

  it("counts only the files test_files names as tests, less those a ! glob names", async () => {
    open({ "packwerk.yml": `${files["packwerk.yml"]}test_files: ["packages/**/*.test.ts", "!**/plain.test.ts"]\n` })
    expect((await run("tests", "packages/core/src/math.ts")).out).toBe(
      ["2 of 4 tests reach 1 changed file", "packages/app/src/total.test.ts", "packages/core/src/math.test.ts"].join(
        "\n",
      ),
    )
  })

  it("refuses a test_inputs entry that names no reader, as check does", async () => {
    open({ "packwerk.yml": `${files["packwerk.yml"]}test_inputs:\n  "*.json": 3\n` })
    expect(await run("tests", "README.md")).toMatchObject({ code: 2, err: expect.stringContaining("test_inputs.*.json") })
    expect(await run("check")).toMatchObject({ code: 2 })
  })

  it("prints the command lines to run them, split by --batch", async () => {
    open()
    const result = await run("tests", "packages/core/src/math.ts", "--run", "pnpm vitest run", "--batch", "2")
    expect(result.out).toBe(
      [
        "3 of 6 tests reach 1 changed file",
        "pnpm vitest run packages/app/src/total.test.ts packages/core/src/math.test.ts",
        "pnpm vitest run tests/total-replay.test.ts",
      ].join("\n"),
    )
  })

  it("refuses --batch without --run and a --batch that is not a count", async () => {
    open()
    expect(await run("tests", "README.md", "--batch", "2")).toMatchObject({ code: 2, err: expect.stringContaining("--run") })
    expect(await run("tests", "README.md", "--run", "x", "--batch", "0")).toMatchObject({ code: 2 })
  })

  it("names a deleted file nothing imports and still names a deleted data file", async () => {
    open()
    const result = await run("tests", "packages/core/src/gone.ts", "packages/core/src/gone.json")
    expect(JSON.parse((await run("tests", "packages/core/src/gone.ts", "packages/core/src/gone.json", "--json")).out)).toMatchObject({
      deleted: ["packages/core/src/gone.ts"],
      cannotTell: [{ file: "packages/core/src/gone.json", owner: "packages/core/src" }],
    })
    expect(result.out).not.toContain("left out")
    expect(result.out).toContain("run ts-packwerk check")
  })

  it("takes the tests that still import a deleted file, whatever extension the import names", async () => {
    open({
      "packages/core/src/old.ts": "export const old = 1\n",
      "packages/core/src/old.test.ts": 'import { old } from "./old.js"\nold\n',
      "packages/core/src/bare.test.ts": 'import { add } from "./math"\nadd(1, 1)\n',
    })
    rmSync(path.join(repo.root, "packages/core/src/math.ts"))
    rmSync(path.join(repo.root, "packages/core/src/old.ts"))
    const result = await json("tests", "packages/core/src/math.ts", "packages/core/src/old.ts")
    expect(result.tests).toEqual([
      "packages/app/src/total.test.ts",
      "packages/core/src/bare.test.ts",
      "packages/core/src/math.test.ts",
      "packages/core/src/old.test.ts",
      "tests/total-replay.test.ts",
    ])
    expect(result.cannotTell).toEqual([])
  })

  it("names a deleted file an alias may still import as cannot tell", async () => {
    open({
      "packages/core/src/gone.ts": "export const gone = 1\n",
      "packages/core/src/gone.test.ts": 'import { gone } from "#core/gone"\ngone\n',
    })
    rmSync(path.join(repo.root, "packages/core/src/gone.ts"))
    const result = await json("tests", "packages/core/src/gone.ts")
    expect(result).toMatchObject({ code: 1, cannotTell: [{ file: "packages/core/src/gone.ts" }] })
  })

  it("follows a file git saw renamed to its new path and says where it moved", async () => {
    open()
    const git = (...args: string[]) => execFileSync("git", ["-C", repo.root, ...args], { stdio: "pipe" })
    git("init", "-q", "-b", "main")
    git("add", ".")
    git("-c", "user.email=a@b", "-c", "user.name=a", "commit", "-qm", "start")
    mkdirSync(path.join(repo.root, "packages/core/src/model"))
    git("mv", "packages/core/src/math.ts", "packages/core/src/model/math.ts")
    repo.write("packages/core/src/index.ts", 'export { add } from "./model/math.ts"\nexport type { Shape } from "./shape.ts"\n')
    repo.write("packages/core/src/math.test.ts", 'import { add } from "./model/math.ts"\nadd(1, 2)\n')
    const result = await run("tests", "packages/core/src/math.ts")
    expect(result.code).toBe(0)
    expect(result.out).toContain("packages/core/src/math.ts moved to packages/core/src/model/math.ts")
    expect(result.out).toContain("packages/core/src/math.test.ts")
    expect(result.out).toContain("tests/total-replay.test.ts")
    expect(result.out).not.toContain("deleted")
  })

  it("names a file only an undeclared entry reaches as cannot tell, with the chain", async () => {
    open({
      "packages/core/src/boot.ts": "export const boot = 1\n",
      "packages/core/src/setup.ts": 'import { boot } from "./boot.ts"\nboot\n',
    })
    const result = await run("tests", "packages/core/src/boot.ts")
    expect(result.code).toBe(1)
    expect(result.out).toContain("packages/core/src/boot.ts")
    expect(result.out).toContain("packages/core/src/setup.ts")
    expect(result.out).toContain("test_inputs")
    const declared = `${files["packwerk.yml"]}test_inputs:\n  packages/core/src/setup.ts: "packages/core/**/*.test.ts"\n`
    repo.remove()
    open({ ...{ "packages/core/src/boot.ts": "export const boot = 1\n", "packages/core/src/setup.ts": 'import { boot } from "./boot.ts"\nboot\n' }, "packwerk.yml": declared })
    expect((await json("tests", "packages/core/src/boot.ts")).cannotTell).toEqual([])
  })

  it("counts require and vitest module calls as imports", async () => {
    open({
      "packages/core/src/c.ts": "export const c = 1\n",
      "packages/core/src/c.test.ts": 'test("c", async () => { await vi.importActual("./c.ts") })\n',
      "packages/core/src/d.ts": "export const d = 1\n",
      "packages/core/src/d.test.ts": 'vi.mock("./d.ts")\n',
      "packages/core/src/e.ts": "export const e = 1\n",
      "packages/core/src/e.test.ts": 'const e = require("./e.ts")\n',
    })
    for (const name of ["c", "d", "e"])
      expect((await json("tests", `packages/core/src/${name}.ts`)).tests).toEqual([`packages/core/src/${name}.test.ts`])
  })

  it("treats an inline type import as type-only only when every name is marked type", async () => {
    open({
      "packages/core/src/l.ts": "export type L = 1\nexport const l = 1\n",
      "packages/core/src/l.test.ts": 'import { type L } from "./l.ts"\nexport const x: L = 1\n',
      "packages/core/src/m.test.ts": 'import { type L, l } from "./l.ts"\nexport const x: L = l\n',
    })
    expect((await json("tests", "packages/core/src/l.ts")).tests).toEqual(["packages/core/src/m.test.ts"])
  })

  it("reads the files changed since --base", async () => {
    open()
    const git = (...args: string[]) => execFileSync("git", ["-C", repo.root, ...args], { stdio: "pipe" })
    git("init", "-q", "-b", "main")
    git("add", ".")
    git("-c", "user.email=a@b", "-c", "user.name=a", "commit", "-qm", "start")
    repo.write("packages/core/src/math.ts", "export const add = (a: number, b: number) => b + a\n")
    expect((await json("tests", "--base", "main")).tests).toEqual([
      "packages/app/src/total.test.ts",
      "packages/core/src/math.test.ts",
      "tests/total-replay.test.ts",
    ])
  })

  it("answers within 5 s on 2,000 source files and 600 tests", async () => {
    const many: Record<string, string> = { "packwerk.yml": files["packwerk.yml"] }
    for (let pack = 0; pack < 20; pack += 1) {
      many[`packages/p${String(pack)}/package.json`] = JSON.stringify({ name: `p${String(pack)}` })
      for (let at = 0; at < 100; at += 1) {
        const below = at === 0 ? "" : `import { v${String(at - 1)} } from "./f${String(at - 1)}.ts"\n`
        many[`packages/p${String(pack)}/src/f${String(at)}.ts`] = `${below}export const v${String(at)} = ${String(at)}\n`
        if (at % 3 === 0)
          many[`packages/p${String(pack)}/src/f${String(at)}.test.ts`] = `import { v${String(at)} } from "./f${String(at)}.ts"\nv${String(at)}\n`
      }
    }
    repo = makeRepo(many)
    const started = performance.now()
    const result = await json("tests", "packages/p0/src/f0.ts")
    expect(performance.now() - started).toBeLessThan(5000)
    expect(result.tests).toHaveLength(34)
  }, 60_000)
})
