import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, globSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { runCli } from "./cli.ts"
import { makeRepo, type Repo } from "./fixture.ts"

let repo: Repo
afterEach(() => repo.remove())

const kit = {
  "packwerk.yml": 'include:\n  - "packages/*/src/**/*.ts"\ntests: true\n',
  "package.json": JSON.stringify({ name: "root", private: true }),
  "packages/kit/package.json": JSON.stringify({ name: "@acme/kit", type: "module" }),
  "packages/kit/pack.yml": "public: [src/index.ts]\n",
  "packages/kit/src/index.ts": 'export { angle } from "./angle.js"\nexport { type Shape, draw } from "./draw.js"\nexport { helper } from "./helper.js"\n',
  "packages/kit/src/angle.ts": "export const angle = 1\nexport const hidden = 2\n",
  "packages/kit/src/angle.test.ts": 'import { angle, hidden } from "./angle.js"\nexport const seen = [angle, hidden]\n',
  "packages/kit/src/box.ts": "export type Box = { readonly w: number }\n",
  "packages/kit/src/draw.ts":
    'import { angle } from "./angle.js"\nimport type { Box } from "./box.js"\nexport type Shape = Box\nexport const draw = (): number => angle\n',
  "packages/kit/src/helper.ts": 'import * as a from "./angle.js"\nexport const helper = a.hidden\n',
}

const map = {
  packs: ["packages/kit/src/base", "packages/kit/src/paint"],
  files: {
    "packages/kit/src/angle.ts": "packages/kit/src/base/angle.ts",
    "packages/kit/src/box.ts": "packages/kit/src/base/box.ts",
    "packages/kit/src/draw.ts": "packages/kit/src/paint/draw.ts",
  },
}

const git = (...args: string[]) => execFileSync("git", ["-C", repo.root, ...args], { encoding: "utf8" })

