import { execFileSync } from "node:child_process"
import { readFileSync, renameSync } from "node:fs"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { runCli } from "./cli.ts"
import { app, makeRepo, type Repo } from "./fixture.ts"
import { findings, type Finding } from "./rules.ts"
import { loadWorkspace } from "./workspace.ts"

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

const kitWith = (budgets: string) => {
  repo = makeRepo({
    ...app,
    "apps/web/src/kit/pack.yml": `layer: platform\npublic: [index.ts, theme.ts]\n${budgets}`,
    "apps/web/src/kit/sizes.ts": "export const small = 1\n\nexport const large = 2\n",
    "apps/web/src/kit/sizes.test.ts": 'import { small } from "./sizes.js"\nexport const seen = small\n',
    "apps/web/src/kit/inner/pack.yml": "layer: platform\n",
    "apps/web/src/kit/inner/index.ts": "export const inner = 1\nexport const deep = 2\n",
  })
  repo.link("apps/web/node_modules/@acme/core", "packages/core")
}

const git = (...args: string[]) => execFileSync("git", ["-C", repo.root, ...args], { stdio: "pipe" })

const commit = () => {
  git("init", "-q")
  git("add", "-A")
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base")
}

const small = (files: Readonly<Record<string, string>>, config = "") => {
  repo = makeRepo({
    "packwerk.yml": `include: ["**/*.ts"]\n${config}`,
    "package.json": JSON.stringify({ name: "root", private: true }),
    ...files,
  })
  commit()
}

describe("door budget", () => {
  it("fails when an export * reaches a package whose names it cannot count", async () => {
    kitWith("max_public_names: 9\n")
    repo.write("apps/web/src/kit/theme.ts", 'export type Theme = { ink: string }\nexport * from "react"\n')
    repo.write("apps/web/node_modules/react/package.json", JSON.stringify({ name: "react", main: "i.js" }))
    repo.write("apps/web/node_modules/react/i.js", "exports.a = 1\n")
    const result = await run("check")
    expect(result.code).toBe(1)
    expect(result.out).toContain(
      "door_budget  apps/web/src/kit re-exports everything from react (apps/web/src/kit/theme.ts), which ts-packwerk cannot read, so its max_public_names cannot be checked; name what it re-exports instead of export *",
    )
  })

  it("passes at the budget and fails one name over it, naming the count and the command", async () => {
    kitWith("max_public_names: 2\n")
    expect((await run("check")).code).toBe(0)
    repo.write("apps/web/src/kit/theme.ts", "export type Theme = { ink: string }\nexport const ink = 1\n")
    const over = await run("check")
    expect(over.code).toBe(1)
    expect(over.out).toContain(
      "apps/web/src/kit/pack.yml:1:1  door_budget  apps/web/src/kit has 3 public names, over its max_public_names of 2; make a name private (ts-packwerk door apps/web/src/kit lists the ones nobody uses), or raise max_public_names to 3 in apps/web/src/kit/pack.yml",
    )
  })

  it("says in one line that budgets can drop, without failing, and lists each in --json", async () => {
    kitWith("max_public_names: 5\nmax_lines: 9\n")
    const result = await run("check")
    expect(result.code).toBe(0)
    expect(result.out.split("\n").filter((line) => line.startsWith("note"))).toEqual([
      "note  2 budgets have room to drop; to see each one's headroom, run ts-packwerk health",
    ])
    const json = JSON.parse((await run("check", "--json")).out) as { notes: string[] }
    expect(json.notes).toEqual([
      "apps/web/src/kit has 2 public names under its max_public_names of 5; lower it to 2",
      "apps/web/src/kit has 5 non-test lines under its max_lines of 9; lower it to 5",
    ])
  })

  it("prints no note when every budget is at its count", async () => {
    kitWith("max_public_names: 2\n")
    expect((await run("check")).out).not.toContain("note")
  })
})

describe("size budget", () => {
  it("counts the pack's own non-test lines, leaving out a nested pack, and fails one line over", async () => {
    kitWith("max_lines: 5\n")
    expect((await run("check")).out).not.toContain("size_budget")
    repo.write("apps/web/src/kit/sizes.ts", "export const small = 1\n\nexport const large = 2\nexport const huge = 3\n")
    const over = await run("check")
    expect(over.code).toBe(1)
    expect(over.out).toContain(
      "apps/web/src/kit/pack.yml:1:1  size_budget  apps/web/src/kit has 6 non-test lines, over its max_lines of 5; to see what grew, run ts-packwerk health --base origin/main; if the growth is intended, raise max_lines to 6 in apps/web/src/kit/pack.yml; otherwise split it into nested packs: find the split with ts-packwerk graph apps/web/src/kit, then cost it with ts-packwerk plan --map <split map>, where <split map> is a map (the JSON file plan and move take: packs bottom first, then files and folders to move)",
    )
  })

  it("cannot be recorded in pack_todo.yml", async () => {
    kitWith("max_lines: 4\n")
    const recorded = await run("update-todo", "--all")
    expect(recorded.code).toBe(1)
    expect(recorded.out).toContain("size_budget")
    expect((await run("check")).code).toBe(1)
  })
})

