import { readFileSync, rmSync } from "node:fs"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { runCli } from "./cli.ts"
import { makeRepo, type Repo } from "./fixture.ts"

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

const tree = {
  "packwerk.yml": 'include: ["**/*.ts"]\nhomes: true\n',
  "package.json": JSON.stringify({ name: "root", private: true }),
  "apps/web/package.json": JSON.stringify({ name: "web" }),
  "apps/web/tsconfig.json": "{}\n",
  "apps/web/src/pack.yml": "dependencies: []\n",
  "apps/web/src/main.ts": "export const main = 1\n",
  "apps/web/src/editor/pack.yml": "dependencies: []\n",
  "apps/web/src/editor/index.ts": "export const editor = 1\n",
  "packages/core/package.json": JSON.stringify({ name: "core" }),
  "packages/core/src/index.ts": "export const core = 1\n",
}

const homeless = ["apps/web/package.json", "apps/web/tsconfig.json", "package.json", "packages/core/package.json", "packages/core/src/index.ts", "packwerk.yml"]

describe("homes", () => {
  it("leaves files outside packs alone when homes is off", async () => {
    repo = makeRepo({ ...tree, "packwerk.yml": 'include: ["**/*.ts"]\n' })
    const result = await run("check")
    expect(result.out).toContain("0 new violations, 0 stale todos")
    expect(result.code).toBe(0)
  })

  it("fails each file no pack holds and says where it could go", async () => {
    repo = makeRepo(tree)
    const result = await run("check")
    expect(result.code).toBe(1)
    expect(result.out).toContain(
      "packages/core/src/index.ts  home  packages/core/src/index.ts is in no pack; add a pack.yml to packages/core, its package root; run ts-packwerk where packages/core/src/index.ts",
    )
    expect(result.out).toContain(
      "apps/web/tsconfig.json  home  apps/web/tsconfig.json is in no pack; move it into apps/web/src, the nearest pack, or add a pack.yml to apps/web, its package root; run ts-packwerk where apps/web/tsconfig.json",
    )
    expect(result.out).toContain(
      "package.json  home  package.json is in no pack; it sits at the repository root, which only a root pack.yml would hold; record it with ts-packwerk update-todo --all",
    )
    expect(result.out).toContain("6 new violations")
  })

  it("counts a pack.yml inside a dot folder as a home", async () => {
    repo = makeRepo({
      ...tree,
      ".github/pack.yml": "dependencies: []\n",
      ".github/workflows/ci.yml": "on: push\n",
      ".agents/skills/verify/pack.yml": "dependencies: []\n",
      ".agents/skills/verify/run.mjs": "",
    })
    await run("update-todo", "--all")
    const list = readFileSync(path.join(repo.root, "packwerk_todo.yml"), "utf8")
    expect(list).not.toContain(".github")
    expect(list).not.toContain(".agents")
  })

  it("names a new top folder when no package and no pack is near", async () => {
    repo = makeRepo({ ...tree, "brand-new-area/deep/x.ts": "export const x = 1\n" })
    const result = await run("check")
    expect(result.out).toContain(
      "brand-new-area/deep/x.ts is in no pack; add a pack.yml to brand-new-area; run ts-packwerk where brand-new-area/deep/x.ts",
    )
  })

  it("where gives a homeless path its home first, then the layout entries it fits", async () => {
    repo = makeRepo({
      ...tree,
      "apps/web/src/editor/pack.yml": "layout:\n  - index.ts\n  - tools/<tool>/tool.ts\n",
      "apps/web/tool.ts": "export const tool = 1\n",
    })
    const result = await run("check")
    expect(result.out).toContain(
      "apps/web/tool.ts  home  apps/web/tool.ts is in no pack; move it into apps/web/src, the nearest pack, or add a pack.yml to apps/web, its package root; run ts-packwerk where apps/web/tool.ts",
    )
    const where = await run("where", "apps/web/tool.ts")
    expect(where.code).toBe(1)
    expect(where.out).toBe(
      [
        "apps/web/tool.ts is in no pack; move it into apps/web/src, the nearest pack, or add a pack.yml to apps/web, its package root",
        "apps/web/tool.ts fits no layout as given; it could go:",
        "  apps/web/src/editor/tools/<tool>/tool.ts  (apps/web/src/editor, layout entry tools/<tool>/tool.ts)",
      ].join("\n"),
    )
    const bare = await run("where", "packages/core/src/main.ts")
    expect(bare.out).toBe(
      "packages/core/src/main.ts is in no pack; add a pack.yml to packages/core, its package root",
    )
  })

  it("records today's homeless files once, and the list only shrinks", async () => {
    repo = makeRepo(tree)
    const recorded = await run("update-todo", "--all")
    expect(recorded.code).toBe(0)
    expect(recorded.out).toContain("6 homeless files in packwerk_todo.yml")
    const list = readFileSync(path.join(repo.root, "packwerk_todo.yml"), "utf8")
    expect(list).toBe(`homeless:\n${homeless.map((file) => `  - ${file}\n`).join("")}`)
    const passed = await run("check")
    expect(passed.code).toBe(0)
    expect(passed.out).toContain("0 new violations, 0 stale todos, 6 known")

    repo.write("brand-new-area/x.ts", "export const x = 1\n")
    const added = await run("check")
    expect(added.code).toBe(1)
    expect(added.out).toContain("brand-new-area/x.ts  home  brand-new-area/x.ts is in no pack; add a pack.yml to brand-new-area")
    expect((await run("update-todo")).code).toBe(1)
    expect(readFileSync(path.join(repo.root, "packwerk_todo.yml"), "utf8")).not.toContain("brand-new-area")
    rmSync(path.join(repo.root, "brand-new-area"), { recursive: true })

    repo.write("packages/core/pack.yml", "dependencies: []\n")
    rmSync(path.join(repo.root, "apps/web/tsconfig.json"))
    const stale = await run("check")
    expect(stale.code).toBe(1)
    expect(stale.out).toContain(
      "packages/core/src/index.ts  stale  packwerk_todo.yml lists it as homeless, but it is in packages/core now; run ts-packwerk update-todo",
    )
    expect(stale.out).toContain(
      "apps/web/tsconfig.json  stale  packwerk_todo.yml lists it as homeless, but it is gone; run ts-packwerk update-todo",
    )
    expect(stale.out).toContain("0 new violations, 3 stale todos, 3 known")

    expect((await run("update-todo")).code).toBe(0)
    expect(readFileSync(path.join(repo.root, "packwerk_todo.yml"), "utf8")).toBe(
      "homeless:\n  - apps/web/package.json\n  - package.json\n  - packwerk.yml\n",
    )
    expect((await run("check")).code).toBe(0)
  })

  it("puts homeless files in check --json the way pack todos are", async () => {
    repo = makeRepo(tree)
    await run("update-todo", "--all")
    repo.write("brand-new-area/x.ts", "")
    rmSync(path.join(repo.root, "apps/web/tsconfig.json"))
    const result = await run("check", "--json")
    const report = JSON.parse(result.out) as { fresh: unknown[]; stale: unknown[]; listed: number }
    expect(report.fresh).toEqual([
      {
        rule: "home",
        file: "brand-new-area/x.ts",
        line: 0,
        column: 0,
        fromPack: "",
        toPack: "",
        target: "",
        message:
          "brand-new-area/x.ts is in no pack; add a pack.yml to brand-new-area; run ts-packwerk where brand-new-area/x.ts",
      },
    ])
    expect(report.stale).toEqual([{ rule: "home", file: "apps/web/tsconfig.json", fromPack: "", toPack: "", target: "" }])
    expect(report.listed).toBe(5)
  })

  it("gives a homeless file no line in SARIF", async () => {
    repo = makeRepo(tree)
    const result = await run("check", "--sarif")
    const sarif = JSON.parse(result.out) as { runs: { results: { ruleId: string; locations: { physicalLocation: object }[] }[] }[] }
    const first = sarif.runs[0]?.results[0]
    expect(first?.ruleId).toBe("home")
    expect(first?.locations[0]?.physicalLocation).toEqual({ artifactLocation: { uri: "apps/web/package.json" } })
  })

  it("ignores and keeps packwerk_todo.yml while homes is off", async () => {
    repo = makeRepo(tree)
    await run("update-todo", "--all")
    repo.write("packwerk.yml", 'include: ["**/*.ts"]\n')
    expect((await run("check")).code).toBe(0)
    expect((await run("update-todo")).code).toBe(0)
    expect(readFileSync(path.join(repo.root, "packwerk_todo.yml"), "utf8")).toContain("packwerk.yml")
  })

  it("refuses homes that is not true or false", async () => {
    repo = makeRepo({ ...tree, "packwerk.yml": "homes: yes please\n" })
    const result = await run("check")
    expect(result.code).toBe(2)
    expect(result.out).toContain("packwerk.yml homes must be true or false")
  })

  it("refuses an unknown key in packwerk_todo.yml and never rewrites it", async () => {
    repo = makeRepo({ ...tree, "packwerk_todo.yml": "homeless: [package.json]\nhomless: [packwerk.yml]\n" })
    for (const command of [["check"], ["update-todo"], ["update-todo", "--all"]]) {
      const result = await run(...command)
      expect(result.out).toBe(
        "config  packwerk_todo.yml homless is not a setting; it holds only homeless; fix it by hand, then run ts-packwerk check",
      )
      expect(result.code).toBe(2)
    }
    expect(readFileSync(path.join(repo.root, "packwerk_todo.yml"), "utf8")).toBe("homeless: [package.json]\nhomless: [packwerk.yml]\n")
  })

  it("names packwerk_todo.yml when it cannot be read, and leaves it alone", async () => {
    for (const text of ["homeless: [a\n", "homeless: package.json\n", "- package.json\n"]) {
      repo = makeRepo({ ...tree, "packwerk_todo.yml": text })
      const result = await run("update-todo")
      expect(result.code).toBe(2)
      expect(result.out).toMatch(/^config {2}packwerk_todo\.yml /)
      expect(result.out).toContain("fix it by hand, then run ts-packwerk check")
      expect(readFileSync(path.join(repo.root, "packwerk_todo.yml"), "utf8")).toBe(text)
      repo.remove()
    }
    repo = makeRepo(tree)
  })
})
