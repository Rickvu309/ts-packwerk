import { execFileSync } from "node:child_process"
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { runCli } from "./cli.ts"
import { app, makeRepo, type Repo } from "./fixture.ts"

let repo: Repo
afterEach(() => repo.remove())

const json = (value: object): string => `${JSON.stringify(value, null, 2)}\n`

const base: Record<string, string> = {
  "packwerk.yml": 'include: ["packages/*/src/**/*.ts"]\nexclude: ["**/*.test.ts"]\ntests: true\nlayers: [app, core]\n',
  "package.json": json({ name: "root", private: true, devDependencies: { vitest: "1" } }),
  "packages/core/package.json": json({
    name: "@acme/core",
    type: "module",
    exports: {
      ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
      "./testing": { types: "./dist/testing/index.d.ts", import: "./dist/testing/index.js" },
    },
  }),
  "packages/core/tsconfig.json": json({ compilerOptions: { rootDir: "src", outDir: "dist" } }),
  "packages/core/pack.yml": [
    "layer: core",
    "public:",
    "  runtime: [src/index.ts]",
    "  testing: [src/testing/index.ts]",
    "door:",
    "  src/index.ts:",
    "    src/score.ts: [pictureScore]",
    "    src/shape.ts: [Shape, area]",
    "",
  ].join("\n"),
  "packages/core/src/index.ts": 'export { pictureScore } from "./score.js"\nexport { type Shape, area } from "./shape.js"\n',
  "packages/core/src/shape.ts": "export type Shape = { side: number }\nexport const area = (shape: Shape): number => shape.side ** 2\n",
  "packages/core/src/private.ts": "export const secret = 2\n",
  "packages/core/src/score.ts": [
    'import { area } from "./shape.js"',
    'import type { Shape } from "./shape.js"',
    "export const pictureScore = (shape: Shape): number => area(shape) + 1",
    "",
  ].join("\n"),
  "packages/core/src/score.test.ts": [
    'import { expect, it } from "vitest"',
    'import { pictureScore } from "./score.js"',
    'import { sample } from "./testing/sample.js"',
    'it("scores", () => expect(pictureScore(sample)).toBe(5))',
    "",
  ].join("\n"),
  "packages/core/src/testing/index.ts": 'export { other } from "./other.js"\n',
  "packages/core/src/testing/other.ts": "export const other = 1\n",
  "packages/core/src/testing/sample.ts": "export const sample = { side: 2 }\n",
  "packages/app/package.json": json({ name: "@acme/app", type: "module", dependencies: { "@acme/core": "workspace:*" } }),
  "packages/app/pack.yml": "layer: app\ndependencies: [packages/core#runtime, packages/core#testing]\n",
  "packages/app/src/index.ts": 'export { shown } from "./show.js"\n',
  "packages/app/src/show.ts": [
    'import * as core from "@acme/core"',
    "",
    "export const shown = (side: number): number => core.pictureScore({ side }) * core.area({ side })",
    "export type Shown = core.Shape",
    "",
  ].join("\n"),
  "packages/app/src/named.ts": 'import { area, pictureScore } from "@acme/core"\nexport const named = [area, pictureScore]\n',
  "tests/exports.test.ts": 'it("lists the door", () => expect(names).toContain("pictureScore"))\n',
}