describe("findings", () => {
  it("reports what check reports, budgets and homeless files included", async () => {
    kitWith("max_lines: 4\nmax_public_names: 1\n")
    repo.write("packwerk.yml", `${app["packwerk.yml"]}homes: true\n`)
    const printed = JSON.parse((await run("check", "--json")).out) as { fresh: Finding[] }
    const found = findings(await loadWorkspace(repo.root))
    expect(found.map((item) => item.rule)).toEqual(expect.arrayContaining(["size_budget", "door_budget", "home"]))
    expect(found).toEqual(printed.fresh)
  })
})

describe("budgets only shrink", () => {
  it("fails a raised or dropped budget against --base, and passes a lowered one", async () => {
    kitWith("max_public_names: 3\nmax_lines: 6\n")
    commit()
    expect((await run("check", "--base", "HEAD")).code).toBe(0)

    repo.write("apps/web/src/kit/pack.yml", "layer: platform\npublic: [index.ts, theme.ts]\nmax_public_names: 4\n")
    const raised = await run("check", "--base", "HEAD")
    expect(raised.code).toBe(1)
    expect(raised.out).toContain(
      "door_budget  apps/web/src/kit raised its max_public_names from 3 to 4; budgets only shrink",
    )
    expect(raised.out).toContain(
      "size_budget  apps/web/src/kit dropped its max_lines of 6; budgets only shrink, so put it back",
    )

    repo.write(
      "apps/web/src/kit/pack.yml",
      "layer: platform\npublic: [index.ts, theme.ts]\nmax_public_names: 2\nmax_lines: 5\n",
    )
    expect((await run("check", "--base", "HEAD")).code).toBe(0)
    expect((await run("check")).code).toBe(0)
  })

  it("follows a pack folder moved since --base, and fails a budget raised in the same change", async () => {
    kitWith("max_public_names: 3\n")
    commit()
    git("mv", "apps/web/src/kit", "apps/web/src/tools")
    repo.write("apps/web/src/tools/pack.yml", "layer: platform\npublic: [index.ts, theme.ts]\nmax_public_names: 9\n")
    repo.write("apps/web/src/editor/pack.yml", "layer: feature\ndependencies: [apps/web/src/tools]\n")
    repo.write("apps/web/src/pack.yml", "layer: app\ndependencies: [apps/web/src/editor, apps/web/src/tools]\n")
    git("add", "-A")
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "move and raise")
    const raised = await run("check", "--base", "HEAD~1")
    expect(raised.code).toBe(1)
    expect(raised.out).toContain(
      "door_budget  apps/web/src/tools raised its max_public_names from 3 to 9; budgets only shrink",
    )
  })

  it("fails a pack with a budget it cannot match when a pack with a budget is gone", async () => {
    kitWith("max_public_names: 3\n")
    commit()
    renameSync(path.join(repo.root, "apps/web/src/kit"), path.join(repo.root, "apps/web/src/tools"))
    repo.write("apps/web/src/editor/pack.yml", "layer: feature\ndependencies: [apps/web/src/tools]\n")
    repo.write("apps/web/src/pack.yml", "layer: app\ndependencies: [apps/web/src/editor, apps/web/src/tools]\n")
    const result = await run("check", "--base", "HEAD")
    expect(result.code).toBe(1)
    expect(result.out).toContain(
      "door_budget  apps/web/src/tools has a budget but matches no pack at HEAD, so ts-packwerk cannot tell whether a moved pack raised it",
    )
  })

  it("passes a new pack with a budget against --base", async () => {
    kitWith("")
    commit()
    repo.write("apps/web/src/fresh/pack.yml", "layer: platform\nmax_public_names: 1\n")
    repo.write("apps/web/src/fresh/index.ts", "export const fresh = 1\n")
    expect((await run("check", "--base", "HEAD")).code).toBe(0)
  })

  it("fails a removed pack.yml whose files stay, naming the budget it had", async () => {
    small({
      "app/pack.yml": "public: [index.ts]\n",
      "app/index.ts": "export const app = 1\n",
      "app/kit/pack.yml": "public: [index.ts]\nmax_public_names: 2\nmax_lines: 3\n",
      "app/kit/index.ts": "export const kit = 1\n",
    })
    git("rm", "-q", "app/kit/pack.yml")
    repo.write("app/kit/index.ts", "export const kit = 1\nexport const more = 2\nexport const most = 3\nexport const all = 4\n")
    const result = await run("check", "--base", "HEAD")
    expect(result.code).toBe(1)
    expect(result.out).toContain(
      "door_budget  app/kit had max_public_names 2 at HEAD, but its pack.yml is gone and its files now sit in app; budgets only shrink, so put app/kit/pack.yml back with its budgets; then run ts-packwerk check --base HEAD",
    )
    expect(result.out).toContain("size_budget  app/kit had max_lines 3 at HEAD")
  })

  it("fails a budget dropped by a pack moved since --base", async () => {
    small({
      "kit/pack.yml": "public: [index.ts]\nmax_public_names: 1\nmax_files: 4\n",
      "kit/index.ts": "export const kit = 1\nexport type Kit = { size: number; name: string; parts: string[] }\n",
      "kit/x.ts": "export const x = 1\n",
    })
    git("mv", "kit", "kit2")
    repo.write("kit2/pack.yml", "public: [index.ts]\n")
    repo.write(
      "kit2/index.ts",
      "export const kit = 1\nexport type Kit = { size: number; name: string; parts: string[] }\nexport const more = 2\n",
    )
    const result = await run("check", "--base", "HEAD")
    expect(result.code).toBe(1)
    expect(result.out).toContain("door_budget  kit2 dropped its max_public_names of 1; budgets only shrink")
    expect(result.out).toContain("folder_size  kit2 dropped its max_files of 4; budgets only shrink")
  })

  it("fails a pack whose files moved into a pack that was already there", async () => {
    small({
      "kit/pack.yml": "max_lines: 9\n",
      "kit/a.ts": "export const a = 1\n",
      "core/pack.yml": "max_lines: 90\n",
      "core/b.ts": "export const b = 1\n",
      "core/c.ts": "export const c = 1\n",
    })
    git("mv", "kit/a.ts", "core/a.ts")
    git("rm", "-q", "kit/pack.yml")
    const result = await run("check", "--base", "HEAD")
    expect(result.code).toBe(1)
    expect(result.out).toContain("size_budget  kit had max_lines 9 at HEAD, but its pack.yml is gone and its files now sit in core")
  })

  it("passes a pack whose files are all gone, and a nested pack carved out of a pack with budgets", async () => {
    small({
      "kit/pack.yml": "public: [index.ts]\nmax_public_names: 2\nmax_lines: 20\n",
      "kit/index.ts": "export const kit = 1\n",
      "kit/x.ts": "export const x = 1\n",
      "kit/y.ts": "export const y = 1\n",
      "old/pack.yml": "max_lines: 4\n",
      "old/o.ts": "export const o = 1\n",
    })
    git("rm", "-rq", "old")
    repo.write("kit/inner/pack.yml", "public: [x.ts]\nmax_lines: 2\n")
    git("mv", "kit/x.ts", "kit/inner/x.ts")
    git("mv", "kit/y.ts", "kit/inner/y.ts")
    const result = await run("check", "--base", "HEAD")
    expect(result.out).not.toContain("dropped")
    expect(result.out).not.toContain("matches no pack")
    expect(result.code).toBe(0)
  })

  it("fails a max_files raised or dropped since --base, in a pack, a folder entry or packwerk.yml", async () => {
    small(
      {
        "kit/pack.yml": "max_files: 4\n",
        "kit/a.ts": "export const a = 1\n",
        "other/pack.yml": "max_files: { .: 3, deep: 2 }\n",
        "other/o.ts": "export const o = 1\n",
        "other/deep/d.ts": "export const d = 1\n",
      },
      "max_files: 5\n",
    )
    expect((await run("check", "--base", "HEAD")).code).toBe(0)
    repo.write("kit/pack.yml", "max_files: 6\n")
    repo.write("other/pack.yml", "max_files: { .: 3 }\n")
    repo.write("packwerk.yml", 'include: ["**/*.ts"]\nmax_files: 7\n')
    const result = await run("check", "--base", "HEAD")
    expect(result.code).toBe(1)
    expect(result.out).toContain("folder_size  kit raised its max_files from 4 to 6; budgets only shrink")
    expect(result.out).toContain("folder_size  other dropped its max_files deep of 2; budgets only shrink")
    expect(result.out).toContain("folder_size  packwerk.yml raised its max_files from 5 to 7; budgets only shrink")
    repo.write("kit/pack.yml", "max_files: 3\n")
    repo.write("other/pack.yml", "max_files: 2\n")
    repo.write("packwerk.yml", 'include: ["**/*.ts"]\n')
    expect((await run("check", "--base", "HEAD")).out).toContain("packwerk.yml dropped its max_files of 5")
    repo.write("packwerk.yml", 'include: ["**/*.ts"]\nmax_files: 5\n')
    expect((await run("check", "--base", "HEAD")).code).toBe(0)
  })

  it("refuses a base that is not a commit", async () => {
    kitWith("max_lines: 6\n")
    commit()
    const result = await run("check", "--base", "nowhere")
    expect(result.code).toBe(2)
    expect(result.out).toContain("--base nowhere is not a commit")
  })

  it("refuses a budget that is not a whole number", async () => {
    kitWith("max_lines: many\n")
    const result = await run("check")
    expect(result.code).toBe(2)
    expect(result.out).toContain("apps/web/src/kit/pack.yml max_lines must be a whole number")
  })
})

