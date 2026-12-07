import { existsSync, readFileSync, symlinkSync } from "node:fs"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { runCli } from "./cli.ts"
import { makeRepo, type Repo } from "./fixture.ts"

let repo: Repo
afterEach(() => repo.remove())

const run = async (...argv: string[]) => {
  const out: string[] = []
  const err: string[] = []
  const code = await runCli([...argv, "--root", repo.root], { out: (text) => out.push(text), err: (text) => err.push(text) })
  return { code, out: out.join("\n"), err: err.join("\n") }
}

const read = (file: string): string => readFileSync(path.join(repo.root, file), "utf8")

const has = (file: string): boolean => existsSync(path.join(repo.root, file))

const shape = [
  "layout:",
  "  - src/*.ts",
  "  - src/blocks/<need>/<block>/block.ts",
  "  - src/blocks/<need>/<block>/block.test.ts",
  "  - src/blocks/<need>/<block>/card.json",
  "  - src/blocks/<need>/<block>/notes.md",
  "  - src/blocks/<need>/<block>/sample.ts?",
  "  - src/blocks/<need>/list.ts",
  "  - package.json",
  "lists:",
  "  src/blocks/<need>/list.ts:",
  "    name: <need>",
  "    items: src/blocks/<need>/<block>/block.ts",
  "    export: <block>",
  "",
].join("\n")

const taste = {
  "packwerk.yml": 'include: ["packages/*/src/**/*.ts"]\n',
  "package.json": JSON.stringify({ name: "app", private: true }),
  "packages/taste/package.json": "{}",
  "packages/taste/pack.yml": shape,
  "packages/taste/src/index.ts": "export const taste = 1\n",
}

describe("new", () => {
  it("creates every required file a unit folder binds, leaving generated lists to generate", async () => {
    repo = makeRepo(taste)
    const result = await run("new", "packages/taste/src/blocks/show/annotated-picture")
    expect(result.code).toBe(0)
    expect(result.out.split("\n")).toEqual([
      "created packages/taste/src/blocks/show/annotated-picture/block.test.ts",
      "created packages/taste/src/blocks/show/annotated-picture/block.ts",
      "created packages/taste/src/blocks/show/annotated-picture/card.json",
      "created packages/taste/src/blocks/show/annotated-picture/notes.md",
      "write annotatedPicture in packages/taste/src/blocks/show/annotated-picture/block.ts, then run ts-packwerk generate",
    ])
    expect(read("packages/taste/src/blocks/show/annotated-picture/block.ts")).toBe("export {}\n")
    expect(read("packages/taste/src/blocks/show/annotated-picture/card.json")).toBe("{}\n")
    expect(read("packages/taste/src/blocks/show/annotated-picture/notes.md")).toBe("")
    expect(has("packages/taste/src/blocks/show/annotated-picture/sample.ts")).toBe(false)
    expect(has("packages/taste/src/blocks/show/list.ts")).toBe(false)
  })

  it("never overwrites, and a rerun creates nothing and exits 0", async () => {
    repo = makeRepo({ ...taste, "packages/taste/src/blocks/show/quote/block.ts": "export const quote = 1\n" })
    const first = await run("new", "packages/taste/src/blocks/show/quote")
    expect(first.out).not.toContain("created packages/taste/src/blocks/show/quote/block.ts")
    expect(read("packages/taste/src/blocks/show/quote/block.ts")).toBe("export const quote = 1\n")
    const again = await run("new", "packages/taste/src/blocks/show/quote")
    expect(again.code).toBe(0)
    expect(again.out).toBe("packages/taste/src/blocks/show/quote: every file packages/taste's layout needs is there; nothing created")
  })

  it("takes a file the layout describes, creating it and the unit's required files", async () => {
    repo = makeRepo(taste)
    const result = await run("new", "packages/taste/src/blocks/chart/bar/sample.ts")
    expect(result.code).toBe(0)
    expect(result.out).toContain("created packages/taste/src/blocks/chart/bar/sample.ts")
    expect(result.out).toContain("created packages/taste/src/blocks/chart/bar/block.ts")
  })

  it("writes nothing with --dry-run", async () => {
    repo = makeRepo(taste)
    const result = await run("new", "packages/taste/src/blocks/show/quote", "--dry-run")
    expect(result.code).toBe(0)
    expect(result.out).toContain("would create packages/taste/src/blocks/show/quote/block.ts")
    expect(has("packages/taste/src/blocks/show/quote/block.ts")).toBe(false)
  })

  it("answers like where for a path no layout describes", async () => {
    repo = makeRepo(taste)
    const result = await run("new", "packages/taste/src/blocks/show/quote/extra/deep")
    expect(result.code).toBe(1)
    expect(result.out).toContain("packages/taste/src/blocks/show/quote/extra/deep fits no layout")
    expect(has("packages/taste/src/blocks/show/quote/extra")).toBe(false)
  })

  it("points the layout's missing-file message at new", async () => {
    repo = makeRepo({ ...taste, "packages/taste/src/blocks/show/quote/block.ts": "export const quote = 1\n" })
    const result = await run("check")
    expect(result.out).toContain(
      "packages/taste/src/blocks/show/quote/block.test.ts is missing; packages/taste's layout needs it beside packages/taste/src/blocks/show/quote/block.ts; run ts-packwerk new packages/taste/src/blocks/show/quote",
    )
    expect((await run("new", "packages/taste/src/blocks/show/quote")).code).toBe(0)
    expect((await run("generate")).code).toBe(0)
    expect(read("packages/taste/src/blocks/show/list.ts")).toContain("export const show = [quote]")
  })
})

