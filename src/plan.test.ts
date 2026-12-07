import { afterEach, describe, expect, it } from "vitest"
import { runCli } from "./cli.ts"
import { app, makeRepo, type Repo } from "./fixture.ts"

let repo: Repo
afterEach(() => repo.remove())

const core = {
  "packages/core/pack.yml": "enforce_privacy: false\n",
  "packages/core/src/index.ts":
    'export { shape as makeShape } from "./shape.js"\nexport { paint } from "./paint.js"\nexport const core = 1\n',
  "packages/core/src/shape.ts":
    'import { ink, type Pen } from "./tools/pen.js"\nexport const shape = ink\nexport type Box = { pen: Pen }\n',
  "packages/core/src/size.ts": 'import type { Pen } from "./tools/pen.js"\nexport type Size = Pen\n',
  "packages/core/src/paint.ts":
    'import { shape } from "./shape.js"\nexport { shape as again } from "./shape.js"\nexport type { Box } from "./shape.js"\nexport const paint = shape\n',
  "packages/core/src/tools/pen.ts":
    'import { paint } from "../paint.js"\nexport type Pen = typeof paint\nexport const ink = 1\n',
  "packages/core/src/tools/pen.test.ts": 'import { ink } from "./pen.js"\nexport const seen = ink\n',
  "packages/core/src/tools/rule.ts": 'import type { Box } from "../paint.js"\nexport const rule = (box: Box) => box\n',
  "apps/web/src/main.ts": 'import { makeShape, paint } from "@acme/core"\nexport const main = [makeShape, paint]\n',
}

const levels = {
  packs: ["packages/core/src/base", "packages/core/src/top"],
  files: {
    "packages/core/src/shape.ts": "packages/core/src/base/shape.ts",
    "packages/core/src/size.ts": "packages/core/src/base/size.ts",
    "packages/core/src/paint.ts": "packages/core/src/top/paint.ts",
  },
  folders: { "packages/core/src/tools": "packages/core/src/top/tools" },
}

const one = {
  packs: ["packages/core/src/all"],
  files: {},
  folders: { "packages/core/src/tools": "packages/core/src/all/tools" },
}

const run = async (argv: string[], maps: Record<string, unknown>, files: Record<string, string> = {}) => {
  repo = makeRepo({
    ...app,
    ...core,
    ...files,
    ...Object.fromEntries(Object.entries(maps).map(([file, map]) => [file, JSON.stringify(map)])),
  })
  repo.link("apps/web/node_modules/@acme/core", "packages/core")
  const out: string[] = []
  const code = await runCli(
    [...argv.map((arg) => (arg.endsWith(".json") ? `${repo.root}/${arg}` : arg)), "--root", repo.root],
    {
      out: (text) => out.push(text),
      err: (text) => out.push(text),
    },
  )
  return { code, out: out.join("\n").replaceAll(`${repo.root}/`, "") }
}

