import { afterEach, describe, expect, it } from "vitest"
import { runCli } from "./cli.ts"
import { app, makeRepo, type Repo } from "./fixture.ts"
import { loadWorkspace } from "./workspace.ts"

let repo: Repo
afterEach(() => repo.remove())

const kit = {
  "apps/web/src/kit/pack.yml": "layer: platform\npublic:\n  runtime: [index.ts]\n  testing: [testing/index.ts]\n",
  "apps/web/src/kit/index.ts":
    'export const button = "button"\nexport { type Theme, paint } from "./theme.js"\nexport * from "./sizes.js"\nexport const spare = 1\n',
  "apps/web/src/kit/theme.ts": "export type Theme = { ink: string }\nexport const paint = 1\n",
  "apps/web/src/kit/sizes.ts": "export const small = 1\nexport const large = 2\n",
  "apps/web/src/kit/testing/index.ts": "export const fakeTheme = {}\nexport const unusedFake = 1\n",
  "apps/web/src/editor/sizes.ts":
    'import * as kit from "../kit/index.js"\nexport const size = kit.small\nexport const label = "kit.large"\n',
  "apps/web/src/editor/sizes.test.ts":
    'import { large } from "../kit/index.js"\nimport { fakeTheme } from "../kit/testing/index.js"\nexport const seen = [large, fakeTheme]\n',
}

const run = async (...argv: string[]) => {
  repo = makeRepo({ ...app, ...kit })
  repo.link("apps/web/node_modules/@acme/core", "packages/core")
  const out: string[] = []
  const code = await runCli([...argv, "--root", repo.root], {
    out: (text) => out.push(text),
    err: (text) => out.push(text),
  })
  return { code, out: out.join("\n") }
}

describe("names files include leaves out", () => {
  it("never calls a name unused when a file outside include names it", async () => {
    const result = await run("door", "apps/web/src/kit")
    expect(result.out).toContain("used by nobody: 3: Theme, paint, spare")
    repo.write("scripts/report.mjs", "console.log(globalThis.kit.spare)\n")
    const out: string[] = []
    await runCli(["door", "apps/web/src/kit", "--root", repo.root], { out: (text) => out.push(text), err: (text) => out.push(text) })
    expect(out.join("\n")).toContain("used by nobody: 2: Theme, paint")
    expect(out.join("\n")).toContain("by files include leaves out: 1 names, via scripts/report.mjs")
  })
})

describe("references", () => {
  it("carry the names they read, every name for export *, and every value for a dynamic import", async () => {
    repo = makeRepo({ ...app, ...kit })
    const workspace = await loadWorkspace(repo.root)
    const names = (file: string, specifier: string) =>
      workspace.references.find((item) => item.file === file && item.specifier === specifier)?.names
    expect(names("apps/web/src/editor/sizes.ts", "../kit/index.js")).toEqual(["small"])
    expect(names("apps/web/src/editor/editor.ts", "../kit/index.js")).toEqual(["button"])
    expect(names("apps/web/src/kit/index.ts", "./theme.js")).toEqual(["Theme", "paint"])
    expect(names("apps/web/src/kit/index.ts", "./sizes.js")).toEqual(["*"])
    expect(names("apps/web/src/editor/editor.ts", "./lazy.js")).toEqual(["*value"])
  })

  it("carry the name a type written as import(...) reads, or every name when it reads none", async () => {
    repo = makeRepo({
      ...app,
      ...kit,
      "apps/web/src/editor/types.ts":
        'export type T = import("../kit/theme.js").Theme.ink\nexport type M = typeof import("../kit/sizes.js")\n',
    })
    const workspace = await loadWorkspace(repo.root)
    const found = (specifier: string) =>
      workspace.references.find((item) => item.file === "apps/web/src/editor/types.ts" && item.specifier === specifier)
    expect(found("../kit/theme.js")).toMatchObject({ line: 1, column: 24, typeOnly: true, names: ["Theme"] })
    expect(found("../kit/sizes.js")).toMatchObject({ line: 2, typeOnly: true, names: ["*"] })
  })
})

