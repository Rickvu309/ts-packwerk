import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { app, makeRepo, type Repo } from "./fixture.ts"
import { tableUsesIn } from "./tables.ts"
import { findings } from "./rules.ts"
import { loadWorkspace, packOf, type Workspace } from "./workspace.ts"

let repo: Repo
afterEach(() => repo.remove())

const open = async (extra: Record<string, string> = {}) => {
  repo = makeRepo({ ...app, ...extra })
  repo.link("apps/web/node_modules/@acme/core", "packages/core")
  return loadWorkspace(repo.root)
}

const reference = (workspace: Awaited<ReturnType<typeof open>>, file: string, specifier: string) =>
  workspace.references.find((item) => item.file === file && item.specifier === specifier)

describe("loadWorkspace", () => {
  it("lists the included files and the packs that own them", async () => {
    const workspace = await open()
    expect(workspace.problems).toEqual([])
    expect(workspace.files).toContain("apps/web/src/editor/editor.ts")
    expect(workspace.files).not.toContain("packages/core/dist/index.js")
    expect(workspace.packs.map((pack) => pack.name)).toEqual([
      "apps/web/src",
      "apps/web/src/editor",
      "apps/web/src/kit",
    ])
    expect(packOf(workspace.packs, "apps/web/src/editor/lazy.ts")?.name).toBe("apps/web/src/editor")
    expect(packOf(workspace.packs, "apps/web/src/main.ts")?.name).toBe("apps/web/src")
    expect(packOf(workspace.packs, "packages/core/src/index.ts")).toBeUndefined()
    expect(workspace.packageRoots).toEqual(["apps/web", "packages/core"])
  })

  it("defaults a pack's public path to its index file", async () => {
    const workspace = await open({ "apps/web/src/kit/pack.yml": "layer: platform\n" })
    expect(workspace.packs.find((pack) => pack.name === "apps/web/src/kit")?.publicPaths).toEqual([
      "apps/web/src/kit/index.ts",
    ])
  })

  it("resolves relative, aliased, workspace, external and builtin references", async () => {
    const workspace = await open()
    expect(reference(workspace, "apps/web/src/editor/editor.ts", "../kit/index.js")).toMatchObject({
      line: 1,
      column: 24,
      typeOnly: false,
      target: { kind: "file", file: "apps/web/src/kit/index.ts" },
    })
    expect(reference(workspace, "apps/web/src/editor/editor.ts", "../kit/theme.js")).toMatchObject({ typeOnly: true })
    expect(reference(workspace, "apps/web/src/main.ts", "@/editor/index.js")?.target).toEqual({
      kind: "file",
      file: "apps/web/src/editor/index.ts",
    })
    expect(reference(workspace, "apps/web/src/main.ts", "@acme/core")?.target).toEqual({
      kind: "file",
      file: "packages/core/src/index.ts",
      declared: "runtime",
    })
    expect(reference(workspace, "apps/web/src/editor/editor.ts", "node:fs")?.target).toEqual({ kind: "builtin" })
    expect(reference(workspace, "apps/web/src/editor/editor.ts", "./lazy.js")?.target).toEqual({
      kind: "file",
      file: "apps/web/src/editor/lazy.ts",
    })
  })

  it("says whether an external package is declared, and how", async () => {
    const workspace = await open({
      "apps/web/src/kit/index.ts":
        'import "react"\nimport { it } from "vitest"\nimport left from "left-pad"\nexport const button = [it, left]\n',
    })
    const kit = "apps/web/src/kit/index.ts"
    expect(reference(workspace, kit, "react")?.target).toEqual({ kind: "package", name: "react", declared: "runtime" })
    expect(reference(workspace, kit, "vitest")?.target).toEqual({ kind: "package", name: "vitest", declared: "dev" })
    expect(reference(workspace, kit, "left-pad")?.target).toEqual({
      kind: "package",
      name: "left-pad",
      declared: "missing",
    })
  })

  it("reports manifest problems instead of guessing", async () => {
    const workspace = await open({
      "apps/web/src/kit/pack.yml": "layer: nowhere\ndependencies: [apps/web/src/ghost]\npublic: [missing.ts]\n",
    })
    expect(workspace.problems).toEqual([
      "apps/web/src/kit/pack.yml layer nowhere is not one of packwerk.yml layers; use one of them or add it there; then run ts-packwerk check",
      "apps/web/src/kit/pack.yml public path apps/web/src/kit/missing.ts does not exist; fix the path or remove it; then run ts-packwerk check",
      "apps/web/src/kit/pack.yml depends on apps/web/src/ghost, which is not a pack; fix the name or remove it; then run ts-packwerk check",
    ])
  })

  it("refuses a key it does not know and names the nearest one, so a misspelled budget cannot vanish", async () => {
    const workspace = await open({
      "packwerk.yml": `${app["packwerk.yml"]}test_exmpt: []\ntodo_ceiling: 0\nmetadata:\n  ceiling: 0\n`,
      "apps/web/src/kit/pack.yml": "layer: platform\nmax_public_name: 3\ncolour: blue\nmetadata: { owner: kit }\n",
    })
    expect(workspace.problems).toEqual([
      "packwerk.yml test_exmpt is not a setting; rename it to test_exempt if that is what it means; then run ts-packwerk check",
      "packwerk.yml todo_ceiling is not a setting; if another tool reads it, put it under metadata, as in metadata: { todo_ceiling: ... }; then run ts-packwerk check",
      "apps/web/src/kit/pack.yml max_public_name is not a setting; rename it to max_public_names if that is what it means; then run ts-packwerk check",
      "apps/web/src/kit/pack.yml colour is not a setting; if another tool reads it, put it under metadata, as in metadata: { colour: ... }; then run ts-packwerk check",
    ])
  })
})

