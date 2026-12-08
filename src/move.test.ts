import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, globSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { runCli } from "./cli.ts"
import { app, makeRepo, type Repo } from "./fixture.ts"

let repo: Repo
afterEach(() => repo.remove())

const git = (...args: string[]) => execFileSync("git", ["-C", repo.root, ...args], { encoding: "utf8" })

const openKit = {
  "apps/web/src/kit/pack.yml": "layer: platform\npublic: [index.ts, theme.ts]\nenforce_privacy: false\n",
  "apps/web/src/pack.yml": `${app["apps/web/src/pack.yml"]}enforce_privacy: false\n`,
}

const open = (extra: Record<string, string> = {}, tracked = true) => {
  repo = makeRepo({ ...app, ...openKit, ...extra })
  repo.link("apps/web/node_modules/@acme/core", "packages/core")
  if (!tracked) return
  git("init", "-q")
  git("add", ".")
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base")
}

const run = async (...argv: string[]) => {
  const out: string[] = []
  const code = await runCli([...argv, "--root", repo.root], {
    out: (text) => out.push(text),
    err: (text) => out.push(text),
  })
  return { code, out: out.join("\n") }
}

const read = (file: string) => readFileSync(path.join(repo.root, file), "utf8")

const tree = () =>
  Object.fromEntries(
    globSync("**/*", { cwd: repo.root, exclude: (entry) => path.basename(entry) === ".git" })
      .filter((file) => statSync(path.join(repo.root, file)).isFile())
      .sort()
      .map((file) => [file, read(file)]),
  )

const refuses = async (argv: string[], message: string) => {
  const before = tree()
  const result = await run(...argv)
  expect(result.code).toBe(2)
  expect(result.out).toContain(message)
  expect(result.out.split("\n")).toHaveLength(1)
  expect(tree()).toEqual(before)
}

const writeMap = (map: object) => {
  repo.write("move.json", JSON.stringify(map))
  return path.join(repo.root, "move.json")
}

const lazy = {
  "apps/web/src/editor/lazy.test.ts": [
    'import { vi } from "vitest"',
    'import { lazy } from "./lazy.js"',
    'vi.mock("./lazy.js")',
    'vi.doMock("../kit/index.js", () => ({}))',
    'const actual = await vi.importActual<typeof import("./lazy.js")>("./lazy.js")',
    "export const both = [lazy, actual]",
    "",
  ].join("\n"),
  "apps/web/src/main.ts": [
    'import { Editor } from "@/editor/index.js"',
    'import { core } from "@acme/core"',
    'export { lazy } from "@/editor/lazy.js"',
    'export const icon = new URL("./editor/lazy.ts", import.meta.url)',
    'export const pages = import.meta.glob("./editor/*.ts")',
    'export const later = () => import("./editor/lazy")',
    "export const main = [Editor, core]",
    "",
  ].join("\n"),
}