const open = (extra: Record<string, string> = {}, given: object = map) => {
  repo = makeRepo({ ...kit, ...extra, "split.json": JSON.stringify(given) })
  git("init", "-q")
  git("config", "core.autocrlf", "false")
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

const split = (...argv: string[]) => run("split", "--map", path.join(repo.root, "split.json"), ...argv)

const read = (file: string) => readFileSync(path.join(repo.root, file), "utf8")

const tree = () =>
  Object.fromEntries(
    globSync("**/*", { cwd: repo.root, exclude: (entry) => path.basename(entry) === ".git" })
      .filter((file) => statSync(path.join(repo.root, file)).isFile())
      .sort()
      .map((file) => [file, read(file)]),
  )

const crashLoop = async () => {
  const pristine = tree()
  const runner = makeRepo({
    "crash.mjs": [
      'import fs from "node:fs"; import cp from "node:child_process"; import { syncBuiltinESMExports } from "node:module"',
      "const limit = Number(process.env.CRASH_AFTER ?? 1e9); let n = 0",
      "const wrap = (obj, name, counts) => { const orig = obj[name]; obj[name] = function (...a) {",
      '  if (counts(a)) { n++; if (n > limit) { process.stderr.write("CRASH\\n"); process.kill(process.pid, "SIGKILL") } }',
      "  return orig.apply(this, a) } }",
      'wrap(fs, "writeFileSync", () => true); wrap(fs, "renameSync", () => true); wrap(fs, "mkdirSync", () => true)',
      'wrap(cp, "execFileSync", (a) => Array.isArray(a[1]) && a[1].includes("mv"))',
      "syncBuiltinESMExports()",
    ].join("\n"),
    "cli.mjs": `const { runCli } = await import(${JSON.stringify(pathToFileURL(path.resolve("src/cli.ts")).href)})\nprocess.exitCode = await runCli(process.argv.slice(2), { out: () => {}, err: (text) => process.stderr.write(text + "\\n") })\n`,
  })
  const child = (limit: number) =>
    spawnSync("node", ["--import", pathToFileURL(path.join(runner.root, "crash.mjs")).href, path.join(runner.root, "cli.mjs"), "split", "--map", path.join(repo.root, "split.json"), "--root", repo.root], {
      encoding: "utf8",
      env: { ...process.env, CRASH_AFTER: String(limit) },
    })
  const reset = (files: Record<string, string>) => {
    git("reset", "-q", "--hard")
    git("clean", "-qfdx")
    expect(tree()).toEqual(files)
  }
  try {
    expect((await split()).code).toBe(0)
    const finished = tree()
    let limit = 0
    for (; ; limit += 1) {
      reset(pristine)
      const first = child(limit)
      if (!first.stderr.includes("CRASH")) break
      await split()
      expect([limit, tree()]).toEqual([limit, finished])
    }
    expect(limit).toBeGreaterThan(5)
  } finally {
    runner.remove()
  }
}

describe("split", () => {
  it("moves each pack's files, writes its pack.yml and door, and reroutes every import into it", async () => {
    open()
    const result = await split()
    expect(result.out).toContain("step 1 packages/kit/src/base")
    expect(result.code).toBe(0)
    expect(read("packages/kit/src/base/pack.yml")).toBe(
      "dependencies: []\nenforce_folder_privacy: true\npublic: [index.ts]\ndoor:\n  index.ts:\n    angle.ts: [angle, hidden]\n    box.ts: [Box]\n",
    )
    expect(read("packages/kit/src/base/index.ts")).toBe('export { angle, hidden } from "./angle.js"\nexport { type Box } from "./box.js"\n')
    expect(read("packages/kit/src/paint/pack.yml")).toBe(
      "dependencies: [packages/kit/src/base]\nenforce_folder_privacy: true\npublic: [index.ts]\ndoor:\n  index.ts:\n    draw.ts: [Shape, draw]\n",
    )
    expect(read("packages/kit/src/paint/draw.ts")).toBe(
      'import { angle } from "../base/index.js"\nimport type { Box } from "../base/index.js"\nexport type Shape = Box\nexport const draw = (): number => angle\n',
    )
    expect(read("packages/kit/src/index.ts")).toBe(
      'export { angle } from "./base/index.js"\nexport { type Shape, draw } from "./paint/index.js"\nexport { helper } from "./helper.js"\n',
    )
    expect(read("packages/kit/src/helper.ts")).toContain('import * as a from "./base/index.js"')
    expect(read("packages/kit/src/base/angle.test.ts")).toContain('from "./angle.js"')
    expect(read("packages/kit/pack.yml")).toBe(
      "public: [src/index.ts]\ndependencies: [packages/kit/src/base, packages/kit/src/paint]\n",
    )
    expect((await run("check")).code).toBe(0)
  })

  it("prints every move, file and reroute with --dry-run and writes nothing", async () => {
    open()
    const before = tree()
    const result = await split("--dry-run")
    expect(result.code).toBe(0)
    expect(result.out).toContain("move packages/kit/src/angle.ts -> packages/kit/src/base/angle.ts")
    expect(result.out).toContain("write packages/kit/src/base/pack.yml")
    expect(result.out).toContain("write packages/kit/src/base/index.ts: angle.ts: angle, hidden; box.ts: Box")
    expect(result.out).toContain("reroute packages/kit/src/index.ts:1 -> packages/kit/src/base/index.ts: angle")
    expect(result.out).toContain("reroute packages/kit/src/draw.ts:1 -> packages/kit/src/base/index.ts: angle")
    expect(result.out).toContain("write packages/kit/pack.yml: add packages/kit/src/base to dependencies")
    expect(tree()).toEqual(before)
  })

  it("does nothing on a rerun and says so", async () => {
    open()
    await split()
    const before = tree()
    const result = await split()
    expect(result.code).toBe(0)
    expect(result.out).toContain("step 1 packages/kit/src/base: already done")
    expect(result.out).toContain("step 2 packages/kit/src/paint: already done")
    expect(tree()).toEqual(before)
  })

  it("runs one step with --step and refuses a step whose earlier step has not run", async () => {
    open()
    const before = tree()
    const refused = await split("--step", "2")
    expect(refused.code).toBe(2)
    expect(refused.out).toContain("step 1 packages/kit/src/base has not run; run ts-packwerk split --map")
    expect(tree()).toEqual(before)
    expect((await split("--step", "1")).code).toBe(0)
    expect(existsSync(path.join(repo.root, "packages/kit/src/paint/pack.yml"))).toBe(false)
    expect(read("packages/kit/src/draw.ts")).toContain('from "./base/index.js"')
    expect((await split("--step", "2")).code).toBe(0)
    expect((await run("check")).code).toBe(0)
  })

  it("refuses an import up the order before any write, naming the map change", async () => {
    open({}, { ...map, packs: ["packages/kit/src/paint", "packages/kit/src/base"] })
    const before = tree()
    const result = await split()
    expect(result.code).toBe(2)
    expect(result.out).toContain(
      "packages/kit/src/draw.ts:1 imports packages/kit/src/angle.ts (angle), which joins packages/kit/src/base, listed after packages/kit/src/paint; fix it in code by moving what it reads into a file of packages/kit/src/paint or a pack listed before it, or in the map: map packages/kit/src/angle.ts into packages/kit/src/paint or a pack listed before it, or map packages/kit/src/draw.ts into packages/kit/src/base",
    )
    expect(tree()).toEqual(before)
  })

  it("refuses a file of the pack that imports a file its parent keeps", async () => {
    open({ "packages/kit/src/box.ts": 'import { helper } from "./helper.js"\nexport type Box = { readonly w: typeof helper }\n' })
    const before = tree()
    const result = await split()
    expect(result.code).toBe(2)
    expect(result.out).toContain(
      "packages/kit/src/box.ts:1 imports packages/kit/src/helper.ts (helper), which stays in packages/kit; fix it in code by moving what it reads into a file of packages/kit/src/base or a pack listed before it, or in the map: map packages/kit/src/helper.ts into packages/kit/src/base or a pack listed before it",
    )
    expect(tree()).toEqual(before)
  })

  it("refuses a default import of a file of the pack before any write", async () => {
    open({
      "packages/kit/src/angle.ts": "export const angle = 1\nexport const hidden = 2\nexport default angle\n",
      "packages/kit/src/helper.ts": 'import whole from "./angle.js"\nexport const helper = whole\n',
    })
    const before = tree()
    const result = await split()
    expect(result.code).toBe(2)
    expect(result.out).toContain("packages/kit/src/helper.ts:1 imports the default export of packages/kit/src/angle.ts")
    expect(tree()).toEqual(before)
  })

  it("keeps a test that reads a file its parent keeps in the parent, importing through the door", async () => {
    open({
      "packages/kit/src/angle.test.ts": 'import { angle, hidden } from "./angle.js"\nimport { helper } from "./helper.js"\nexport const seen = [angle, hidden, helper]\n',
    })
    const result = await split()
    expect(result.out).toContain(
      "keep packages/kit/src/angle.test.ts in packages/kit: it reads packages/kit/src/helper.ts, which stays there, and imports packages/kit/src/base through its door; nothing needs doing",
    )
    expect(result.code).toBe(0)
    expect(read("packages/kit/src/angle.test.ts")).toContain('import { angle, hidden } from "./base/index.js"')
    expect(existsSync(path.join(repo.root, "packages/kit/src/base/angle.test.ts"))).toBe(false)
    expect((await run("check")).code).toBe(0)
    const again = await split()
    expect(again.out).toContain("step 1 packages/kit/src/base: already done")
    expect(existsSync(path.join(repo.root, "packages/kit/src/base/angle.test.ts"))).toBe(false)
  })

  it("turns an export * of a file of the pack into its names through the door", async () => {
    open({
      "packages/kit/src/index.ts": 'export { angle } from "./angle.js"\nexport * from "./box.js"\nexport { draw } from "./draw.js"\nexport { helper } from "./helper.js"\n',
    })
    expect((await split()).code).toBe(0)
    expect(read("packages/kit/src/index.ts")).toContain('export { type Box } from "./base/index.js"\n')
    expect(read("packages/kit/src/base/pack.yml")).toContain("box.ts: [Box]")
    expect((await run("check")).code).toBe(0)
  })

  it("gives the door every name of a file whose namespace is used whole", async () => {
    open({ "packages/kit/src/helper.ts": 'import * as a from "./angle.js"\nexport const helper = Object.keys(a)\n' })
    expect((await split()).code).toBe(0)
    expect(read("packages/kit/src/base/pack.yml")).toContain("angle.ts: [angle, hidden]")
    expect(read("packages/kit/src/helper.ts")).toContain('import * as a from "./base/index.js"')
  })

  it("points the parent's declared door at the nested pack's door", async () => {
    open({
      "packages/kit/pack.yml":
        "public: [src/index.ts]\n# the kit door\ndoor:\n  src/index.ts:\n    src/angle.ts: [angle]\n    src/draw.ts: [draw, Shape]\n    src/helper.ts: [helper]\n",
      "packages/kit/src/index.ts": 'export { angle } from "./angle.js"\nexport { type Shape, draw } from "./draw.js"\nexport { helper } from "./helper.js"\n',
    })
    expect((await split()).code).toBe(0)
    expect(read("packages/kit/pack.yml")).toBe(
      "public: [src/index.ts]\n# the kit door\ndoor:\n  src/index.ts:\n    src/helper.ts: [helper]\n    src/base/index.ts: [angle]\n    src/paint/index.ts: [Shape, draw]\ndependencies: [packages/kit/src/base, packages/kit/src/paint]\n",
    )
    expect(read("packages/kit/src/index.ts")).toBe(
      'export { angle } from "./base/index.js"\nexport { helper } from "./helper.js"\nexport { type Shape, draw } from "./paint/index.js"\n',
    )
    expect((await run("check")).code).toBe(0)
  })

  it("renames in the door a name two files of the pack export, and imports it under its old name", async () => {
    open({
      "packages/kit/src/angle.ts": "export const angle = 1\nexport const hidden = 2\nexport const tone = 1\n",
      "packages/kit/src/box.ts": "export type Box = { readonly w: number }\nexport const tone = 2\n",
      "packages/kit/src/index.ts":
        'export { angle, tone } from "./angle.js"\nexport { type Shape, draw } from "./draw.js"\nexport { helper } from "./helper.js"\n',
      "packages/kit/src/helper.ts": 'import * as a from "./angle.js"\nimport { tone } from "./box.js"\nexport const helper = a.hidden + tone\n',
    })
    expect((await split()).code).toBe(0)
    expect(read("packages/kit/src/base/pack.yml")).toContain("angle.ts: [angle, hidden, tone]\n    box.ts: [Box, tone as toneFromBox]")
    expect(read("packages/kit/src/helper.ts")).toContain('import { toneFromBox as tone } from "./base/index.js"')
    expect(read("packages/kit/src/index.ts")).toContain('export { angle, tone } from "./base/index.js"')
    expect((await run("check")).code).toBe(0)
  })

  it("refuses a namespace read of a name the door renames", async () => {
    open({
      "packages/kit/src/angle.ts": "export const angle = 1\nexport const hidden = 2\nexport const tone = 1\n",
      "packages/kit/src/box.ts": "export type Box = { readonly w: number }\nexport const tone = 2\n",
      "packages/kit/src/index.ts":
        'export { angle, tone } from "./angle.js"\nexport { type Shape, draw } from "./draw.js"\nexport { helper } from "./helper.js"\n',
      "packages/kit/src/helper.ts": 'import * as b from "./box.js"\nexport const helper = b.tone\n',
    })
    const before = tree()
    const result = await split()
    expect(result.code).toBe(2)
    expect(result.out).toContain("packages/kit/src/helper.ts:1 reads tone off a namespace import of packages/kit/src/box.ts")
    expect(tree()).toEqual(before)
  })

  it("finishes a step that stopped after its move", async () => {
    open()
    const moved = path.join(repo.root, "step1.json")
    const files = Object.fromEntries(Object.entries(map.files).filter(([, to]) => to.includes("/base/")))
    repo.write("step1.json", JSON.stringify({ files }))
    expect((await run("move", "--map", moved)).code).toBe(0)
    const result = await split()
    expect(result.code).toBe(0)
    expect(result.out).toContain("step 1 packages/kit/src/base: move 0 files")
    expect(read("packages/kit/src/base/index.ts")).toBe('export { angle, hidden } from "./angle.js"\nexport { type Box } from "./box.js"\n')
    expect((await run("check")).code).toBe(0)
  })

  it("prints --json with each step", async () => {
    open()
    const result = await split("--json", "--dry-run")
    const parsed = JSON.parse(result.out) as { dryRun: boolean; steps: { pack: string; moves: unknown[] }[] }
    expect(parsed.dryRun).toBe(true)
    expect(parsed.steps.map((step) => [step.pack, step.moves.length])).toEqual([
      ["packages/kit/src/base", 3],
      ["packages/kit/src/paint", 1],
    ])
  })
  it("names the file behind each name an import up the order reads through a re-export", async () => {
    open({ "packages/kit/src/box.ts": 'import { angle } from "./index.js"\nexport type Box = { readonly w: typeof angle }\n' })
    const result = await split("--dry-run")
    expect(result.code).toBe(2)
    expect(result.out).toContain(
      "packages/kit/src/box.ts:1 imports packages/kit/src/index.ts (angle from packages/kit/src/angle.ts), which stays in packages/kit; importing a name through a re-export still counts as importing packages/kit/src/index.ts, so import each name from the file behind it; or fix it in code by moving",
    )
  })

  it("refuses a door file that holds code it does not write, before any write", async () => {
    open({ "packages/kit/src/base/index.ts": "export const own = 1\n" })
    const before = tree()
    const result = await split()
    expect(result.code).toBe(2)
    expect(result.out).toContain("packages/kit/src/base/index.ts holds code ts-packwerk does not write")
    expect(tree()).toEqual(before)
  })

  it.each([
    ["(await import(...)).default", 'export const helper = async () => (await import("./angle.js")).default\n'],
    ['ns["default"]', 'import * as a from "./angle.js"\nexport const helper = a["default"]\n'],
    ["{ default: z } = ns", 'import * as a from "./angle.js"\nconst { default: z } = a\nexport const helper = z\n'],
  ])("refuses a default export read as %s before any write", async (_, helper) => {
    open({
      "packages/kit/src/angle.ts": "export const angle = 1\nexport const hidden = 2\nexport default angle\n",
      "packages/kit/src/helper.ts": helper,
    })
    const before = tree()
    const result = await split()
    expect(result.code).toBe(2)
    expect(result.out).toContain("packages/kit/src/helper.ts:")
    expect(result.out).toContain("the default export of packages/kit/src/angle.ts")
    expect(tree()).toEqual(before)
  })

  it("refuses a map entry that lands in no listed pack", async () => {
    open({}, { ...map, files: { ...map.files, "packages/kit/src/helper.ts": "packages/kit/src/other/helper.ts" } })
    const result = await split("--dry-run")
    expect(result.code).toBe(2)
    expect(result.out).toContain(
      "packages/kit/src/helper.ts -> packages/kit/src/other/helper.ts lands in no pack listed in packs (packages/kit/src/base, packages/kit/src/paint)",
    )
  })

  it("refuses a listed pack that gets no file, in the dry run and the real run", async () => {
    open({}, { ...map, packs: [...map.packs, "packages/kit/src/empty"] })
    const before = tree()
    for (const argv of [["--dry-run"], []]) {
      const result = await split(...argv)
      expect(result.code).toBe(2)
      expect(result.out).toContain("packages/kit/src/empty gets no file from")
    }
    expect(tree()).toEqual(before)
  })

  it("answers a missing map file or a bad --step in one line that ends with the command", async () => {
    open()
    const missing = await run("split", "--map", path.join(repo.root, "nope.json"))
    expect(missing.code).toBe(2)
    expect(missing.out.split("\n")).toHaveLength(1)
    expect(missing.out).toMatch(/run ts-packwerk plan --map \S+$/)
    for (const argv of [["--step"], ["--step", "x"], ["--step", "9"]]) {
      const result = await split(...argv)
      expect(result.code).toBe(2)
      expect(result.out.split("\n")).toHaveLength(1)
      expect(result.out).toMatch(/ts-packwerk split --map \S+ --step (?:<n>|1)$/)
    }
  })

  it("writes the door's imports in the extension the moved files use when packwerk.yml sets none", async () => {
    open({
      "packages/kit/src/index.ts": 'export { angle } from "./angle.ts"\nexport { type Shape, draw } from "./draw.ts"\nexport { helper } from "./helper.ts"\n',
      "packages/kit/src/angle.test.ts": 'import { angle, hidden } from "./angle.ts"\nexport const seen = [angle, hidden]\n',
      "packages/kit/src/draw.ts":
        'import { angle } from "./angle.ts"\nimport type { Box } from "./box.ts"\nexport type Shape = Box\nexport const draw = (): number => angle\n',
      "packages/kit/src/helper.ts": 'import * as a from "./angle.ts"\nexport const helper = a.hidden\n',
    })
    expect((await split()).code).toBe(0)
    expect(read("packages/kit/src/base/index.ts")).toBe('export { angle, hidden } from "./angle.ts"\nexport { type Box } from "./box.ts"\n')
  })

  it("lists what the moves leave behind, in the dry run and the real run, ending with the cited hint", async () => {
    open({ "docs/notes.md": "Read packages/kit/src/angle.ts first.\n" })
    for (const argv of [["--dry-run"], []]) {
      const lines = (await split(...argv)).out.split("\n")
      const at = lines.indexOf("left behind, which move does not rewrite; check each by hand:")
      expect(at).toBeGreaterThan(0)
      expect(lines[at + 1]).toBe("  docs/notes.md:1  old path packages/kit/src/angle.ts  Read packages/kit/src/angle.ts first.")
      expect(lines[at + 2]).toContain("cited")
    }
  })

  it("finishes the split on a rerun after a stop at any write", { timeout: 120_000 }, async () => {
    open({ "docs/notes.md": "Read packages/kit/src/angle.ts first.\n" })
    await crashLoop()
  })

  it("finishes the split on a rerun after a stop at any write when the parent declares its door", { timeout: 120_000 }, async () => {
    open({
      "docs/notes.md": "Read packages/kit/src/angle.ts first.\n",
      "packages/kit/pack.yml":
        "public: [src/index.ts]\ndoor:\n  src/index.ts:\n    src/angle.ts: [angle]\n    src/draw.ts: all\n    src/helper.ts: [helper]\n",
      "packages/kit/src/index.ts": 'export { angle } from "./angle.js"\nexport * from "./draw.js"\nexport { helper } from "./helper.js"\n',
    })
    await crashLoop()
  })
})
