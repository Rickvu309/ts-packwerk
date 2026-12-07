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

const doom = (model = "enforce_folder_privacy: true\n", layout = "enforce_folder_privacy: true\n") => ({
  "packwerk.yml": 'include: ["**/*.ts"]\n',
  "package.json": JSON.stringify({ name: "root", private: true }),
  "packages/doom/pack.yml": "dependencies: [packages/doom/src/model, packages/doom/src/layout]\npublic: [src/index.ts]\n",
  "packages/doom/src/index.ts": 'export { model } from "./model/index.js"\nexport { layout } from "./layout/index.js"\n',
  "packages/doom/src/model/pack.yml": model,
  "packages/doom/src/model/index.ts": "export const model = 1\n",
  "packages/doom/src/model/inner/pack.yml": "dependencies: [packages/doom/src/model]\n",
  "packages/doom/src/model/inner/index.ts": 'import { model } from "../index.js"\nexport const inner = model\n',
  "packages/doom/src/layout/pack.yml": `dependencies: [packages/doom/src/model]\n${layout}`,
  "packages/doom/src/layout/index.ts": 'import { model } from "../model/index.js"\nexport const layout = model\n',
  "apps/web/pack.yml": "dependencies: [packages/doom, packages/doom/src/model]\n",
  "apps/web/main.ts":
    'import { model } from "../../packages/doom/src/model/index.js"\nimport { layout } from "../../packages/doom/src/index.js"\nexport const main = [model, layout]\n',
})

describe("folder privacy", () => {
  it("lets the parent's door and siblings reach a nested pack and names every outside user", async () => {
    repo = makeRepo(doom())
    const result = await run("check")
    expect(result.out).toContain(
      "apps/web/main.ts uses packages/doom/src/model, which is private to packages/doom; import it through packages/doom's door (packages/doom/src/index.ts) instead; run ts-packwerk explain packages/doom/src/model",
    )
    expect(result.out).toContain("folder_privacy")
    expect(result.out).toContain("1 new violations")
    expect(result.code).toBe(1)
  })

  it("treats the repository root as the parent when no pack holds the pack", async () => {
    repo = makeRepo({ ...doom(""), "packages/doom/pack.yml": "enforce_folder_privacy: true\npublic: [src/index.ts]\ndependencies: [packages/doom/src/model, packages/doom/src/layout]\n" })
    const result = await run("check")
    expect(result.out).not.toContain("folder_privacy")
    expect(result.code).toBe(0)
  })

  it("records the use in pack_todo.yml", async () => {
    repo = makeRepo(doom())
    expect((await run("update-todo", "--all")).code).toBe(0)
    const result = await run("check")
    expect(result.out).toContain("0 new violations")
    expect(result.code).toBe(0)
  })
})

describe("visible_to", () => {
  it("lets listed packs, nested packs, packs nested in listed ones and the parent use the pack", async () => {
    repo = makeRepo({
      ...doom("visible_to: [packages/doom/src/layout]\n", ""),
      "apps/admin/pack.yml": "dependencies: [packages/doom/src/model]\n",
      "apps/admin/main.ts": 'import { model } from "../../packages/doom/src/model/index.js"\nexport const admin = model\n',
      "packages/doom/src/layout/grid/pack.yml": "dependencies: [packages/doom/src/model]\n",
      "packages/doom/src/layout/grid/index.ts": 'import { model } from "../../model/index.js"\nexport const grid = model\n',
    })
    const result = await run("check", "--json")
    const found = (JSON.parse(result.out) as { fresh: { rule: string; file: string; message: string }[] }).fresh
    expect(found.filter((item) => item.rule === "visibility").map((item) => item.file)).toEqual([
      "apps/admin/main.ts",
      "apps/web/main.ts",
    ])
    expect(found.find((item) => item.file === "apps/web/main.ts")?.message).toBe(
      "apps/web/main.ts uses packages/doom/src/model, which is visible only to packages/doom/src/layout; import it through packages/doom's door (packages/doom/src/index.ts), or add apps/web to visible_to in packages/doom/src/model/pack.yml if it should use it; run ts-packwerk explain packages/doom/src/model",
    )
    expect(result.code).toBe(1)
  })

  it("refuses a listed name that is not a pack", async () => {
    repo = makeRepo(doom("visible_to: [apps/ghost]\n", ""))
    const result = await run("check")
    expect(result.out).toContain("packages/doom/src/model/pack.yml visible_to names apps/ghost, which is not a pack")
    expect(result.code).toBe(2)
  })

  it("is shown by explain and docs", async () => {
    repo = makeRepo(doom("visible_to: [packages/doom/src/layout]\nenforce_folder_privacy: true\n"))
    const explained = await run("explain", "packages/doom/src/model")
    expect(explained.out).toContain("visible to: packages/doom/src/layout")
    expect(explained.out).toContain("folder privacy: on")
    const open = await run("explain", "apps/web")
    expect(open.out).toContain("visible to: every pack")
    expect(open.out).toContain("folder privacy: off")
    const written = await run("docs", "--out", "PACKS.md")
    expect(written.code).toBe(0)
    const { readFileSync } = await import("node:fs")
    const page = readFileSync(`${repo.root}/PACKS.md`, "utf8")
    expect(page).toContain("| Visible to |")
    expect(page).toContain("packages/doom/src/layout; folder private")
  })
})

describe("files in no pack", () => {
  it("hold a file no pack holds to visible_to and folder privacy, as the repository root", async () => {
    repo = makeRepo({
      ...doom("visible_to: [packages/doom/src/layout]\nenforce_folder_privacy: true\n", ""),
      "loose/l.ts": 'import { model } from "../packages/doom/src/model/index.js"\nexport const l = model\n',
      "loose/fine.ts": 'import { layout } from "../packages/doom/src/index.js"\nexport const fine = layout\n',
    })
    const result = await run("check", "--json")
    const found = (JSON.parse(result.out) as { fresh: { rule: string; file: string; fromPack: string; message: string }[] }).fresh
    const loose = found.filter((item) => item.file.startsWith("loose/"))
    expect(loose.map((item) => [item.file, item.rule, item.fromPack])).toEqual([
      ["loose/l.ts", "folder_privacy", "."],
      ["loose/l.ts", "visibility", "."],
    ])
    expect(loose[1]?.message).toBe(
      "loose/l.ts uses packages/doom/src/model, which is visible only to packages/doom/src/layout; import it through packages/doom's door (packages/doom/src/index.ts), or move loose/l.ts into a pack that may use it; run ts-packwerk explain packages/doom/src/model",
    )
    expect(result.code).toBe(1)
    expect((await run("update-todo", "--all")).code).toBe(0)
    expect((await run("check")).code).toBe(0)
  })
})