const open = (extra: Record<string, string> = {}) => {
  repo = makeRepo({ ...base, ...extra })
  repo.link("packages/app/node_modules/@acme/core", "packages/core")
  const git = (...args: string[]) => execFileSync("git", ["-C", repo.root, ...args], { encoding: "utf8" })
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

const moveScore = (...flags: string[]) => run("move", "packages/core/src/score.ts", "packages/app/src/score.ts", ...flags)

describe("move into another pack", () => {
  it("imports what it reads from the pack it left through that pack's door, and makes a private name public only when asked", async () => {
    open()
    const refused = await moveScore()
    expect(refused.code).toBe(2)
    expect(refused.out).toBe(
      "move  packages/core/src/score.test.ts:3 imports sample from packages/core/src/testing/sample.ts, which is private to packages/core; make it public in packages/core/src/testing/index.ts (run the same move with --expose to do that) or move packages/core/src/testing/sample.ts too",
    )
    expect(read("packages/core/src/score.ts")).toBe(base["packages/core/src/score.ts"])

    const moved = await moveScore("--expose")
    expect(moved.code).toBe(0)
    expect(read("packages/app/src/score.ts")).toBe(
      'import { area, type Shape } from "@acme/core"\nexport const pictureScore = (shape: Shape): number => area(shape) + 1\n',
    )
    expect(read("packages/app/src/score.test.ts")).toBe(
      [
        'import { expect, it } from "vitest"',
        'import { pictureScore } from "./score.js"',
        'import { sample } from "@acme/core/testing"',
        'it("scores", () => expect(pictureScore(sample)).toBe(5))',
        "",
      ].join("\n"),
    )
    expect(read("packages/core/src/testing/index.ts")).toBe('export { other } from "./other.js"\nexport { sample } from "./sample.js"\n')
    expect(read("packages/core/src/index.ts")).toBe('export { type Shape, area } from "./shape.js"\n')
    expect(read("packages/core/pack.yml")).not.toContain("score")
    expect(moved.out).toContain("packages/core's door no longer exports pictureScore, which moved to packages/app/src/score.ts")
    expect(moved.out).toContain("made public in packages/core/src/testing/index.ts: sample")
    const check = await run("check")
    expect(check.out).toContain("0 new violations")
    expect(check.code).toBe(0)
  })

  it("says which types a pack that enforces written types needs before a name it makes public passes check", async () => {
    open({
      "packages/core/pack.yml": base["packages/core/pack.yml"]?.replace("layer: core", "layer: core\nenforce_public_types: true") ?? "",
      "packages/core/src/testing/sample.ts": "export const side = (): number => 2\nexport const sample = { side: side() }\n",
    })
    const dry = await moveScore("--expose", "--dry-run")
    expect(dry.code).toBe(0)
    expect(dry.out).toContain(
      "packages/core enforces written types on its public names; write the types of sample in packages/core/src/testing/sample.ts, then run ts-packwerk check",
    )
  })

  it("names what a moved file re-exported whole from the pack it left", async () => {
    open({
      "packages/core/src/score.test.ts": 'import { pictureScore } from "./score.js"\nexport const scored = pictureScore\n',
      "packages/core/src/score.ts": `${base["packages/core/src/score.ts"] ?? ""}export * from "./shape.js"\n`,
    })
    expect((await moveScore()).code).toBe(0)
    expect(read("packages/app/src/score.ts")).toContain('export { type Shape, area } from "@acme/core"\n')
  })

  it("points every reader of a name that left the door at its new place, namespace reads included", async () => {
    open({ "packages/core/src/score.test.ts": 'import { pictureScore } from "./score.js"\nexport const scored = pictureScore\n' })
    expect((await moveScore()).code).toBe(0)
    expect(read("packages/app/src/show.ts")).toBe(
      [
        'import * as core from "@acme/core"',
        'import { pictureScore } from "./score.js"',
        "",
        "export const shown = (side: number): number => pictureScore({ side }) * core.area({ side })",
        "export type Shown = core.Shape",
        "",
      ].join("\n"),
    )
    expect(read("packages/app/src/named.ts")).toBe(
      'import { area } from "@acme/core"\nimport { pictureScore } from "./score.js"\nexport const named = [area, pictureScore]\n',
    )
  })

  it("lists in left behind the namespace reads it cannot rewrite and the files that name a name that left the door", async () => {
    open({
      "packages/core/src/score.test.ts": 'import { pictureScore } from "./score.js"\nexport const scored = pictureScore\n',
      "packages/app/src/whole.ts": 'import * as core from "@acme/core"\nexport const scores = "pictureScore" in core\n',
    })
    const moved = await moveScore()
    expect(moved.code).toBe(0)
    expect(moved.out).toContain(
      "packages/app/src/whole.ts:1  reads the whole namespace of @acme/core, which no longer holds pictureScore",
    )
    expect(moved.out).toContain('tests/exports.test.ts:1  name pictureScore, which left packages/core\'s door')
  })

  it("refuses a move that would leave a file of the pack it left reading a private file of another pack", async () => {
    open({
      "packages/core/src/score.test.ts": 'import { pictureScore } from "./score.js"\nexport const scored = pictureScore\n',
      "packages/core/src/rank.ts": 'import { pictureScore } from "./score.js"\nexport const rank = pictureScore\n',
    })
    const refused = await moveScore()
    expect(refused.code).toBe(2)
    expect(refused.out).toBe(
      "move  packages/core/src/rank.ts:1 imports packages/core/src/score.ts, which would move into packages/app, where packages/core may reach only a door; move packages/core/src/rank.ts too, make what it reads public in packages/app/src/index.ts (run the same move with --expose to do that), or leave packages/core/src/score.ts in packages/core",
    )
  })

  it("refuses a reader in a third pack unless the new pack's door may export the name", async () => {
    open({
      "packages/core/src/score.test.ts": 'import { pictureScore } from "./score.js"\nexport const scored = pictureScore\n',
      "packages/web/pack.yml": "layer: app\ndependencies: [packages/core, packages/app]\n",
      "packages/web/package.json": json({
        name: "@acme/web",
        type: "module",
        dependencies: { "@acme/core": "workspace:*", "@acme/app": "workspace:*" },
      }),
      "packages/web/src/page.ts": 'import { pictureScore } from "@acme/core"\nexport const page = pictureScore\n',
      "packages/app/package.json": json({
        name: "@acme/app",
        type: "module",
        exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
        dependencies: { "@acme/core": "workspace:*" },
      }),
      "packages/app/tsconfig.json": json({ compilerOptions: { rootDir: "src", outDir: "dist" } }),
    })
    repo.link("packages/web/node_modules/@acme/core", "packages/core")
    repo.link("packages/web/node_modules/@acme/app", "packages/app")
    const refused = await moveScore()
    expect(refused.code).toBe(2)
    expect(refused.out).toBe(
      "move  packages/web/src/page.ts:1 reads pictureScore from packages/core's door, and after the move it lives in packages/app, whose door does not export it; make it public in packages/app/src/index.ts (run the same move with --expose to do that) or leave packages/core/src/score.ts in packages/core",
    )
    expect((await moveScore("--expose")).code).toBe(0)
    expect(read("packages/web/src/page.ts")).toBe('import { pictureScore } from "@acme/app"\nexport const page = pictureScore\n')
    expect(read("packages/app/src/index.ts")).toBe('export { shown } from "./show.js"\nexport { pictureScore } from "./score.js"\n')
  })
})

describe("move into the pack whose door it read", () => {
  it("imports the files behind the door it read and names the door names no other pack reads any more", async () => {
    open({
      "packages/core/src/score.test.ts": 'import { pictureScore } from "./score.js"\nexport const scored = pictureScore\n',
      "packages/core/pack.yml": base["packages/core/pack.yml"]?.replace("[Shape, area]", "[Shape, area, unit]") ?? "",
      "packages/core/src/index.ts": 'export { pictureScore } from "./score.js"\nexport { type Shape, area, unit } from "./shape.js"\n',
      "packages/core/src/shape.ts": `${base["packages/core/src/shape.ts"] ?? ""}export const unit = 1\n`,
      "packages/app/src/helper.ts": 'import { unit } from "@acme/core"\nexport const helper = unit\n',
    })
    const moved = await run("move", "packages/app/src/helper.ts", "packages/core/src/helper.ts")
    expect(moved.code).toBe(0)
    expect(read("packages/core/src/helper.ts")).toBe('import { unit } from "./shape.js"\nexport const helper = unit\n')
    expect(moved.out).toContain(
      "packages/core's door exports unit, which no other pack reads after the move; to remove it, run ts-packwerk shrink packages/core",
    )
  })
})

describe("plan a move into an existing pack", () => {
  it("costs what would cross which door, in both directions", async () => {
    open({ "packages/core/src/rank.ts": 'import { pictureScore } from "./score.js"\nexport const rank = pictureScore\n' })
    repo.write("move.json", JSON.stringify({ files: { "packages/core/src/score.ts": "packages/app/src/score.ts" } }))
    const planned = await run("plan", "--map", path.join(repo.root, "move.json"))
    expect(planned.code).toBe(0)
    expect(planned.out.split("\n")).toEqual([
      `# plan ${path.join(repo.root, "move.json")}`,
      "",
      "2 files move into packs that exist: packages/core -> packages/app",
      "",
      "packages/app -> packages/core, through packages/core's doors: 3 names, 1 of them private",
      "  public: Shape, area",
      "  private, to make public or move too: sample from packages/core/src/testing/sample.ts, read by packages/core/src/score.test.ts",
      "packages/core -> packages/app: 1 file would read a moved file, which no door passes on",
      "  packages/core/src/rank.ts reads packages/core/src/score.ts",
      "names that leave packages/core's door: pictureScore",
      "  read from packages/app: packages/app/src/named.ts, packages/app/src/show.ts, which will import packages/app/src/score.ts",
      "",
      "next:",
      "  move every file that reads a moved file, or leave the file where it is",
      "  make each private name public, or let move --expose do it",
      "  ts-packwerk move --map " + path.join(repo.root, "move.json") + " --dry-run   every edit; with --expose, the names it makes public",
    ])
  })
})

describe("door budget", () => {
  it("names the pack, the budget, the count, the names added since the budget was set and both fixes", async () => {
    open()
    const git = (...args: string[]) => execFileSync("git", ["-C", repo.root, ...args], { encoding: "utf8" })
    repo.write("packages/core/pack.yml", read("packages/core/pack.yml").replace("layer: core", "layer: core\nmax_public_names: 3"))
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "budget")
    repo.write("packages/core/src/shape.ts", `${read("packages/core/src/shape.ts")}export const side = 1\n`)
    repo.write("packages/core/pack.yml", read("packages/core/pack.yml").replace("[Shape, area]", "[Shape, area, side]"))
    repo.write("packages/core/src/index.ts", read("packages/core/src/index.ts").replace("area }", "area, side }"))
    const check = await run("check")
    expect(check.code).toBe(1)
    expect(check.out).toContain(
      "door_budget  packages/core has 4 public names, over its max_public_names of 3; added since the budget was set: side; make a name private (ts-packwerk door packages/core lists the ones nobody uses), or raise max_public_names to 4 in packages/core/pack.yml",
    )
  })
})