describe("plan", () => {
  it("costs a split with nothing moved: lines, imports up the order and the door each pack needs", async () => {
    const result = await run(["plan", "--map", "levels.json"], { "levels.json": levels })
    expect(result.code).toBe(0)
    expect(result.out).toBe(
      [
        "# plan levels.json",
        "",
        "2 packs under packages/core/src, bottom first; 5 files move",
        "pack                  files  lines  value out  type out  door",
        "base                      2      5          1         1     2",
        "top                       3      9          1         0     3",
        "packages/core (left)      1      3          2         0",
        "",
        "imports across packs: 5, 4 of them value",
        "imports up the order: 2, 1 of them value",
        "  packages/core/src/shape.ts -> packages/core/src/tools/pen.ts (base -> top): Pen, ink",
        "  packages/core/src/size.ts -> packages/core/src/tools/pen.ts (base -> top, type): Pen",
        "doors needed: base 2, top 3",
        "",
        "next:",
        "  fix each import up the order first, then run plan again; 0 value ones is the bar to move",
        "  ts-packwerk split --map levels.json --dry-run   every move, pack.yml, door and reroute the split makes, or what it refuses; nothing written",
        "  ts-packwerk split --map levels.json             move the files, write each nested pack's pack.yml and door, and point every import at the doors",
      ].join("\n"),
    )
  })

  it("counts a nested pack's import of a file its parent still holds as an import up the order", async () => {
    const result = await run(["plan", "--map", "one.json"], { "one.json": one })
    expect(result.out).toContain(
      [
        "imports up the order: 2, 1 of them value",
        "  packages/core/src/tools/pen.ts -> packages/core/src/paint.ts (all -> packages/core (left)): paint",
        "  packages/core/src/tools/rule.ts -> packages/core/src/paint.ts (all -> packages/core (left), type): Box",
      ].join("\n"),
    )
    expect(result.out).toContain(
      "  2 of them reach files packages/core still holds: map every file it holds other than its public files, tests included, to the same path under a nested pack listed first in packs, such as packages/core/src/core, so the parent keeps only its door",
    )
  })

  it("marks each file the parent keeps that is neither public nor read only by the parent's tests as one to map", async () => {
    const result = await run(["plan", "--map", "one.json"], { "one.json": one }, {
      "packages/core/src/sample.ts": "export const sample = 1\n",
      "packages/core/src/sample.test.ts": 'import { sample } from "./sample.js"\nexport const seen = sample\n',
    })
    expect(result.out).toContain(
      [
        "left in packages/core, to map into a nested pack: 3",
        "  packages/core/src/paint.ts, read by packages/core/src/index.ts",
        "  packages/core/src/shape.ts, read by packages/core/src/index.ts",
        "  packages/core/src/size.ts, read by no file",
      ].join("\n"),
    )
    expect(result.out).not.toContain("  packages/core/src/sample.ts,")
    const parsed = JSON.parse((await run(["plan", "--map", "one.json", "--json"], { "one.json": one })).out) as { toMap: unknown[] }
    expect(parsed.toMap).toContainEqual({ file: "packages/core/src/size.ts", pack: "packages/core", reader: null })
  })

  it("names the file behind each name a nested pack reads through its parent's door", async () => {
    const result = await run(["plan", "--map", "one.json"], { "one.json": one }, {
      "packages/core/src/tools/rule.ts": 'import { makeShape, core } from "../index.js"\nexport const rule = [makeShape, core]\n',
    })
    expect(result.out).toContain(
      "  packages/core/src/tools/rule.ts -> packages/core/src/index.ts (all -> packages/core (left)): core, makeShape from packages/core/src/shape.ts",
    )
  })

  it("gives each nested pack the dependencies and public files its pack.yml needs, tests included", async () => {
    const result = await run(["plan", "--map", "levels.json", "--json"], { "levels.json": levels }, {
      "packages/core/src/size.test.ts": 'import { rule } from "./tools/rule.js"\nexport const seen = rule\n',
    })
    const parsed = JSON.parse(result.out) as { packs: { pack: string; dependencies: string[]; public: string[] }[] }
    expect(parsed.packs.map(({ pack, dependencies, public: open }) => ({ pack, dependencies, public: open }))).toEqual([
      { pack: "packages/core/src/base", dependencies: [], public: ["shape.ts"] },
      {
        pack: "packages/core/src/top",
        dependencies: ["packages/core/src/base"],
        public: ["paint.ts", "tools/pen.ts", "tools/rule.ts"],
      },
      { pack: "packages/core", dependencies: [], public: [] },
    ])
  })

  it("names a door by what the pack exports, crosses re-exports, and skips one nobody reads", async () => {
    const result = await run(["plan", "--map", "levels.json", "--json"], { "levels.json": levels })
    const parsed = JSON.parse(result.out) as {
      packs: { pack: string; door: string[]; doorFromOutside: number; doorFromSiblings: number }[]
    }
    expect(
      parsed.packs.map(({ pack, door, doorFromOutside, doorFromSiblings }) => ({
        pack,
        door,
        doorFromOutside,
        doorFromSiblings,
      })),
    ).toEqual([
      { pack: "packages/core/src/base", door: ["Box", "shape"], doorFromOutside: 1, doorFromSiblings: 2 },
      { pack: "packages/core/src/top", door: ["Pen", "ink", "paint"], doorFromOutside: 1, doorFromSiblings: 2 },
      { pack: "packages/core", door: [], doorFromOutside: 0, doorFromSiblings: 0 },
    ])
  })

  it("refuses a map that names a file that is not there, calling the map stale", async () => {
    const result = await run(["plan", "--map", "gone.json"], {
      "gone.json": { ...levels, files: { "packages/core/src/gone.ts": "packages/core/src/base/gone.ts" } },
    })
    expect(result.code).toBe(2)
    expect(result.out).toBe(
      "map  gone.json  packages/core/src/gone.ts does not exist, nor does packages/core/src/base/gone.ts; the map is stale, so fix or remove that entry",
    )
  })

  it("plans a map that has already moved, so the pack.yml lists come from the files where they are", async () => {
    const result = await run(["plan", "--map", "moved.json", "--json"], {
      "moved.json": { ...levels, files: { ...levels.files, "packages/core/src/sized.ts": "packages/core/src/base/sized.ts" } },
    }, {
      "packages/core/src/base/sized.ts": 'import type { Pen } from "../tools/pen.js"\nexport type Size = Pen\n',
    })
    expect(result.code).toBe(0)
    repo.remove()
    const gone = await run(["plan", "--map", "gone.json"], {
      "gone.json": { ...levels, files: { "packages/core/src/gone.ts": "packages/core/src/base/gone.ts" } },
    })
    expect(gone.out).toContain("packages/core/src/gone.ts does not exist, nor does packages/core/src/base/gone.ts")
  })

  it("puts every name a re-export passes on in the door of the pack it reads from", async () => {
    const result = await run(["plan", "--map", "inner.json", "--json"], {
      "inner.json": {
        packs: ["packages/core/src/inner", "packages/core/src/outer"],
        files: {
          "packages/core/src/shape.ts": "packages/core/src/inner/shape.ts",
          "packages/core/src/paint.ts": "packages/core/src/outer/paint.ts",
          "packages/core/src/all.ts": "packages/core/src/outer/all.ts",
        },
        folders: {},
      },
    }, {
      "packages/core/src/all.ts": 'export * from "./shape.js"\n',
      "packages/core/src/shape.ts":
        'import { ink, type Pen } from "./tools/pen.js"\nexport const shape = ink\nexport type Box = { pen: Pen }\nexport const spare = 2\n',
    })
    const parsed = JSON.parse(result.out) as { packs: { pack: string; door: string[] }[] }
    expect(parsed.packs.find((item) => item.pack === "packages/core/src/inner")?.door).toEqual(["Box", "shape", "spare"])
  })
})