describe("budget headroom", () => {
  const headroom = (fraction = "0.1") => {
    repo.write("packwerk.yml", `${app["packwerk.yml"]}budget_headroom: ${fraction}\n`)
  }

  const follow = async (pattern: RegExp) => {
    const over = await run("check")
    const named = over.out.match(pattern)
    expect(named?.[1]).toEqual(expect.any(String))
    const file = "apps/web/src/kit/pack.yml"
    const text = readFileSync(path.join(repo.root, file), "utf8")
    repo.write(file, text.replace(/max_(?:lines|public_names): \d+/, (found) => found.replace(/\d+/, named?.[1] ?? "")))
    const again = await run("check")
    expect(again.code).toBe(0)
    expect(again.out).not.toContain("budget_drift")
    expect(again.out).not.toContain("size_budget")
    expect(again.out).not.toContain("door_budget")
  }

  it("names a max_lines limit with headroom, and following that advice passes the next check", async () => {
    kitWith("max_lines: 4\n")
    headroom()
    const over = await run("check")
    expect(over.code).toBe(1)
    expect(over.out).toContain("raise max_lines to 10")
    expect(over.out).not.toContain("raise max_lines to 5")
    expect(over.out).toContain("sits below its count")
    expect(over.out).toContain("set it to about 10, 10% above")
    const raise = over.out.match(/raise max_lines to (\d+)/)
    const drift = over.out.match(/set it to about (\d+)/)
    expect(raise?.[1]).toBe(drift?.[1])
    await follow(/raise max_lines to (\d+)/)
  })

  it("names a max_public_names limit with headroom, and following that advice passes the next check", async () => {
    kitWith("max_public_names: 1\n")
    headroom()
    const over = await run("check")
    expect(over.out).toContain("raise max_public_names to 3")
    expect(over.out).not.toContain("raise max_public_names to 2")
    await follow(/raise max_public_names to (\d+)/)
  })

  it("fails a limit at its count and one far above it, and passes one inside the band", async () => {
    kitWith("max_lines: 5\n")
    headroom()
    const exact = await run("check")
    expect(exact.code).toBe(1)
    expect(exact.out).toContain("max_lines of 5 sits at its count of 5; set it to about 10, 10% above")
    expect(exact.out).not.toContain("size_budget")
    repo.write("apps/web/src/kit/pack.yml", "layer: platform\npublic: [index.ts, theme.ts]\nmax_lines: 100\n")
    const loose = await run("check")
    expect(loose.out).toContain("sits far above its count")
    expect(loose.out).not.toContain("lower it to")
    repo.write("apps/web/src/kit/pack.yml", "layer: platform\npublic: [index.ts, theme.ts]\nmax_lines: 10\n")
    const fitted = await run("check")
    expect(fitted.code).toBe(0)
    expect(fitted.out).not.toContain("budget_drift")
    expect(fitted.out).not.toContain("note")
  })

  it("says a limit below the count sits below it", async () => {
    kitWith("max_lines: 4\n")
    headroom()
    const { out } = await run("check")
    expect(out).toContain("max_lines of 4 sits below its count")
    expect(out).not.toContain("sits at its count")
  })

  it("leaves a budget with nothing counted alone", async () => {
    repo = makeRepo({
      "packwerk.yml": 'include: ["**/*.ts"]\nbudget_headroom: 0.1\n',
      "package.json": "{}",
      "empty/pack.yml": "max_lines: 0\nmax_public_names: 0\n",
    })
    const result = await run("check")
    expect(result.code).toBe(0)
    expect(result.out).not.toContain("budget_drift")
  })

  it("refuses a budget_headroom that is not a fraction above 0 and at most 1", async () => {
    kitWith("max_lines: 5\n")
    headroom("10")
    const result = await run("check")
    expect(result.code).toBe(2)
    expect(result.out).toContain("budget_headroom must be a fraction above 0 and at most 1, such as 0.1 for 10%")
  })

  it("keeps today's advice when the setting is absent", async () => {
    kitWith("max_lines: 4\n")
    const over = await run("check")
    expect(over.out).toContain("raise max_lines to 5")
    expect(over.out).not.toContain("budget_drift")
    repo.write("apps/web/src/kit/pack.yml", "layer: platform\npublic: [index.ts, theme.ts]\nmax_lines: 5\n")
    expect((await run("check")).code).toBe(0)
  })
})