describe("test mode", () => {
  const withTests = `${app["packwerk.yml"]}exclude:\n  - "**/*.test.ts"\n  - "apps/web/src/testing/**"\ntests: true\ntest_exempt:\n  - "apps/web/src/editor/read-source.test.ts"\n`

  it("checks an excluded test against its pack and lets it use that pack's private files", async () => {
    const workspace = await open({
      "packwerk.yml": withTests,
      "package.json": JSON.stringify({ name: "root", private: true, devDependencies: { "fast-check": "1" } }),
      "apps/web/src/editor/editor.test.ts":
        'import { Editor } from "./editor.js"\nimport { hidden } from "../kit/hidden.js"\nimport { it } from "vitest"\nexport const checked = [Editor, hidden, it]\n',
      "apps/web/src/editor/read-source.test.ts": 'import { hidden } from "../kit/hidden.js"\nexport const read = hidden\n',
      "apps/web/src/kit/hidden.ts": "export const hidden = 1\n",
      "apps/web/src/testing/harness.ts": 'import { Editor } from "../editor/index.js"\nexport const harness = Editor\n',
      "packages/core/src/core.test.ts": 'import { it } from "fast-check"\nexport const checked = it\n',
    })
    expect(workspace.problems).toEqual([])
    expect(workspace.files).toContain("apps/web/src/editor/editor.test.ts")
    expect(workspace.files).toContain("apps/web/src/testing/harness.ts")
    expect(workspace.files).toContain("packages/core/src/core.test.ts")
    expect(workspace.files).not.toContain("apps/web/src/editor/read-source.test.ts")
    const found = findings(workspace)
      .filter((item) => item.file.endsWith(".test.ts") || item.file.endsWith("harness.ts"))
      .map((item) => `${item.rule} ${item.file} -> ${item.target}`)
    expect(found).toEqual(["privacy apps/web/src/editor/editor.test.ts -> apps/web/src/kit/hidden.ts"])
  })
})

describe("import.meta.glob", () => {
  it("adds a reference for each included file a literal pattern matches", async () => {
    const workspace = await open({
      "packwerk.yml": `${app["packwerk.yml"]}exclude: ["**/old-*.ts"]\n`,
      "apps/web/src/routes.ts": [
        'const screens = import.meta.glob<{ a: 1 }>("./**/*-screens.ts", { eager: true })',
        'const kit = import.meta.glob(["./kit/*.ts", "!./kit/theme.ts"])',
        'const near = import.meta.glob("./*.ts")',
        "const name = `./${String(screens)}`",
        "export const loose = [kit, near, import.meta.glob(name)]",
      ].join("\n"),
      "apps/web/src/editor/editor-screens.ts": "export const screens = {}\n",
      "apps/web/src/kit/old-screens.ts": "export const screens = {}\n",
    })
    const found = workspace.references
      .filter((item) => item.file === "apps/web/src/routes.ts")
      .map((item) => [
        item.specifier,
        `${String(item.line)}:${String(item.column)}`,
        item.target.kind === "file" ? item.target.file : item.target.kind,
      ])
    expect(found).toEqual([
      ["./editor/editor-screens.ts", "1:44", "apps/web/src/editor/editor-screens.ts"],
      ["./kit/index.ts", "2:31", "apps/web/src/kit/index.ts"],
      ["./main.ts", "3:31", "apps/web/src/main.ts"],
    ])
  })
})

describe("tableUsesIn", () => {
  it("finds a table only inside string and template literals, never in member access", () => {
    const source = [
      "const deck = { doom: 1, id: 2 }",
      "const doom = deck.doom + deck.id",
      'const read = "select * from deck.doom where id = $1"',
      "const write = `insert into deck.doom_edit (deck) values (${doom})`",
      'const near = "deck.doomed is another name"',
    ].join("\n")
    expect(tableUsesIn("a.ts", source, ["deck.doom", "deck.doom_edit", "deck.id"])).toEqual([
      { file: "a.ts", line: 3, column: 29, table: "deck.doom" },
      { file: "a.ts", line: 4, column: 28, table: "deck.doom_edit" },
    ])
  })
})