describe("compare", () => {
  it("puts each map's totals in its own column", async () => {
    const result = await run(["compare", "levels.json", "one.json"], { "levels.json": levels, "one.json": one })
    expect(result.code).toBe(0)
    expect(result.out).toBe(
      [
        "# compare",
        "",
        "                       levels  one",
        "packs                       2    1",
        "files that move             5    2",
        "lines, largest pack         9    5",
        "lines, smallest pack        5    5",
        "imports across packs        5    4",
        "  of them value             4    2",
        "imports up the order        2    2",
        "  of them value             1    1",
        "door names, all packs       5    2",
        "door names, widest          3    2",
        "",
        "lines per pack, bottom first:",
        "levels: base 5, top 9",
        "one: all 5",
      ].join("\n"),
    )
  })

  it("keeps two maps with the same file name apart", async () => {
    const result = await run(["compare", "x/m.json", "y/m.json", "--json"], { "x/m.json": levels, "y/m.json": one })
    expect(Object.keys(JSON.parse(result.out) as object)).toEqual(["x/m", "y/m"])
  })

  it("needs two or three maps", async () => {
    const result = await run(["compare", "one.json"], { "one.json": one })
    expect(result.code).toBe(2)
    expect(result.out).toBe("compare needs two or three map files")
  })
})