const blocks = {
  "apps/web/src/blocks/pack.yml": 'layer: feature\nunits: ["charts/*"]\n',
  "apps/web/src/blocks/shared.ts": "export const ink = 1\n",
  "apps/web/src/blocks/charts/axis.ts": "export const axis = 1\n",
  "apps/web/src/blocks/charts/pie/pie.ts": 'import { ink } from "../../shared.js"\nexport const pie = ink\n',
  "apps/web/src/blocks/charts/bar/bar.ts":
    'import { axis } from "../axis.js"\nimport { ink } from "../../shared.js"\nexport const bar = [axis, ink]\n',
}

describe("unit rule", () => {
  it("lets units import shared files, and fails a unit importing another unit", async () => {
    repo = makeRepo({ ...app, ...blocks })
    repo.link("apps/web/node_modules/@acme/core", "packages/core")
    expect((await run("check")).code).toBe(0)

    repo.write(
      "apps/web/src/blocks/charts/bar/bar.ts",
      'import { pie } from "../pie/pie.js"\nimport { axis } from "../axis.js"\nexport const bar = [pie, axis]\n',
    )
    const crossed = await run("check")
    expect(crossed.code).toBe(1)
    expect(crossed.out).toContain(
      "apps/web/src/blocks/charts/bar/bar.ts:1:21  unit  unit apps/web/src/blocks/charts/bar imports apps/web/src/blocks/charts/pie/pie.ts from unit apps/web/src/blocks/charts/pie; move the code both need out of the unit folders of apps/web/src/blocks",
    )
  })

  it("records a pack's unit debt in pack_todo.yml, which then only shrinks", async () => {
    repo = makeRepo({
      ...app,
      ...blocks,
      "apps/web/src/blocks/charts/bar/bar.ts": 'import { pie } from "../pie/pie.js"\nexport const bar = pie\n',
    })
    repo.link("apps/web/node_modules/@acme/core", "packages/core")
    expect((await run("update-todo", "--all")).code).toBe(0)
    const todo = readFileSync(path.join(repo.root, "apps/web/src/blocks/pack_todo.yml"), "utf8")
    expect(todo).toContain("apps/web/src/blocks/charts/pie/pie.ts:\n    violations:\n      - unit")
    expect((await run("check")).code).toBe(0)

    repo.write("apps/web/src/blocks/charts/pie/pie.ts", 'import { bar } from "../bar/bar.js"\nexport const pie = bar\n')
    expect((await run("check")).out).toContain("charts/pie/pie.ts:1:21  unit")
  })

  it("refuses unit globs where one unit folder holds another", async () => {
    repo = makeRepo({ ...app, ...blocks, "apps/web/src/blocks/pack.yml": 'layer: feature\nunits: ["charts/*", "charts"]\n' })
    repo.link("apps/web/node_modules/@acme/core", "packages/core")
    const result = await run("check")
    expect(result.code).toBe(2)
    expect(result.out).toContain(
      "config  apps/web/src/blocks/pack.yml units charts and charts/* overlap: unit apps/web/src/blocks/charts holds unit apps/web/src/blocks/charts/bar; make the globs pick folders that do not nest",
    )
  })

  it("shows budgets, counts and units in explain", async () => {
    kitWith("max_public_names: 2\n")
    repo.write("apps/web/src/blocks/pack.yml", 'layer: feature\nunits: ["charts/*"]\n')
    repo.write("apps/web/src/blocks/shared.ts", "export const ink = 1\n")
    const kit = await run("explain", "apps/web/src/kit")
    expect(kit.out).toContain("public names: 2 (budget 2)")
    expect(kit.out).toContain("non-test lines: 5 (no budget)")
    expect(kit.out).toContain("units: none")
    expect((await run("explain", "apps/web/src/blocks")).out).toContain("units: charts/*")
  })
})
