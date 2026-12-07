import { afterEach, describe, expect, it } from "vitest"
import { runCli } from "./cli.ts"
import { app, makeRepo, type Repo } from "./fixture.ts"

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

const kit = (extra: Record<string, string> = {}) => {
  repo = makeRepo({
    ...app,
    "apps/web/src/kit/pack.yml":
      'layer: platform\npublic: [index.ts, theme.ts]\nmax_public_names: 4\nlayout: [index.ts, theme.ts, "parts/<part>/{part.ts, part.test.ts}"]\nmax_files: 8\nvisible_to: [apps/web/src/editor]\n',
    "apps/web/src/kit/index.ts": 'export const button = "button"\nexport const spare = 1\n',
    "apps/web/src/kit/parts/dot/part.ts": "export const dot = 1\n",
    "apps/web/src/kit/parts/dot/part.test.ts": 'import { dot } from "./part.js"\nexport const seen = dot\n',
    ...extra,
  })
  repo.link("apps/web/node_modules/@acme/core", "packages/core")
}

describe("context", () => {
  it("gives what a pack is, its door, layout, budgets, todos, loop, tests and the commands that act on it", async () => {
    kit()
    const result = await run("context", "apps/web/src/kit")
    expect(result.code).toBe(0)
    expect(result.out.split("\n")).toEqual([
      "# apps/web/src/kit",
      "layer: platform",
      "enforces: dependencies, privacy, layers",
      "size: 5 files, 4 non-test lines, 3 public names, depth 1.3",
      "dependencies: none",
      "who may use it: apps/web/src/editor (visible_to); folder privacy off",
      "used by: apps/web/src/editor (2)",
      "door: 3 names in apps/web/src/kit/index.ts, apps/web/src/kit/theme.ts",
      "  used by product code, with how many packs use each: button 1, Theme 1",
      "  used only by tests: none",
      "  used by nobody: spare",
      "layout:",
      "  index.ts",
      "  theme.ts",
      "  parts/<part>/{part.ts, part.test.ts}",
      "max_files: 8 in each folder",
      "budgets: max_public_names 1 left, max_files 5 left",
      "open todos: none",
      "loop: none",
      "tests: 1 file in parts/dot (1)",
      "commands:",
      "  ts-packwerk where <path>                                where a file of this pack goes",
      "  ts-packwerk new <unit folder>                           create a unit its layout declares",
      "  ts-packwerk generate --adopt apps/web/src/kit/index.ts  let generate write its door from pack.yml",
      "  ts-packwerk door apps/web/src/kit                       every public name and who uses it",
      "  ts-packwerk shrink apps/web/src/kit                     remove the public names nobody uses",
      "  ts-packwerk tests <changed file>                        the tests a change can break",
      "  ts-packwerk check                                       every rule, each failure with the command that fixes it",
    ])
  })

  it("counts open todos by rule and names the loop the pack is in", async () => {
    kit({
      "apps/web/src/kit/theme.ts": 'import { Editor } from "../editor/index.js"\nexport type Theme = { ink: string }\nexport const seen = Editor\n',
      "apps/web/src/kit/pack_todo.yml":
        "apps/web/src/editor:\n  apps/web/src/editor/index.ts:\n    violations: [dependency, layer]\n    files: [apps/web/src/kit/theme.ts]\n",
    })
    const result = await run("context", "apps/web/src/kit")
    expect(result.out).toContain("open todos: 2: dependency 1, layer 1")
    expect(result.out).toContain("loop: apps/web/src/editor, apps/web/src/kit (2 packs)")
  })

  it("caps the answer at 200 lines, says what it left out and the command that shows it, and --full lifts the cap", async () => {
    const names = Array.from({ length: 600 }, (_, index) => `aLongPublicNameThatFillsMostOfTheLineNumber${String(index).padStart(3, "0")}`)
    kit({ "apps/web/src/kit/index.ts": names.map((name) => `export const ${name} = 1\n`).join("") })
    const capped = (await run("context", "apps/web/src/kit")).out.split("\n")
    expect(capped.length).toBeLessThanOrEqual(200)
    expect(capped.at(-1)).toBe("  ts-packwerk check                                       every rule, each failure with the command that fixes it")
    const cut = capped.find((line) => line.includes("more names"))
    expect(cut).toMatch(
      /^ {2}\.\.\. and \d+ more names; run ts-packwerk context apps\/web\/src\/kit --full, or ts-packwerk door apps\/web\/src\/kit$/,
    )
    const full = await run("context", "apps/web/src/kit", "--full")
    expect(full.out.split("\n").length).toBeGreaterThan(200)
    for (const name of names) expect(full.out).toContain(name)
    expect(full.out).not.toContain("more names")
  })

  it("gives everything in --json", async () => {
    kit()
    const parsed = JSON.parse((await run("context", "apps/web/src/kit", "--json")).out) as Record<string, unknown>
    expect(parsed).toMatchObject({
      pack: "apps/web/src/kit",
      layer: "platform",
      dependencies: [],
      visibleTo: ["apps/web/src/editor"],
      folderPrivacy: false,
      usedBy: { "apps/web/src/editor": 2 },
      layout: ["index.ts", "theme.ts", "parts/<part>/{part.ts, part.test.ts}"],
      maxFiles: 8,
      budgets: [
        { budget: "max_public_names", limit: 4, count: 3, left: 1 },
        { budget: "max_files", limit: 8, count: 3, left: 5 },
      ],
      todos: {},
      loop: null,
      tests: { "parts/dot": 1 },
    })
    expect((parsed.door as { names: unknown[] }[])[0]?.names).toContainEqual({ name: "button", packs: 1, use: "product" })
  })

  it("names the packs when the pack does not exist", async () => {
    kit()
    const result = await run("context", "apps/web/src/nope")
    expect(result.code).toBe(2)
    expect(result.out).toMatch(/^no pack named apps\/web\/src\/nope; name one of these packs: apps\/web\/src, /)
  })
  it("names each nested pack with its size and command, the parent's own files, and generate for a declared door", async () => {
    kit({
      "apps/web/src/kit/pack.yml": "layer: platform\npublic: [index.ts]\ndoor:\n  index.ts:\n    parts/dot/part.ts: [dot]\n",
      "apps/web/src/kit/index.ts": 'export { dot } from "./parts/dot/part.ts"\n',
      "apps/web/src/kit/inner/pack.yml": "layer: platform\npublic: [index.ts]\n",
      "apps/web/src/kit/inner/index.ts": "export const one = 1\nexport const two = 2\n",
      "apps/web/src/kit/inner/more.ts": "export const more = 1\n",
    })
    const lines = (await run("context", "apps/web/src/kit")).out.split("\n")
    expect(lines).toContain("nested packs: 1; the pack keeps 5 files of its own")
    expect(lines).toContain("  apps/web/src/kit/inner: 3 files, 2 public names; run ts-packwerk context apps/web/src/kit/inner")
    expect(lines.some((line) => line.startsWith("  ts-packwerk generate apps/web/src/kit "))).toBe(true)
    expect(lines.some((line) => line.includes("--adopt"))).toBe(false)
  })
})
