import { readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { runCli } from "./cli.ts"
import { makeRepo, type Repo } from "./fixture.ts"
import { whereTo } from "./layout.ts"
import { compileTemplate } from "./template.ts"
import { openSetup } from "./workspace.ts"

let repo: Repo
afterEach(() => repo.remove())

const run = async (...argv: string[]) => {
  const out: string[] = []
  const code = await runCli([...argv, "--root", repo.root], {
    out: (text) => out.push(text),
    err: (text) => out.push(text),
  })
  return { code, out: out.join("\n") }
}

const shape = [
  "layout:",
  "  - src/*.ts",
  "  - src/blocks/<need>/<block>/block.ts",
  "  - src/blocks/<need>/<block>/block.test.ts",
  "  - src/blocks/<need>/<block>/sample.ts?",
  "  - src/blocks/<need>/list.ts",
  "  - package.json",
  "",
].join("\n")

const blocks = {
  "packwerk.yml": 'include: ["packages/*/src/**/*.ts"]\n',
  "packages/taste/pack.yml": shape,
  "packages/taste/package.json": "{}",
  "packages/taste/src/index.ts": "export const taste = 1\n",
  "packages/taste/src/blocks/chart/list.ts": "export const list = []\n",
  "packages/taste/src/blocks/chart/bar/block.ts": "export const bar = 1\n",
  "packages/taste/src/blocks/chart/bar/block.test.ts": "export const test = 1\n",
  "packages/taste/src/blocks/chart/bar/sample.ts": "export const sample = 1\n",
  "packages/theme/pack.yml": "layout:\n  - src/{tokens,colors}.ts\n  - src/<name>.css?\n",
  "packages/theme/src/tokens.ts": "export const tokens = 1\n",
}

describe("templates", () => {
  it("compiles literal text, globs, braces and placeholders to one RegExp", () => {
    repo = makeRepo({})
    const entry = compileTemplate("src/blocks/<need>/<block>/sample.ts?")
    expect(entry.optional).toBe(true)
    expect(entry.required).toBe(false)
    expect(entry.placeholders).toEqual(["need", "block"])
    expect(entry.regex.exec("src/blocks/chart/bar/sample.ts")?.groups).toEqual({ need: "chart", block: "bar" })
    expect(entry.regex.test("src/blocks/chart/bar.x/sample.ts")).toBe(false)
    expect(compileTemplate("src/**/*.{ts,tsx}").regex.test("src/a/b/c.tsx")).toBe(true)
    expect(compileTemplate("src/**/*.{ts,tsx}").regex.test("src/c.ts")).toBe(true)
    expect(compileTemplate("src/**/*.{ts,tsx}").required).toBe(false)
    expect(compileTemplate("package.json").required).toBe(true)
  })

  it("refuses a template it cannot read", async () => {
    repo = makeRepo({ ...blocks, "packages/theme/pack.yml": "layout:\n  - src/<na-me>.ts\n  - src/{a,b.ts\n  - src/a?.ts\n" })
    const result = await run("check")
    expect(result.code).toBe(2)
    expect(result.out).toContain("config  packages/theme/pack.yml layout src/<na-me>.ts: a placeholder is a name of letters, digits and _")
    expect(result.out).toContain("config  packages/theme/pack.yml layout src/{a,b.ts: { has no closing }")
    expect(result.out).toContain("config  packages/theme/pack.yml layout src/a?.ts: ? marks an entry optional and goes at its end")
  })

  it("refuses a placeholder inside {}", async () => {
    repo = makeRepo({ ...blocks, "packages/theme/pack.yml": "layout:\n  - src/{<name>,x}.ts\n" })
    const result = await run("check")
    expect(result.code).toBe(2)
    expect(result.out).toContain("config  packages/theme/pack.yml layout src/{<name>,x}.ts: a placeholder cannot sit inside {}")
  })
})

describe("layout rule", () => {
  it("passes files the layout admits and its required files present", async () => {
    repo = makeRepo(blocks)
    const result = await run("check")
    expect(result.out).toContain("0 new violations")
    expect(result.code).toBe(0)
  })

  it("fails a misplaced file and names where it could go", async () => {
    repo = makeRepo({ ...blocks, "packages/taste/src/blocks/chart/bar/helper.ts": "export const helper = 1\n" })
    const result = await run("check")
    expect(result.code).toBe(1)
    expect(result.out).toContain(
      "packages/taste/src/blocks/chart/bar/helper.ts  layout  packages/taste/src/blocks/chart/bar/helper.ts is not in packages/taste's layout; it could go packages/taste/src/helper.ts; run ts-packwerk where packages/taste/src/blocks/chart/bar/helper.ts",
    )
  })

  it("fails a required file missing beside the file that bound its placeholders", async () => {
    repo = makeRepo({ ...blocks, "packages/taste/src/blocks/chart/line/block.ts": "export const line = 1\n" })
    const result = await run("check")
    expect(result.code).toBe(1)
    expect(result.out).toContain(
      "packages/taste/src/blocks/chart/line/block.test.ts  layout  packages/taste/src/blocks/chart/line/block.test.ts is missing; packages/taste's layout needs it beside packages/taste/src/blocks/chart/line/block.ts; run ts-packwerk new packages/taste/src/blocks/chart/line",
    )
    expect(result.out).not.toContain("line/sample.ts")
    expect(result.out).toContain("1 new violations")
  })

  it("requires a file whose placeholders are a subset once any file binds them", async () => {
    repo = makeRepo({
      ...blocks,
      "packages/taste/src/blocks/story/quote/block.ts": "export const quote = 1\n",
      "packages/taste/src/blocks/story/quote/block.test.ts": "export const test = 1\n",
    })
    const result = await run("check")
    expect(result.out).toContain(
      "packages/taste/src/blocks/story/list.ts is missing; packages/taste's layout needs it beside packages/taste/src/blocks/story/quote/block.test.ts; run ts-packwerk new packages/taste/src/blocks/story",
    )
  })

  it("requires a plain entry and leaves a pack without layout alone", async () => {
    const { "packages/taste/package.json": _, ...rest } = blocks
    repo = makeRepo({ ...rest, "packages/free/pack.yml": "", "packages/free/anything.md": "" })
    const result = await run("check")
    expect(result.out).toContain("packages/taste/package.json is missing; packages/taste's layout needs it; run ts-packwerk new packages/taste")
    expect(result.out).not.toContain("packages/free")
  })

  it("leaves a nested pack's files to it", async () => {
    repo = makeRepo({
      ...blocks,
      "packages/taste/src/blocks/chart/bar/inner/pack.yml": "",
      "packages/taste/src/blocks/chart/bar/inner/odd.md": "",
    })
    expect((await run("check")).code).toBe(0)
  })

  it("records misplaced and missing files in pack_todo.yml", async () => {
    repo = makeRepo({
      ...blocks,
      "packages/taste/src/blocks/flat.json": "{}",
      "packages/taste/src/blocks/chart/line/block.ts": "export const line = 1\n",
    })
    expect((await run("update-todo", "--all")).code).toBe(0)
    const todo = readFileSync(path.join(repo.root, "packages/taste/pack_todo.yml"), "utf8")
    expect(todo).toContain("packages/taste/src/blocks/flat.json:\n    violations:\n      - layout")
    expect(todo).toContain("packages/taste/src/blocks/chart/line/block.test.ts:\n    violations:\n      - layout")
    expect((await run("check")).code).toBe(0)
  })
})

describe("folder_size rule", () => {
  const many = (folder: string, count: number) =>
    Object.fromEntries(Array.from({ length: count }, (_, at) => [`${folder}/f${String(at)}.ts`, ""]))

  it("fails a folder over its pack's max_files and never records it", async () => {
    repo = makeRepo({ ...blocks, "packages/theme/pack.yml": "max_files: 3\n", ...many("packages/theme/src", 4) })
    const result = await run("check")
    expect(result.code).toBe(1)
    expect(result.out).toContain(
      "packages/theme/src  folder_size  packages/theme/src holds 5 files, over its max_files of 3; move files into subfolders, or split the pack with ts-packwerk plan; to move one, run ts-packwerk move packages/theme/src/<file> packages/theme/src/<subfolder>/<file>",
    )
    expect((await run("update-todo", "--all")).code).toBe(1)
  })

  it("takes a map of folders, falls back to packwerk.yml's max_files, and notes a named folder under its limit", async () => {
    repo = makeRepo({
      ...blocks,
      "packwerk.yml": 'include: ["packages/*/src/**/*.ts"]\nmax_files: 2\n',
      "packages/theme/pack.yml": "max_files:\n  src: 10\n  .: 5\n",
      ...many("packages/theme/src", 4),
      ...many("loose", 3),
    })
    const result = await run("check")
    expect(result.out).not.toContain("packages/theme/src:0:0")
    expect(result.out).toContain("loose  folder_size  loose holds 3 files, over its max_files of 2")
    expect(result.out).toContain("packages/taste/src/blocks/chart/bar holds 3 files, over its max_files of 2")
    expect(result.out).toContain("note  2 budgets have room to drop; to see each one's headroom, run ts-packwerk health")
    const json = JSON.parse((await run("check", "--json")).out) as { notes: string[] }
    expect(json.notes).toEqual([
      "packages/theme holds 1 file under its max_files of 5; lower it to 1",
      "packages/theme/src holds 5 files under its max_files of 10; lower it to 5",
    ])
  })

  it("names a named folder's max_files with headroom, and following that advice passes", async () => {
    repo = makeRepo({
      "packwerk.yml": 'include: ["**/*.ts"]\nbudget_headroom: 0.1\n',
      "package.json": "{}",
      "kit/pack.yml": "max_files:\n  .: 2\n",
      "kit/a.ts": "",
      "kit/b.ts": "",
    })
    const over = await run("check")
    expect(over.code).toBe(1)
    expect(over.out).toContain("raise max_files to 4")
    expect(over.out).toContain("max_files . of 2 sits below its count of 3; set it to about 4, 10% above")
    const named = over.out.match(/raise max_files to (\d+)/)
    repo.write("kit/pack.yml", `max_files:\n  .: ${named?.[1] ?? ""}\n`)
    const again = await run("check")
    expect(again.code).toBe(0)
    expect(again.out).not.toContain("budget_drift")
    expect(again.out).not.toContain("folder_size")
  })

  it("does not drift a single max_files number that caps every folder", async () => {
    repo = makeRepo({
      "packwerk.yml": 'include: ["**/*.ts"]\nbudget_headroom: 0.1\n',
      "package.json": "{}",
      "kit/pack.yml": "max_files: 3\n",
      "kit/a.ts": "",
      "kit/b.ts": "",
    })
    const result = await run("check")
    expect(result.code).toBe(0)
    expect(result.out).not.toContain("budget_drift")
  })

  it("refuses a max_files that is not a whole number or a map of them", async () => {
    repo = makeRepo({ ...blocks, "packages/theme/pack.yml": "max_files:\n  src: many\n" })
    const result = await run("check")
    expect(result.code).toBe(2)
    expect(result.out).toContain("config  packages/theme/pack.yml max_files src must be a whole number")
  })

  it("refuses a max_files key that names no folder of the pack", async () => {
    repo = makeRepo({
      ...blocks,
      "packages/theme/pack.yml": "max_files:\n  src: 5\n  ./src/: 5\n  srcc: 5\n  ../taste: 5\n  sub: 5\n",
      "packages/theme/sub/pack.yml": "",
    })
    const result = await run("check")
    expect(result.code).toBe(2)
    expect(result.out.split("\n")).toEqual([
      "config  packages/theme/pack.yml max_files srcc names no folder of packages/theme; name a folder inside the pack, or . for the pack folder, then run ts-packwerk check",
      "config  packages/theme/pack.yml max_files ../taste names no folder of packages/theme; name a folder inside the pack, or . for the pack folder, then run ts-packwerk check",
      "config  packages/theme/pack.yml max_files sub names packages/theme/sub, which is its own pack; set max_files in packages/theme/sub/pack.yml, then run ts-packwerk check",
    ])
  })
})

describe("where", () => {
  it("answers the entry that admits a path", async () => {
    repo = makeRepo(blocks)
    const result = await run("where", "packages/taste/src/blocks/chart/bar/sample.ts")
    expect(result.out).toBe(
      "packages/taste/src/blocks/chart/bar/sample.ts: packages/taste, layout entry src/blocks/<need>/<block>/sample.ts?",
    )
    expect(result.code).toBe(0)
  })

  it("lists candidates for a file name, literal last pieces first, unfilled placeholders kept", async () => {
    repo = makeRepo(blocks)
    const result = await run("where", "sample.ts")
    expect(result.code).toBe(1)
    expect(result.out.split("\n")).toEqual([
      "sample.ts fits no layout as given; it could go:",
      "  packages/taste/src/blocks/<need>/<block>/sample.ts  (packages/taste, layout entry src/blocks/<need>/<block>/sample.ts?)",
      "  packages/taste/src/sample.ts  (packages/taste, layout entry src/*.ts)",
    ])
  })

  it("fills placeholders the file name binds and ranks the holding pack first", async () => {
    repo = makeRepo(blocks)
    const space = openSetup(repo.root)
    expect(whereTo(space, "packages/theme/src/blocks/x.css").candidates.map((item) => item.path)).toEqual([
      "packages/theme/src/x.css",
    ])
    expect(whereTo(space, "packages/theme/lib/tokens.ts").candidates.map((item) => item.path)).toEqual([
      "packages/theme/src/tokens.ts",
    ])
  })

  it("prints json and exits 2 without a path", async () => {
    repo = makeRepo(blocks)
    const result = await run("where", "packages/taste/src/index.ts", "--json")
    expect(JSON.parse(result.out)).toEqual({
      path: "packages/taste/src/index.ts",
      admitted: { pack: "packages/taste", entry: "src/*.ts" },
      candidates: [],
      home: null,
    })
    expect((await run("where")).code).toBe(2)
  })

  it("says a pack without layout takes any file", async () => {
    repo = makeRepo({ ...blocks, "packages/free/pack.yml": "" })
    const result = await run("where", "packages/free/x/y.md")
    expect(result.out).toBe("packages/free/x/y.md: packages/free, which declares no layout, so any file fits")
    expect(result.code).toBe(0)
  })
})

describe("where arguments", () => {
  it("treats a name that exists at the root as a path, so it gets its home line", async () => {
    repo = makeRepo({ ...blocks, "package.json": "{}" })
    const result = await run("where", "package.json")
    expect(result.out.split("\n")[0]).toBe(
      "package.json is in no pack; it sits at the repository root, which only a root pack.yml would hold",
    )
    expect(result.code).toBe(1)
  })

  it("makes an absolute path relative to the real root and turns backslashes into /", async () => {
    repo = makeRepo(blocks)
    const real = realpathSync(repo.root)
    const expected = "packages/taste/src/blocks/chart/bar/sample.ts: packages/taste, layout entry src/blocks/<need>/<block>/sample.ts?"
    expect((await run("where", path.join(real, "packages/taste/src/blocks/chart/bar/sample.ts"))).out).toBe(expected)
    expect((await run("where", path.join(real, "packages/taste/src/blocks/chart/new/sample.ts"))).out).toBe(
      expected.replace("/bar/", "/new/"),
    )
    expect((await run("where", "packages\\taste\\src\\blocks\\chart\\bar\\sample.ts")).out).toBe(expected)
  })

  it("refuses an empty argument, a folder and a path outside the root, in one line", async () => {
    repo = makeRepo(blocks)
    const outside = await run("where", path.join(path.dirname(repo.root), "elsewhere.ts"))
    expect(outside.code).toBe(2)
    expect(outside.out).toMatch(/^[^\n]+ is outside the repository root [^\n]+; give a path inside it, as in ts-packwerk where src\/x\.ts$/)
    const folder = await run("where", "packages/taste/src")
    expect(folder.code).toBe(2)
    expect(folder.out).toBe("packages/taste/src is a folder; where answers for a file, as in ts-packwerk where packages/taste/src/x.ts")
    const empty = await run("where", "")
    expect(empty.code).toBe(2)
    expect(empty.out).toBe("where needs a path or a file name, as in ts-packwerk where src/x.ts")
  })

  it("never suggests a path whose folders hold a glob", () => {
    repo = makeRepo({ "packages/taste/pack.yml": "layout:\n  - src/*/x.ts\n  - src/{a,b}/y.ts\n  - lib/**/x.ts\n" })
    const space = openSetup(repo.root)
    expect(whereTo(space, "packages/taste/x.ts").candidates.map((item) => item.path)).toEqual(["packages/taste/lib/x.ts"])
    expect(whereTo(space, "packages/taste/y.ts").candidates).toEqual([])
  })
})

describe("where ranking", () => {
  it("leaves another pack's catch-all patterns out of the answer for a path", () => {
    repo = makeRepo({
      "packages/taste/pack.yml": "layout:\n  - files/**\n  - src/*.ts\n  - src/<part>/part.css\n",
      "packages/theme/pack.yml": "layout:\n  - src/tokens.css\n",
    })
    const space = openSetup(repo.root)
    expect(whereTo(space, "packages/theme/src/colors.css").candidates).toEqual([])
    expect(whereTo(space, "packages/theme/src/part.css").candidates.map((item) => item.path)).toEqual([
      "packages/taste/src/<part>/part.css",
    ])
    expect(whereTo(space, "colors.css").candidates.map((item) => item.path)).toEqual(["packages/taste/files/colors.css"])
  })

  it("names a misplaced file after the unit folder it would become, before catch-all patterns", () => {
    repo = makeRepo({
      "packages/taste/pack.yml":
        "layout:\n  - src/*.ts\n  - src/blocks/by-need/*.ts\n  - src/blocks/<need>/<block>/block.ts\n  - src/blocks/<need>/<block>/block.test.ts\n  - src/blocks/<need>/<block>/sample.ts?\n",
    })
    const space = openSetup(repo.root)
    const paths = (file: string) => whereTo(space, file).candidates.map((item) => item.path)
    expect(paths("packages/taste/src/blocks/agenda.ts")).toEqual([
      "packages/taste/src/blocks/<need>/agenda/block.ts",
      "packages/taste/src/blocks/<need>/agenda/sample.ts",
      "packages/taste/src/blocks/by-need/agenda.ts",
      "packages/taste/src/agenda.ts",
    ])
    expect(paths("packages/taste/src/blocks/agenda.test.ts")[0]).toBe("packages/taste/src/blocks/<need>/agenda/block.test.ts")
  })

  it("breaks ties by the longer literal last piece, then by the folders the entry shares with the path", () => {
    repo = makeRepo({
      "packages/taste/pack.yml": "layout:\n  - files/**\n  - src/*\n  - src/blocks/by-need/*.ts\n  - src/*.ts\n",
    })
    const space = openSetup(repo.root)
    expect(whereTo(space, "packages/taste/src/blocks/agenda.ts").candidates.map((item) => item.path)).toEqual([
      "packages/taste/src/blocks/by-need/agenda.ts",
      "packages/taste/src/agenda.ts",
      "packages/taste/files/agenda.ts",
    ])
  })
})