describe("door", () => {
  it("lists each interface's names and the ones only tests or nobody use", async () => {
    const result = await run("door", "apps/web/src/kit")
    expect(result.code).toBe(0)
    expect(result.out).toBe(
      [
        "# apps/web/src/kit door",
        "",
        "runtime: 6 names (1 types) in apps/web/src/kit/index.ts",
        "used by product code: 2",
        "used only by tests: 1: large",
        "used by nobody: 3: Theme, paint, spare",
        "names used per pack: apps/web/src/editor 3",
        "",
        "testing: 2 names (0 types) in apps/web/src/kit/testing/index.ts",
        "used by product code: 0",
        "used only by tests: 1",
        "used by nobody: 1: unusedFake",
        "names used per pack: apps/web/src/editor 1",
      ].join("\n"),
    )
  })

  it("gives each name its source, kind and users per pack with --json", async () => {
    const result = await run("door", "apps/web/src/kit", "--json")
    const parsed = JSON.parse(result.out) as { interfaces: { name: string; names: Record<string, unknown>[] }[] }
    const runtime = parsed.interfaces.find((face) => face.name === "runtime")?.names ?? []
    expect(runtime.find((item) => item.name === "small")).toEqual({
      name: "small",
      from: "apps/web/src/kit/sizes.ts",
      type: false,
      product: { "apps/web/src/editor": 1 },
      tests: {},
      namespace: [],
      use: "product",
    })
    expect(runtime.find((item) => item.name === "Theme")).toMatchObject({
      from: "apps/web/src/kit/theme.ts",
      type: true,
      use: "none",
    })
  })

  it("counts every value as used when a namespace escapes the scan or the module is imported dynamically, and every name when it is re-exported", async () => {
    repo = makeRepo({
      "packwerk.yml": 'include: ["**/*.ts"]\n',
      "package.json": JSON.stringify({ name: "app", type: "module" }),
      "lib/pack.yml": "public: [index.ts]\n",
      "lib/index.ts": "export const one = 1\nexport const two = 2\nexport type Shape = number\n",
      "app/pack.yml": "dependencies: [lib, lone]\n",
      "app/read.ts": 'import * as lib from "../lib/index.ts"\nexport const r = 1 as lib.Shape\nexport const s = lib.one\n',
      "lone/pack.yml": "public: [index.ts]\n",
      "lone/index.ts": "export const a = 1\nexport const b = 2\n",
    })
    const unused = async () => {
      const out: string[] = []
      await runCli(["door", "lib", "--root", repo.root], { out: (text) => out.push(text), err: (text) => out.push(text) })
      return out.join("\n").split("\n").find((text) => text.startsWith("used by nobody")) ?? ""
    }
    expect(await unused()).toBe("used by nobody: 1: two")
    const escapes = [
      'import * as lib from "../lib/index.ts"\nconst { one } = lib\nexport const e = one\n',
      'import * as lib from "../lib/index.ts"\nexport const e = lib["one"]\n',
      'import * as lib from "../lib/index.ts"\nconst keep = (m: object) => m\nexport const e = keep(lib)\n',
      'import * as lib from "../lib/index.ts"\nconst said = "lib — dùng 🎉"\nexport const e = [said, lib]\n',
      'import * as lib from "../lib/index.ts"\nexport const e: typeof lib = lib\n',
      'import * as lib from "../lib/index.ts"\nexport const e = { ...lib }\n',
      'export const e = async () => (await import("../lib/index.ts")).one\n',
    ]
    for (const text of escapes) {
      repo.write("app/read.ts", text)
      expect(await unused(), text).toBe("used by nobody: 1: Shape")
    }
    repo.write("app/read.ts", 'import * as lib from "../lib/index.ts"\nexport { lib }\n')
    expect(await unused()).toBe("used by nobody: 0")
    repo.write(
      "app/read.ts",
      'import * as lib from "../lib/index.ts"\n// lib is old\nexport const e = { lib: 1, said: `the lib ${"x"}` }\nconst f = (lib = 2) => 0\n',
    )
    expect(await unused()).toBe("used by nobody: 3: one, two, Shape")
    repo.write("app/read.ts", 'export type E = import("../lib/index.ts").Shape\nexport type F = typeof import("../lib/index.ts").one\n')
    expect(await unused()).toBe("used by nobody: 1: two")
    repo.write("app/read.ts", 'export type E = typeof import("../lib/index.ts")\n')
    expect(await unused()).toBe("used by nobody: 0")
  })

  it("checks a type written as import(...) like any other import", async () => {
    repo = makeRepo({
      "packwerk.yml": 'include: ["**/*.ts"]\n',
      "package.json": JSON.stringify({ name: "app", type: "module" }),
      "lib/pack.yml": "public: [index.ts]\n",
      "lib/index.ts": "export const a = 1\n",
      "lib/private.ts": "export type Secret = number\n",
      "app/pack.yml": "enforce_dependencies: true\n",
      "app/a.ts": 'export type A = import("../lib/private.ts").Secret\n',
    })
    const out: string[] = []
    const code = await runCli(["check", "--root", repo.root], { out: (text) => out.push(text), err: (text) => out.push(text) })
    expect(code).toBe(1)
    expect(out.join("\n")).toContain("app/a.ts:1:24  dependency")
    expect(out.join("\n")).toContain("app/a.ts:1:24  privacy")
  })

  it("flags an export * from a package it cannot read instead of counting it as one name", async () => {
    repo = makeRepo({
      "packwerk.yml": 'include: ["**/*.ts"]\n',
      "package.json": JSON.stringify({ name: "app", type: "module", dependencies: { big: "1" } }),
      "core/pack.yml": "public: [index.ts]\n",
      "core/index.ts": 'export const a = 1\nexport * from "big"\n',
      "node_modules/big/package.json": JSON.stringify({ name: "big", type: "module", exports: "./i.js" }),
      "node_modules/big/i.js": "export const b1 = 1, b2 = 2\n",
    })
    const out: string[] = []
    await runCli(["door", "core", "--root", repo.root], { out: (text) => out.push(text), err: (text) => out.push(text) })
    expect(out.join("\n")).toContain(
      "not counted: export * from big in core/index.ts, which ts-packwerk cannot read; its names are not in this door",
    )
  })

  it("refuses a folder that is not a pack", async () => {
    const result = await run("door", "apps/web/src/nowhere")
    expect(result.code).toBe(2)
    expect(result.out).toContain("no pack named apps/web/src/nowhere")
  })
})