describe("owns_tables", () => {
  it("collects each pack's tables and their uses in other packs", async () => {
    const workspace = await open({
      "apps/web/src/kit/pack.yml": "layer: platform\npublic: [index.ts, theme.ts]\nowns_tables: [app.theme]\n",
      "apps/web/src/editor/lazy.ts": 'export const lazy = "select ink from app.theme"\n',
    })
    expect(workspace.tableUses).toEqual([
      { file: "apps/web/src/editor/lazy.ts", line: 1, column: 38, table: "app.theme" },
    ])
  })

  it("refuses a table owned by two packs", async () => {
    const workspace = await open({
      "apps/web/src/kit/pack.yml": "layer: platform\npublic: [index.ts, theme.ts]\nowns_tables: [app.theme]\n",
      "apps/web/src/editor/pack.yml": "layer: feature\ndependencies: [apps/web/src/kit]\nowns_tables: [app.theme]\n",
    })
    expect(workspace.problems).toEqual(["app.theme is owned by both apps/web/src/editor and apps/web/src/kit; remove it from owns_tables in one of their pack.yml files; then run ts-packwerk check"])
  })
})

describe("a repository reached through a symlink", () => {
  it("resolves imports to files inside it, as macOS temp folders need", async () => {
    repo = makeRepo({ ...app })
    repo.link("apps/web/node_modules/@acme/core", "packages/core")
    const linked = path.join(mkdtempSync(path.join(tmpdir(), "ts-packwerk-link-")), "repo")
    symlinkSync(repo.root, linked, "dir")
    const workspace = await loadWorkspace(linked)
    expect(reference(workspace, "apps/web/src/editor/editor.ts", "../kit/index.js")?.target).toEqual({
      kind: "file",
      file: "apps/web/src/kit/index.ts",
    })
    rmSync(path.dirname(linked), { recursive: true, force: true })
  })
})

describe("a large project's first adoption", () => {
  const gitIn = (...args: string[]) =>
    execFileSync("git", ["-C", repo.root, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "pipe" })
  const rulesOf = (workspace: Workspace) => findings(workspace).map((item) => `${item.rule} ${item.file} -> ${item.target}`)

  it("checks the file a bundler query names, not the query", async () => {
    const workspace = await open({
      "apps/web/src/editor/editor.ts":
        'import text from "../kit/index.ts?raw"\nimport logo from "../kit/logo.svg?url"\nimport Work from "../kit/theme.ts?worker&inline"\nimport hidden from "../kit/hidden.ts?inline"\nexport const Editor = [text, logo, Work, hidden]\n',
      "apps/web/src/kit/pack.yml": "layer: platform\npublic: [index.ts, theme.ts, logo.svg]\n",
      "apps/web/src/kit/logo.svg": "<svg/>\n",
      "apps/web/src/kit/hidden.ts": "export const hidden = 1\n",
    })
    expect(workspace.problems).toEqual([])
    expect(reference(workspace, "apps/web/src/editor/editor.ts", "../kit/index.ts?raw")?.target).toEqual({
      kind: "file",
      file: "apps/web/src/kit/index.ts",
    })
    expect(rulesOf(workspace).filter((item) => item.includes("editor/editor.ts"))).toEqual([
      "privacy apps/web/src/editor/editor.ts -> apps/web/src/kit/hidden.ts",
    ])
  })

  it("parses only the files git tracks or would track, and every file outside git", async () => {
    const leak = 'import { button } from "../kit/hidden.js"\nexport const leak = button\n'
    const extra = {
      ".gitignore": "apps/web/src/editor/cache/\n",
      "apps/web/src/editor/cache/leak.ts": leak,
      "apps/web/src/editor/fresh.ts": leak,
      "apps/web/src/kit/hidden.ts": "export const button = 1\n",
    }
    const outside = await open(extra)
    expect(outside.files).toContain("apps/web/src/editor/cache/leak.ts")
    repo.remove()
    repo = makeRepo({ ...app, ...extra })
    repo.link("apps/web/node_modules/@acme/core", "packages/core")
    gitIn("init", "-q")
    const inside = await loadWorkspace(repo.root)
    expect(inside.files).not.toContain("apps/web/src/editor/cache/leak.ts")
    expect(inside.files).toContain("apps/web/src/editor/fresh.ts")
    expect(rulesOf(inside).filter((item) => item.includes("leak.ts"))).toEqual([])
  })

  it("reads git's file list again on each load", async () => {
    await open()
    gitIn("init", "-q")
    gitIn("add", "-A")
    expect((await loadWorkspace(repo.root)).packs.map((pack) => pack.name)).not.toContain("packages/core/src")
    repo.write("packages/core/src/pack.yml", "dependencies: []\n")
    gitIn("add", "-A")
    expect((await loadWorkspace(repo.root)).packs.map((pack) => pack.name)).toContain("packages/core/src")
  })
})