describe("new pack", () => {
  it("writes a pack.yml with no dependencies inside a package", async () => {
    repo = makeRepo(taste)
    const result = await run("new", "pack", "packages/taste/src/blocks/show")
    expect(result.code).toBe(0)
    expect(read("packages/taste/src/blocks/show/pack.yml")).toBe("dependencies: []\n")
    expect(result.out).toContain("wrote packages/taste/src/blocks/show/pack.yml")
    const again = await run("new", "pack", "packages/taste/src/blocks/show")
    expect(again.code).toBe(1)
    expect(again.err).toContain("packages/taste/src/blocks/show/pack.yml already exists")
  })

  it("refuses a folder in no package and no pack, and writes nothing with --dry-run", async () => {
    repo = makeRepo({ "packwerk.yml": 'include: ["**/*.ts"]\n', "loose/a.ts": "export {}\n" })
    const loose = await run("new", "pack", "loose")
    expect(loose.code).toBe(1)
    expect(loose.err).toContain("loose is in no package and no pack")
    repo.write("package.json", "{}")
    const dry = await run("new", "pack", "loose", "--dry-run")
    expect(dry.out).toContain("would write loose/pack.yml")
    expect(has("loose/pack.yml")).toBe(false)
  })

  it("names the form when the folder is missing", async () => {
    repo = makeRepo(taste)
    const result = await run("new", "pack")
    expect(result.code).toBe(2)
    expect(result.err).toBe("new pack needs a folder inside the repository, as in ts-packwerk new pack <folder>")
  })

  it("refuses a dangling symlink at pack.yml in one line", async () => {
    repo = makeRepo(taste)
    symlinkSync(path.join(repo.root, "nowhere.yml"), path.join(repo.root, "packages/taste/src/pack.yml"))
    const result = await run("new", "pack", "packages/taste/src")
    expect(result.code).toBe(1)
    expect(result.err).toBe("packages/taste/src/pack.yml is a link to nothing; remove it, then run ts-packwerk new pack packages/taste/src")
  })
})

describe("new and what is already on disk", () => {
  it("refuses a dangling symlink at a required path before writing anything", async () => {
    repo = makeRepo(taste)
    repo.write("packages/taste/src/blocks/show/quote/block.ts", "export const quote = 1\n")
    symlinkSync(path.join(repo.root, "nowhere.json"), path.join(repo.root, "packages/taste/src/blocks/show/quote/card.json"))
    const result = await run("new", "packages/taste/src/blocks/show/quote")
    expect(result.code).toBe(1)
    expect(result.err).toBe(
      "packages/taste/src/blocks/show/quote/card.json is a link to nothing; remove it, then run ts-packwerk new packages/taste/src/blocks/show/quote",
    )
    expect(has("packages/taste/src/blocks/show/quote/block.test.ts")).toBe(false)
  })

  it("says a pack with no layout cannot take new", async () => {
    repo = makeRepo({ ...taste, "packages/taste/pack.yml": "dependencies: []\n" })
    const result = await run("new", "packages/taste/src/blocks/show/quote")
    expect(result.code).toBe(1)
    expect(result.err).toBe(
      "packages/taste has no layout, and new needs one to know which files to create; add layout to packages/taste/pack.yml, or run ts-packwerk where packages/taste/src/blocks/show/quote",
    )
  })
})

const catchAll = {
  "packwerk.yml": 'include: ["p/src/**/*.ts"]\n',
  "package.json": JSON.stringify({ name: "app", private: true }),
  "p/package.json": "{}",
  "p/pack.yml": 'layout: ["**/*", "src/<a>/<b>/x.ts", "src/<a>/<b>/x.test.ts"]\n',
}

describe("new with a catch-all layout entry", () => {
  it.each(["p/src/k/m", "p/src/k/m/"])("treats %s as the unit folder its placeholders bind", async (given) => {
    repo = makeRepo(catchAll)
    const result = await run("new", given)
    expect(result.code).toBe(0)
    expect(result.out.split("\n")).toEqual(["created p/src/k/m/x.test.ts", "created p/src/k/m/x.ts"])
  })

  it("creates the siblings a file's binding fills, so check and new agree", async () => {
    repo = makeRepo(catchAll)
    const result = await run("new", "p/src/k/m/x.ts")
    expect(result.out.split("\n")).toEqual(["created p/src/k/m/x.test.ts", "created p/src/k/m/x.ts"])
    expect((await run("check")).code).toBe(0)
  })
})

describe("what a fresh agent met in review", () => {
  it("says why nothing was created when only a {} entry names the unit's files, and exits 1", async () => {
    repo = makeRepo({ "p/package.json": "{}", "p/pack.yml": "layout:\n  - src/<a>/<b>/{x.ts,x.test.ts}\n  - package.json\n" })
    const result = await run("new", "p/src/k/m")
    expect(result.code).toBe(1)
    expect(result.out).toContain("an entry with *, **, {} or a closing ? is never required")
    expect(has("p/src/k/m")).toBe(false)
  })

  it("where names the most specific entry that admits a path, not a catch-all", async () => {
    repo = makeRepo({ "p/package.json": "{}", "p/pack.yml": "layout:\n  - \"**/*\"\n  - src/<a>/<b>/x.ts\n" })
    const result = await run("where", "p/src/k/m/x.ts")
    expect(result.out).toBe("p/src/k/m/x.ts: p, layout entry src/<a>/<b>/x.ts")
  })

  it("prints the usage with exit 0 for --help and exit 2 with no command", async () => {
    repo = makeRepo({})
    expect((await run("--help")).code).toBe(0)
    expect((await run()).code).toBe(2)
  })
})