describe("move", () => {
  it("records each moved file of a map as a git rename, many into one folder and one renamed", async () => {
    open(lazy)
    const map = writeMap({
      files: {
        "apps/web/src/editor/lazy.ts": "apps/web/src/kit/lazy.ts",
        "apps/web/src/editor/editor.ts": "apps/web/src/kit/editor.ts",
        "apps/web/src/main.ts": "apps/web/src/start.ts",
      },
      folders: {},
    })
    const result = await run("move", "--map", map)
    expect(result.code).toBe(0)
    expect(git("status", "--short").split("\n").filter((line) => line.startsWith("R")).map((line) => line.slice(3)).sort()).toEqual([
      "apps/web/src/editor/editor.ts -> apps/web/src/kit/editor.ts",
      "apps/web/src/editor/lazy.test.ts -> apps/web/src/kit/lazy.test.ts",
      "apps/web/src/editor/lazy.ts -> apps/web/src/kit/lazy.ts",
      "apps/web/src/main.ts -> apps/web/src/start.ts",
    ])
  })

  it("moves a file and its test, and rewrites every reference to them", async () => {
    open(lazy)
    const result = await run("move", "apps/web/src/editor/lazy.ts", "apps/web/src/kit/lazy/load.ts")
    expect(result.code).toBe(0)
    expect(result.out).toContain("moved 2 files and 0 folders")
    expect(existsSync(path.join(repo.root, "apps/web/src/editor/lazy.ts"))).toBe(false)
    expect(git("status", "--short")).toContain("apps/web/src/editor/lazy.test.ts -> apps/web/src/kit/lazy/load.test.ts")
    expect(read("apps/web/src/kit/lazy/load.test.ts")).toBe(
      [
        'import { vi } from "vitest"',
        'import { lazy } from "./load.js"',
        'vi.mock("./load.js")',
        'vi.doMock("../index.js", () => ({}))',
        'const actual = await vi.importActual<typeof import("./load.js")>("./load.js")',
        "export const both = [lazy, actual]",
        "",
      ].join("\n"),
    )
    const main = read("apps/web/src/main.ts")
    expect(main).toContain('export { lazy } from "@/kit/lazy/load.js"')
    expect(main).toContain('new URL("./kit/lazy/load.ts", import.meta.url)')
    expect(main).toContain('import("./kit/lazy/load")')
    expect(main).toContain('import.meta.glob("./editor/*.ts")')
    expect(read("apps/web/src/editor/editor.ts")).toContain('import("../kit/lazy/load.js")')
  })

  it("prints every edit on a dry run and writes nothing", async () => {
    open(lazy)
    const result = await run("move", "apps/web/src/editor/lazy.ts", "apps/web/src/kit/load.ts", "--dry-run")
    expect(result.out).toContain("move  apps/web/src/editor/lazy.ts -> apps/web/src/kit/load.ts")
    expect(result.out).toContain('apps/web/src/main.ts:3  "@/editor/lazy.js" -> "@/kit/load.js"')
    expect(result.out).toContain("would move 2 files")
    expect(git("status", "--short")).toBe("")
  })

  it("moves a folder from a map, rewriting the moved files' own imports", async () => {
    open()
    const map = writeMap({ folders: { "apps/web/src/editor": "apps/web/src/features/editor" } })
    expect((await run("move", "--map", map)).out).toContain("moved 0 files and 1 folder")
    expect(read("apps/web/src/features/editor/editor.ts")).toContain('from "../../kit/index.js"')
    expect(read("apps/web/src/main.ts")).toContain('from "@/features/editor/index.js"')
  })

  it("changes nothing on a second run, and says so", async () => {
    open(lazy)
    const map = writeMap({ files: { "apps/web/src/editor/lazy.ts": "apps/web/src/kit/load.ts" } })
    await run("move", "--map", map)
    const before = git("status", "--short")
    const again = await run("move", "--map", map)
    expect(again.code).toBe(0)
    expect(again.out).toContain("nothing to move; every reference already names the new paths")
    expect(git("status", "--short")).toBe(before)
  })

  it("repairs a branch written before the move", async () => {
    open(lazy)
    const map = writeMap({
      files: { "apps/web/src/editor/lazy.ts": "apps/web/src/base/load.ts" },
      folders: { "apps/web/src/kit": "apps/web/src/base" },
    })
    await run("move", "--map", map)
    expect(read("apps/web/src/editor/pack.yml")).toContain("dependencies: [apps/web/src/base]")
    repo.write(
      "apps/web/src/editor/late.ts",
      'import { lazy } from "./lazy.js"\nimport { button } from "@/kit/index.js"\nexport const late = [lazy, button]\n',
    )
    const repair = await run("move", "--map", map)
    expect(repair.out).toContain("nothing to move; repaired 2 references")
    expect(read("apps/web/src/editor/late.ts")).toBe(
      'import { lazy } from "../base/load.js"\nimport { button } from "@/base/index.js"\nexport const late = [lazy, button]\n',
    )
  })

  it("rewrites cited paths and lists what it leaves behind", async () => {
    open({
      "packwerk.yml": `${app["packwerk.yml"]}cited: ["specs/*.json"]\n`,
      "specs/covers.json": '{ "files": ["apps/web/src/editor/lazy.ts", "apps/web/src/editor/lazy.tsx"] }\n',
      "docs/notes.md": "Read apps/web/src/editor/lazy.ts first.\n",
      "scripts/list.mjs": 'export const skip = ["lazy.ts", "other.ts"]\n',
      "tools/paths.txt": "web/dist/editor/lazy.js\n",
      "tools/other.txt": "packages/core/src/lazy.ts and packages/core/dist/editor/lazy.js\n",
    })
    const result = await run("move", "apps/web/src/editor/lazy.ts", "apps/web/src/kit/load.ts")
    expect(read("specs/covers.json")).toBe(
      '{ "files": ["apps/web/src/kit/load.ts", "apps/web/src/editor/lazy.tsx"] }\n',
    )
    expect(result.out).toContain("rewrote 1 reference and 1 cited path in 2 files")
    expect(result.out).toContain("docs/notes.md:1  old path apps/web/src/editor/lazy.ts")
    expect(result.out).toContain("scripts/list.mjs:1  file name lazy.ts")
    expect(result.out).toContain("tools/paths.txt:1  built path dist/editor/lazy.js")
    expect(result.out).not.toContain("specs/covers.json")
    expect(result.out).not.toContain("tools/other.txt")
  })

  it("refuses two sources moving to one path before it writes a byte", async () => {
    open({ "apps/web/src/editor/other.ts": "export const other = 1\n" })
    const map = writeMap({
      files: {
        "apps/web/src/editor/lazy.ts": "apps/web/src/kit/one.ts",
        "apps/web/src/editor/other.ts": "apps/web/src/kit/one.ts",
      },
    })
    await refuses(["move", "--map", map], "both move to apps/web/src/kit/one.ts")
  })

  it("refuses two sources moving to one path outside git", async () => {
    open({ "apps/web/src/editor/other.ts": "export const other = 1\n" }, false)
    const map = writeMap({
      files: {
        "apps/web/src/editor/lazy.ts": "apps/web/src/kit/one.ts",
        "apps/web/src/editor/other.ts": "apps/web/src/kit/one.ts",
      },
    })
    await refuses(["move", "--map", map], "both move to apps/web/src/kit/one.ts")
  })

  it("refuses a file moving onto a folder and names the full path to use", async () => {
    open()
    await refuses(
      ["move", "apps/web/src/editor/lazy.ts", "apps/web/src/kit"],
      "apps/web/src/kit is a folder; name the file's new path, such as apps/web/src/kit/lazy.ts",
    )
  })

  it("moves a file inside a moved folder out first, so the folder can follow", async () => {
    open()
    const map = writeMap({
      folders: { "apps/web/src/kit": "apps/web/src/base" },
      files: { "apps/web/src/kit/theme.ts": "apps/web/src/look/theme.ts" },
    })
    const result = await run("move", "--map", map)
    expect(result.code).toBe(0)
    expect(read("apps/web/src/look/theme.ts")).toContain("Theme")
    expect(read("apps/web/src/base/index.ts")).toContain("button")
    expect(read("apps/web/src/editor/editor.ts")).toContain('from "../look/theme.js"')
    expect(read("apps/web/src/editor/editor.ts")).toContain('from "../base/index.js"')
    expect((await run("move", "--map", map)).out).toContain("nothing to move")
  })

  it("refuses a file that lands inside a folder the same map moves away", async () => {
    open()
    const map = writeMap({
      folders: { "apps/web/src/kit": "apps/web/src/base" },
      files: { "apps/web/src/editor/lazy.ts": "apps/web/src/kit/lazy.ts" },
    })
    await refuses(["move", "--map", map], "apps/web/src/kit/lazy.ts lies inside apps/web/src/kit")
  })

  it("spells out both runs for a file that leaves a moved folder for a place inside its new one, and the runs work", async () => {
    open()
    const map = writeMap({
      folders: { "apps/web/src/kit": "apps/web/src/base" },
      files: { "apps/web/src/kit/theme.ts": "apps/web/src/base/look/theme.ts" },
    })
    await refuses(
      ["move", "--map", map],
      "apps/web/src/kit/theme.ts leaves apps/web/src/kit for a path inside apps/web/src/base, where that folder moves; one run cannot do both, so run two: first this map without the apps/web/src/kit/theme.ts entry, then ts-packwerk move apps/web/src/base/theme.ts apps/web/src/base/look/theme.ts",
    )
    expect((await run("move", "--map", writeMap({ folders: { "apps/web/src/kit": "apps/web/src/base" } }))).code).toBe(0)
    expect((await run("move", "apps/web/src/base/theme.ts", "apps/web/src/base/look/theme.ts")).code).toBe(0)
    expect(read("apps/web/src/editor/editor.ts")).toContain('from "../base/look/theme.js"')
  })

  it("spells out both runs for a file that moves onto a path another entry leaves", async () => {
    open()
    const map = writeMap({
      files: {
        "apps/web/src/editor/lazy.ts": "apps/web/src/editor/editor.ts",
        "apps/web/src/editor/editor.ts": "apps/web/src/kit/editor.ts",
      },
    })
    await refuses(
      ["move", "--map", map],
      "apps/web/src/editor/lazy.ts moves to apps/web/src/editor/editor.ts, which moves on to apps/web/src/kit/editor.ts; one run cannot do both, so run two: first this map without the apps/web/src/editor/lazy.ts entry, then ts-packwerk move apps/web/src/editor/lazy.ts apps/web/src/editor/editor.ts",
    )
  })

  it("says two paths trade places and gives the three runs, which work", async () => {
    open()
    const files = { "apps/web/src/kit/theme.ts": "apps/web/src/kit/index.ts", "apps/web/src/kit/index.ts": "apps/web/src/kit/theme.ts" }
    await refuses(
      ["move", "--map", writeMap({ files })],
      "apps/web/src/kit/theme.ts and apps/web/src/kit/index.ts trade places, which one run cannot do; run three: first ts-packwerk move apps/web/src/kit/index.ts apps/web/src/kit/index-swap.ts, then this map without the apps/web/src/kit/index.ts entry, then ts-packwerk move apps/web/src/kit/index-swap.ts apps/web/src/kit/theme.ts",
    )
    await refuses(
      ["move", "--map", writeMap({ folders: { "apps/web/src/kit": "apps/web/src/editor", "apps/web/src/editor": "apps/web/src/kit" } })],
      "apps/web/src/kit and apps/web/src/editor trade places, which one run cannot do; run three: first ts-packwerk move apps/web/src/editor apps/web/src/editor-swap,",
    )
    expect((await run("move", "apps/web/src/kit/index.ts", "apps/web/src/kit/index-swap.ts")).code).toBe(0)
    expect((await run("move", "--map", writeMap({ files: { "apps/web/src/kit/theme.ts": "apps/web/src/kit/index.ts" } }))).code).toBe(0)
    expect((await run("move", "apps/web/src/kit/index-swap.ts", "apps/web/src/kit/theme.ts")).code).toBe(0)
    expect(read("apps/web/src/kit/index.ts")).toContain("Theme")
    expect(read("apps/web/src/editor/editor.ts")).toContain('import type { Theme } from "../kit/index.js"')
  })

  it("moves a file git does not track with a plain rename", async () => {
    open()
    repo.write("apps/web/src/editor/draft.ts", "export const draft = 1\n")
    repo.write("apps/web/src/editor/uses.ts", 'import { draft } from "./draft.js"\nexport const uses = draft\n')
    const result = await run("move", "apps/web/src/editor/draft.ts", "apps/web/src/kit/draft.ts")
    expect(result.code).toBe(0)
    expect(read("apps/web/src/kit/draft.ts")).toBe("export const draft = 1\n")
    expect(read("apps/web/src/editor/uses.ts")).toContain('from "../kit/draft.js"')
  })

  it("rewrites the paths a pack.yml, package.json and tsconfig.json hold relative to their folder", async () => {
    open({
      "packages/core/pack.yml": "public: [src/index.ts]\nunits: [src/parts/*]\n",
      "packages/core/package.json": JSON.stringify({
        name: "@acme/core",
        type: "module",
        exports: { ".": "./src/index.ts", "./dist": "./dist/index.js" },
      }),
      "packages/core/tsconfig.json": JSON.stringify({ include: ["src", "src/**/*.ts"], compilerOptions: { outDir: "dist" } }),
    })
    const result = await run("move", "packages/core/src", "packages/core/lib")
    expect(result.code).toBe(0)
    expect(read("packages/core/pack.yml")).toBe("public: [lib/index.ts]\nunits: [lib/parts/*]\n")
    expect(JSON.parse(read("packages/core/package.json")).exports).toEqual({
      ".": "./lib/index.ts",
      "./dist": "./dist/index.js",
    })
    expect(JSON.parse(read("packages/core/tsconfig.json"))).toEqual({
      include: ["lib", "lib/**/*.ts"],
      compilerOptions: { outDir: "dist" },
    })
    expect((await run("move", "packages/core/src", "packages/core/lib")).out).toContain("nothing to move; every")
  })

  it("lists a pack whose default public file the move takes away", async () => {
    open({ "packages/core/pack.yml": "layer: platform\n" })
    const result = await run("move", "packages/core/src", "packages/core/lib")
    expect(result.out).toContain(
      "packages/core/pack.yml:1  its default public file src/index.ts moves to lib/index.ts; add public: [lib/index.ts]",
    )
  })

  it("keeps a moved folder's own relative paths that point outside it", async () => {
    open({ "packages/core/tsconfig.json": JSON.stringify({ extends: "../../tsconfig.base.json" }), "tsconfig.base.json": "{}" })
    await run("move", "packages/core", "packages/kernel/core")
    expect(JSON.parse(read("packages/kernel/core/tsconfig.json"))).toEqual({ extends: "../../../tsconfig.base.json" })
  })

  it("takes along only the file's own tests, not a file that shares its first letters", async () => {
    open({
      "apps/web/src/editor/lazy.test.ts": 'import "./lazy.js"\n',
      "apps/web/src/editor/lazy.spec.tsx": 'import "./lazy.js"\n',
      "apps/web/src/editor/lazy.deck.ts": "export const deck = 1\n",
      "apps/web/src/editor/lazy.deck.test.ts": 'import "./lazy.deck.js"\n',
    })
    const result = await run("move", "apps/web/src/editor/lazy.ts", "apps/web/src/kit/lazy.ts", "--dry-run")
    expect(result.out).toContain("move  apps/web/src/editor/lazy.test.ts -> apps/web/src/kit/lazy.test.ts")
    expect(result.out).toContain("move  apps/web/src/editor/lazy.spec.tsx -> apps/web/src/kit/lazy.spec.tsx")
    expect(result.out).not.toContain("lazy.deck.test.ts ->")
    expect(result.out).toContain("would move 3 files")
  })

  it("lists a file that names many moved paths once, with a count", async () => {
    const many = Object.fromEntries(
      ["a", "b", "c", "d"].map((name) => [`apps/web/src/editor/${name}.ts`, `export const ${name} = 1\n`]),
    )
    open({
      ...many,
      "tests/unit-seconds.json": `${JSON.stringify(Object.fromEntries(Object.keys(many).map((file) => [file, 1])), null, 2)}\n`,
      "docs/one.md": "See apps/web/src/editor/a.ts.\n",
    })
    const map = writeMap({
      files: Object.fromEntries(Object.keys(many).map((file) => [file, file.replace("/editor/", "/kit/")])),
    })
    const result = await run("move", "--map", map, "--dry-run")
    const listed = result.out.split("\n").filter((entry) => entry.startsWith("  ") && !entry.includes("move.json"))
    expect(listed).toEqual([
      "  docs/one.md:1  old path apps/web/src/editor/a.ts  See apps/web/src/editor/a.ts.",
      '  tests/unit-seconds.json  4 lines, the first at line 2: old path apps/web/src/editor/a.ts  "apps/web/src/editor/a.ts": 1,',
    ])
  })

  const stops = [
    {
      how: "git holds its index",
      block: () => writeFileSync(path.join(repo.root, ".git/index.lock"), ""),
      free: () => rmSync(path.join(repo.root, ".git/index.lock")),
    },
    ...(process.platform === "win32"
      ? []
      : [
          {
            how: "a folder is read-only, which Windows folders cannot be",
            block: () => chmodSync(path.join(repo.root, "apps/web/src/kit"), 0o555),
            free: () => chmodSync(path.join(repo.root, "apps/web/src/kit"), 0o755),
          },
        ]),
  ]
  for (const { how, block, free } of stops) {
    it(`stops with one line when a move fails partway because ${how}, and a rerun finishes the job`, async () => {
      const map = {
        files: {
          "apps/web/src/editor/lazy.ts": "apps/web/src/look/lazy.ts",
          "apps/web/src/kit/theme.ts": "apps/web/src/look/theme.ts",
        },
      }
      open()
      await run("move", "--map", writeMap(map))
      const clean = tree()
      repo.remove()
      open()
      const before = tree()
      block()
      const stopped = await run("move", "--map", writeMap(map))
      free()
      expect(stopped.code).toBe(2)
      expect(stopped.out.split("\n")).toEqual([
        "move  apps/web/src/editor/editor.ts:2 would import apps/web/src (layer app), above apps/web/src/editor (layer feature); leave apps/web/src/kit/theme.ts in apps/web/src/kit",
        expect.stringContaining("run the same command again to finish"),
      ])
      expect(tree()).not.toEqual({ ...before, "move.json": JSON.stringify(map) })
      expect((await run("move", "--map", writeMap(map))).code).toBe(0)
      expect(tree()).toEqual(clean)
    })
  }

  it("refuses a map whose paths are both missing or both present", async () => {
    open()
    expect((await run("move", "apps/web/src/nope.ts", "apps/web/src/also.ts")).out).toContain(
      "neither apps/web/src/nope.ts nor apps/web/src/also.ts exists",
    )
    const both = await run("move", "apps/web/src/kit/index.ts", "apps/web/src/kit/theme.ts")
    expect(both.code).toBe(2)
    expect(both.out).toContain("both exist")
  })
})