const scoreAlone = { "packages/core/src/score.test.ts": 'import { pictureScore } from "./score.js"\nexport const scored = pictureScore\n' }

const thirdPack = {
  ...scoreAlone,
  "packages/web/pack.yml": "layer: app\ndependencies: [packages/core, packages/app]\n",
  "packages/web/package.json": json({
    name: "@acme/web",
    type: "module",
    dependencies: { "@acme/core": "workspace:*", "@acme/app": "workspace:*" },
  }),
  "packages/web/src/page.ts": 'import { pictureScore } from "@acme/core"\nexport const page = pictureScore\n',
  "packages/app/package.json": json({
    name: "@acme/app",
    type: "module",
    exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
    dependencies: { "@acme/core": "workspace:*" },
  }),
  "packages/app/tsconfig.json": json({ compilerOptions: { rootDir: "src", outDir: "dist" } }),
}

const openThird = (extra: Record<string, string> = {}) => {
  open({ ...thirdPack, ...extra })
  repo.link("packages/web/node_modules/@acme/core", "packages/core")
  repo.link("packages/web/node_modules/@acme/app", "packages/app")
}

const snapshot = () => {
  const files = execFileSync("git", ["-C", repo.root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" })
    .split("\0")
    .filter((file) => file !== "" && lstatSync(path.join(repo.root, file), { throwIfNoEntry: false })?.isFile() === true)
    .sort()
  const indexed = execFileSync("git", ["-C", repo.root, "ls-files", "-z"], { encoding: "utf8" }).split("\0").sort()
  return { files: Object.fromEntries(files.map((file) => [file, existsSync(path.join(repo.root, file)) ? read(file) : null])), indexed }
}

describe("a move that stops partway", () => {
  it("ends, when run again, in the tree an uninterrupted run makes, whichever write it stopped at, and a third run changes nothing", { timeout: 120_000 }, async () => {
    openThird()
    expect((await moveScore("--expose")).code).toBe(0)
    const whole = snapshot()
    const again = await moveScore("--expose")
    expect(again.out).toContain("nothing to move")
    expect(snapshot()).toEqual(whole)
    let stop = 0
    for (; ; stop += 1) {
      repo.remove()
      openThird()
      let steps = 0
      const out: string[] = []
      const code = await runCli(["move", "packages/core/src/score.ts", "packages/app/src/score.ts", "--expose", "--root", repo.root], {
        out: (text) => out.push(text),
        err: (text) => out.push(text),
        step: (what) => {
          if (steps === stop) throw new Error(`stopped before ${what}`)
          steps += 1
        },
      })
      if (code === 0) break
      expect(code).toBe(2)
      expect(out.join("\n")).toContain("run the same command again")
      const finished = await moveScore("--expose")
      expect(finished.code).toBe(0)
      expect(snapshot()).toEqual(whole)
      expect((await moveScore("--expose")).out).toContain("nothing to move")
      expect(snapshot()).toEqual(whole)
    }
    expect(stop).toBeGreaterThan(4)
  })

  it("refuses to finish over a file edited since it stopped, names each, and keeps the edits until the record is deleted", async () => {
    openThird()
    const stopped = await runCli(["move", "packages/core/src/score.ts", "packages/app/src/score.ts", "--expose", "--root", repo.root], {
      out: () => undefined,
      err: () => undefined,
      step: (what) => {
        if (what === "write packages/core/src/index.ts") throw new Error("disk full")
      },
    })
    expect(stopped).toBe(2)
    const written = read("packages/app/src/show.ts")
    repo.write("packages/app/src/show.ts", `${written}// by hand\n`)
    repo.write("packages/core/src/index.ts", `${read("packages/core/src/index.ts")}// by hand\n`)
    const before = snapshot()
    const rerun = await moveScore("--expose")
    expect(rerun.code).toBe(2)
    const journal = path.join(repo.root, ".git", "ts-packwerk-move.json")
    expect(rerun.out.split("\n")).toEqual([
      "move  packages/app/src/show.ts changed since the move planned its writes",
      "move  packages/core/src/index.ts changed since the move planned its writes",
      `move  a rerun would overwrite those edits, so it wrote nothing; to finish the move, undo them and run it again; to keep them, delete ${journal} and finish the move by hand`,
    ])
    expect(snapshot()).toEqual(before)
    rmSync(journal)
    expect((await run("move", "packages/core/src/private.ts", "packages/core/src/hidden.ts", "--dry-run")).out).not.toContain("stopped partway")
  })

  it("refuses a file that changes while the move plans, and leaves no record", async () => {
    openThird()
    const before = snapshot()
    const out: string[] = []
    const code = await runCli(["move", "packages/core/src/score.ts", "packages/app/src/score.ts", "--expose", "--root", repo.root], {
      out: (text) => out.push(text),
      err: (text) => out.push(text),
      step: (what) => {
        if (what === "write the journal") repo.write("packages/web/src/page.ts", `${read("packages/web/src/page.ts")}// by hand\n`)
      },
    })
    expect(code).toBe(2)
    expect(out).toEqual([
      "move  packages/web/src/page.ts changed since the move planned its writes",
      "move  something else wrote these files while the move planned, so it wrote nothing; run it again",
    ])
    const after = snapshot()
    expect(after.files["packages/web/src/page.ts"]).toBe(`${before.files["packages/web/src/page.ts"] ?? ""}// by hand\n`)
    expect({ ...after.files, "packages/web/src/page.ts": null }).toEqual({ ...before.files, "packages/web/src/page.ts": null })
    expect(existsSync(path.join(repo.root, ".git", "ts-packwerk-move.json"))).toBe(false)
  })

  it("refuses a record it cannot read instead of ignoring it", async () => {
    openThird()
    repo.write(".git/ts-packwerk-move.json", '{"key":')
    const before = snapshot()
    const refused = await moveScore("--expose")
    expect(refused.code).toBe(2)
    expect(refused.out).toMatch(/^move {2}.*ts-packwerk-move\.json holds no move record ts-packwerk can read; if no move is running, delete it and run the move again$/)
    expect(snapshot()).toEqual(before)
  })

  it("refuses another move while one that stopped is unfinished, and names it", async () => {
    openThird()
    const code = await runCli(["move", "packages/core/src/score.ts", "packages/app/src/score.ts", "--expose", "--root", repo.root], {
      out: () => undefined,
      err: () => undefined,
      step: (what) => {
        if (what.startsWith("write packages/app")) throw new Error("disk full")
      },
    })
    expect(code).toBe(2)
    const other = await run("move", "packages/core/src/private.ts", "packages/core/src/hidden.ts")
    expect(other.code).toBe(2)
    expect(other.out).toBe(
      "move  a move of packages/core/src/score.ts -> packages/app/src/score.ts with --expose stopped partway; run it again to finish it first: ts-packwerk move packages/core/src/score.ts packages/app/src/score.ts --expose",
    )
  })
})

describe("a pack the file leaves that does not enforce privacy", () => {
  it("keeps every relative import of the moved file on the file it named, inside one package", async () => {
    open({
      "packages/core/pack.yml": "layer: core\nenforce_privacy: false\n",
      "packages/core/src/index.ts": 'export { pictureScore } from "./score.js"\n',
      "packages/core/src/platform/pack.yml": "layer: core\npublic: [answer.ts, shape.ts]\n",
      "packages/core/src/platform/answer.ts": "export const answer = 42\n",
      "packages/core/src/platform/shape.ts": "export type Shape = { corners: number }\nexport const area = (shape: Shape): number => shape.corners\n",
      "packages/core/src/score.test.ts": 'import { pictureScore } from "./score.js"\nexport const scored = pictureScore\n',
    })
    const moved = await run("move", "packages/core/src/score.ts", "packages/core/src/platform/score.ts", "--expose")
    expect(moved.code).toBe(0)
    expect(read("packages/core/src/platform/score.ts")).toBe(base["packages/core/src/score.ts"]?.replaceAll("./shape.js", "../shape.js"))
    expect(read("packages/core/src/index.ts")).toBe('export { pictureScore } from "./platform/score.js"\n')
    expect(read("packages/core/src/platform/pack.yml")).toBe("layer: core\npublic: [answer.ts, shape.ts, score.ts]\n")
  })

  it("imports through the door of the pack it left when it lands in another package, never by a relative path into it", async () => {
    open({
      "packages/core/pack.yml": `${base["packages/core/pack.yml"] ?? ""}enforce_privacy: false\n`,
      "packages/core/src/weight.ts": "export const weight = 3\n",
      "packages/core/src/score.ts": `import { weight } from "./weight.js"\n${base["packages/core/src/score.ts"] ?? ""}export const heavy = weight\n`,
      "packages/core/src/score.test.ts": 'import { pictureScore } from "./score.js"\nexport const scored = pictureScore\n',
      "packages/app/src/shape.ts": "export const area = 0\nexport type Shape = string\n",
      "packages/app/src/weight.ts": "export const weight = 0\n",
    })
    const refused = await moveScore()
    expect(refused.code).toBe(2)
    expect(refused.out).toBe(
      "move  packages/core/src/score.ts:1 imports weight from packages/core/src/weight.ts, which is private to packages/core; make it public in packages/core/src/index.ts (run the same move with --expose to do that) or move packages/core/src/weight.ts too",
    )
    expect((await moveScore("--expose")).code).toBe(0)
    expect(read("packages/app/src/score.ts")).toBe(
      'import { weight, area, type Shape } from "@acme/core"\nexport const pictureScore = (shape: Shape): number => area(shape) + 1\nexport const heavy = weight\n',
    )
  })

  it("refuses a move that would turn an import nobody rewrites onto another file of the same name", async () => {
    open({
      ...scoreAlone,
      "packages/app/src/score/index.ts": "export const pictureScore = 0\n",
      "packages/app/src/board.ts": 'import { pictureScore } from "./score"\nexport const board = pictureScore\n',
    })
    const before = snapshot()
    const refused = await moveScore()
    expect(refused.code).toBe(2)
    expect(refused.out).toContain(
      'move  packages/app/src/board.ts:1 "./score" would reach packages/app/src/score.ts after the move instead of packages/app/src/score/index.ts; name that file plainly, such as "./score/index", then run the same move',
    )
    expect(snapshot()).toEqual(before)
  })
})

const openApp = (extra: Record<string, string> = {}) => {
  repo = makeRepo({ ...app, ...extra })
  repo.link("apps/web/node_modules/@acme/core", "packages/core")
  const git = (...args: string[]) => execFileSync("git", ["-C", repo.root, ...args], { encoding: "utf8" })
  git("init", "-q")
  git("add", ".")
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base")
}

describe("a pack with several public files and no door", () => {
  const grid = {
    "apps/web/src/editor/grid.ts": "export const gridStep = 8\n",
    "apps/web/src/editor/ruler.ts": 'import { gridStep } from "./grid.js"\nimport { gridStep as step } from "@/editor/grid.js"\nexport const ruler = [gridStep, step]\n',
  }

  it("makes a moved file public at its new path instead of writing a re-export into another public file", async () => {
    openApp(grid)
    const refused = await run("move", "apps/web/src/editor/grid.ts", "apps/web/src/kit/grid.ts")
    expect(refused.code).toBe(2)
    expect(refused.out).toContain(
      "move  apps/web/src/editor/ruler.ts:1 imports apps/web/src/editor/grid.ts, which would move into apps/web/src/kit, where apps/web/src/editor may reach only a public file; move apps/web/src/editor/ruler.ts too, make apps/web/src/kit/grid.ts public in apps/web/src/kit/pack.yml (run the same move with --expose to do that), or leave apps/web/src/editor/grid.ts in apps/web/src/editor",
    )
    const moved = await run("move", "apps/web/src/editor/grid.ts", "apps/web/src/kit/grid.ts", "--expose")
    expect(moved.code).toBe(0)
    expect(read("apps/web/src/kit/pack.yml")).toBe("layer: platform\npublic: [index.ts, theme.ts, grid.ts]\n")
    expect(read("apps/web/src/kit/index.ts")).toBe(app["apps/web/src/kit/index.ts"])
    expect(read("apps/web/src/kit/theme.ts")).toBe(app["apps/web/src/kit/theme.ts"])
    expect(read("apps/web/src/editor/ruler.ts")).toBe(
      'import { gridStep } from "../kit/grid.js"\nimport { gridStep as step } from "@/kit/grid.js"\nexport const ruler = [gridStep, step]\n',
    )
    expect(moved.out).toContain("made public in apps/web/src/kit: grid.ts")
    expect(moved.out).not.toContain("left behind")
    const check = await run("check")
    expect(check.out).toContain("0 new violations")
  })

  it("refuses, even with --expose, a name that would need a door the pack does not have", async () => {
    openApp({
      "apps/web/src/kit/paint.ts": "export const paint = 1\n",
      "apps/web/src/kit/tool.ts": 'import { paint } from "./paint.js"\nexport const tool = paint\n',
    })
    const refused = await run("move", "apps/web/src/kit/tool.ts", "apps/web/src/editor/tool.ts", "--expose")
    expect(refused.code).toBe(2)
    expect(refused.out).toBe(
      "move  apps/web/src/kit/tool.ts:1 imports paint from apps/web/src/kit/paint.ts, which is private to apps/web/src/kit; apps/web/src/kit has no single door to add it to (its public files are apps/web/src/kit/index.ts, apps/web/src/kit/theme.ts): make apps/web/src/kit/paint.ts public in apps/web/src/kit/pack.yml, or move apps/web/src/kit/paint.ts too",
    )
  })
})

describe("move into a nested pack", () => {
  const nested = {
    ...scoreAlone,
    "packages/core/pack.yml": [
      "layer: core",
      "dependencies: [packages/core/src/basics]",
      "public:",
      "  runtime: [src/index.ts]",
      "  testing: [src/testing/index.ts]",
      "door:",
      "  src/index.ts:",
      "    src/angle.ts: [wrapDegrees]",
      "    src/basics/index.ts: [newId]",
      "    src/score.ts: [pictureScore]",
      "    src/shape.ts: [Shape, area]",
      "",
    ].join("\n"),
    "packages/core/src/index.ts": [
      'export { wrapDegrees } from "./angle.js"',
      'export { newId } from "./basics/index.js"',
      'export { pictureScore } from "./score.js"',
      'export { type Shape, area } from "./shape.js"',
      "",
    ].join("\n"),
    "packages/core/src/basics/pack.yml": "layer: core\nenforce_folder_privacy: true\npublic: [index.ts]\ndoor:\n  index.ts:\n    ids.ts: [newId]\n",
    "packages/core/src/basics/index.ts": 'export { newId } from "./ids.js"\n',
    "packages/core/src/basics/ids.ts": 'export const newId = (): string => "id"\n',
    "packages/core/src/angle.ts": 'import { newId } from "./basics/index.js"\nexport const wrapDegrees = (degrees: number): number => degrees % 360\nexport const angleId = newId\n',
    "packages/core/src/turn.ts": 'import { wrapDegrees } from "./angle.js"\nexport const turn = wrapDegrees(450)\n',
    "packages/app/src/spin.ts": 'import { wrapDegrees } from "@acme/core"\nexport const spin = wrapDegrees(720)\n',
  }

  it("keeps the parent's door exporting the name through the nested door, and readers in other packages on the parent's door", async () => {
    open(nested)
    const refused = await run("move", "packages/core/src/angle.ts", "packages/core/src/basics/angle.ts")
    expect(refused.code).toBe(2)
    expect(refused.out).toContain("make it public in packages/core/src/basics/index.ts (run the same move with --expose to do that)")
    const moved = await run("move", "packages/core/src/angle.ts", "packages/core/src/basics/angle.ts", "--expose")
    expect(moved.code).toBe(0)
    expect(read("packages/core/src/basics/angle.ts")).toBe(
      'import { newId } from "./ids.js"\nexport const wrapDegrees = (degrees: number): number => degrees % 360\nexport const angleId = newId\n',
    )
    expect(read("packages/core/src/basics/index.ts")).toBe('export { newId } from "./ids.js"\nexport { wrapDegrees } from "./angle.js"\n')
    expect(read("packages/core/src/basics/pack.yml")).toBe(
      "layer: core\nenforce_folder_privacy: true\npublic: [index.ts]\ndoor:\n  index.ts:\n    angle.ts: [wrapDegrees]\n    ids.ts: [newId]\n",
    )
    expect(read("packages/core/src/index.ts")).toBe(
      [
        'export { wrapDegrees } from "./basics/index.js"',
        'export { newId } from "./basics/index.js"',
        'export { pictureScore } from "./score.js"',
        'export { type Shape, area } from "./shape.js"',
        "",
      ].join("\n"),
    )
    expect(read("packages/core/pack.yml")).toContain("    src/basics/index.ts: [newId, wrapDegrees]\n")
    expect(read("packages/core/pack.yml")).not.toContain("src/angle.ts")
    expect(read("packages/core/src/turn.ts")).toBe('import { wrapDegrees } from "./basics/index.js"\nexport const turn = wrapDegrees(450)\n')
    expect(read("packages/app/src/spin.ts")).toBe(nested["packages/app/src/spin.ts"])
    expect(moved.out).not.toContain("no longer exports")
    const check = await run("check")
    expect(check.out).toContain("0 new violations")
  })

  it("refuses a moved file that would read its new pack's parent", async () => {
    open({
      ...nested,
      "packages/core/src/angle.ts": `import { area } from "./shape.js"\n${nested["packages/core/src/angle.ts"]}export const square = area\n`,
    })
    const refused = await run("move", "packages/core/src/angle.ts", "packages/core/src/basics/angle.ts", "--expose")
    expect(refused.code).toBe(2)
    expect(refused.out).toBe(
      "move  packages/core/src/angle.ts:1 reads area from packages/core/src/shape.ts, which stays in packages/core, the pack that holds packages/core/src/basics; a nested pack never imports its parent: move packages/core/src/shape.ts into packages/core/src/basics too, or leave packages/core/src/angle.ts in packages/core",
    )
  })

  it("never writes a relative path into another package", async () => {
    openThird({
      "packages/app/package.json": json({
        name: "@acme/app",
        type: "module",
        exports: { "./other": "./dist/other.js" },
        dependencies: { "@acme/core": "workspace:*" },
      }),
    })
    const refused = await moveScore("--expose")
    expect(refused.out).toBe(
      "move  packages/web/src/page.ts:1 would import packages/app/src/index.ts, in another package, and packages/app/package.json exports no path to it; add it to that package's exports, then run the same move",
    )
  })
})

describe("readers of a whole namespace", () => {
  it("are listed whenever a name leaves the namespace's door, even when they never write the name", async () => {
    open({
      ...scoreAlone,
      "packages/app/src/whole.ts": 'import * as core from "@acme/core"\nconst keys = (value: object): string[] => Object.keys(value)\nexport const all = keys(core)\n',
    })
    repo.write("move.json", JSON.stringify({ files: { "packages/core/src/score.ts": "packages/app/src/score.ts" } }))
    const planned = await run("plan", "--map", path.join(repo.root, "move.json"))
    expect(planned.out).toContain("  read whole from packages/app: packages/app/src/whole.ts; check what each needs")
    const moved = await moveScore()
    expect(moved.code).toBe(0)
    expect(moved.out).toContain("packages/app/src/whole.ts:1  reads the whole namespace of @acme/core, which no longer holds pictureScore")
  })
})

describe("what --expose would cost, said before it writes", () => {
  it("refuses to push a door over its budget unless asked", async () => {
    openThird({ "packages/app/pack.yml": "layer: app\nmax_public_names: 1\ndependencies: [packages/core#runtime, packages/core#testing]\n" })
    const before = snapshot()
    const refused = await moveScore("--expose")
    expect(refused.code).toBe(2)
    expect(refused.out).toBe(
      "move  packages/app would have 2 public names, over its max_public_names of 1, once move makes pictureScore public; make a name private, raise max_public_names in packages/app/pack.yml, or add --allow-violations to write it and let check report it",
    )
    expect(snapshot()).toEqual(before)
    const moved = await moveScore("--expose", "--allow-violations")
    expect(moved.code).toBe(0)
    expect(moved.out).toContain("packages/app would have 2 public names, over its max_public_names of 1")
  })

  it("refuses an import up a layer unless asked, and names a package.json dependency it needs", async () => {
    openThird({
      "packages/web/pack.yml": "layer: core\ndependencies: [packages/core, packages/app]\n",
      "packages/web/package.json": json({ name: "@acme/web", type: "module", dependencies: { "@acme/core": "workspace:*" } }),
    })
    const refused = await moveScore("--expose")
    expect(refused.code).toBe(2)
    expect(refused.out).toBe(
      "move  packages/web/src/page.ts:1 would import packages/app (layer app), above packages/web (layer core); leave packages/core/src/score.ts in packages/core, or add --allow-violations to write it and let check report it",
    )
    const moved = await moveScore("--expose", "--allow-violations")
    expect(moved.code).toBe(0)
    expect(moved.out).toContain("packages/web/package.json does not list @acme/app, which packages/web/src/page.ts would import; add it to dependencies")
  })

  it("writes the door's import in the style the pack already uses, and names moved files by their new path in a dry run", async () => {
    openThird({
      "packages/app/src/index.ts": "export const version = 1\n",
      "packages/app/src/show.ts": 'import { named } from "./named"\nexport const shown = named\n',
    })
    const dry = await moveScore("--expose", "--dry-run")
    expect(dry.code).toBe(0)
    expect(dry.out).toContain("packages/app/src/score.ts:1")
    expect(dry.out).not.toContain("packages/core/src/score.ts:1")
    expect((await moveScore("--expose")).code).toBe(0)
    expect(read("packages/app/src/index.ts")).toBe('export const version = 1\nexport { pictureScore } from "./score"\n')
  })

  it("writes a relative door path with forward slashes from a folder below the door", async () => {
    openThird()
    const moved = await run("move", "packages/core/src/score.ts", "packages/app/src/deep/score.ts", "--expose")
    expect(moved.code).toBe(0)
    expect(read("packages/app/src/index.ts")).toBe('export { shown } from "./show.js"\nexport { pictureScore } from "./deep/score.js"\n')
    expect(read("packages/app/src/show.ts")).toContain('import { pictureScore } from "./deep/score.js"')
  })
})

describe("a public list written over several lines", () => {
  it("gains the moved file on a line of its own", async () => {
    openApp({
      "apps/web/src/kit/pack.yml": "layer: platform\npublic:\n  runtime:\n    [\n      index.ts,\n      theme.ts,\n    ]\n",
      "apps/web/src/editor/grid.ts": "export const gridStep = 8\n",
      "apps/web/src/editor/ruler.ts": 'import { gridStep } from "./grid.js"\nexport const ruler = gridStep\n',
    })
    expect((await run("move", "apps/web/src/editor/grid.ts", "apps/web/src/kit/grid.ts", "--expose")).code).toBe(0)
    expect(read("apps/web/src/kit/pack.yml")).toBe("layer: platform\npublic:\n  runtime:\n    [\n      index.ts,\n      theme.ts,\n      grid.ts,\n    ]\n")
  })
})
