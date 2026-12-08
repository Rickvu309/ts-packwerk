import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { runCli } from "./cli.ts"
import { makeRepo, type Repo } from "./fixture.ts"
import { matcherOf } from "./placeholders.ts"

let repo: Repo | undefined
afterEach(() => repo?.remove())

const config = 'include: ["**/*.ts"]\nlayers: [platform]\n'

const kit = {
  "packwerk.yml": config,
  "kit/pack.yml":
    "# the kit\nlayer: platform\npublic: [src/index.ts]\ndoor:\n  src/index.ts:\n    src/matrix.ts: [Matrix, apply as applyMatrix, identity]\n    src/theme.ts: [Theme, paint]\n    src/sizes/*.ts: all\n",
  "kit/src/matrix.ts":
    "export type Matrix = number[]\nexport const apply = (m: Matrix) => m\nexport const identity: Matrix = []\nexport const hidden = 1\n",
  "kit/src/theme.ts": "export interface Theme { ink: string }\nexport const paint = 1\n",
  "kit/src/sizes/small.ts": "export const small = 1\n",
  "kit/src/sizes/large.ts": "export const large = 2\n",
  "kit/src/sizes/large.test.ts": "export const spec = 1\n",
}

const run = async (...argv: string[]) => {
  const out: string[] = []
  const err: string[] = []
  const code = await runCli([...argv, "--root", repo?.root ?? ""], { out: (text) => out.push(text), err: (text) => err.push(text) })
  return { code, out: out.join("\n"), err: err.join("\n") }
}

const fresh = (...argv: string[]) => {
  const found = spawnSync(process.execPath, [path.join(import.meta.dirname, "cli.ts"), ...argv, "--root", repo?.root ?? ""], {
    encoding: "utf8",
  })
  return { code: found.status, out: found.stdout, err: found.stderr }
}

const read = (file: string): string => readFileSync(path.join(repo?.root ?? "", file), "utf8")

const door =
  'export { type Matrix, apply as applyMatrix, identity } from "./matrix.js"\nexport * from "./sizes/large.js"\nexport * from "./sizes/small.js"\nexport { type Theme, paint } from "./theme.js"\n'

describe("placeholders", () => {
  it("match one path piece without a dot and bind each name", () => {
    const template = matcherOf("src/<need>/<block>/block.ts")
    expect({ ...template.match("src/show/annotated-picture/block.ts") }).toEqual({ need: "show", block: "annotated-picture" })
    expect(template.match("src/show/a/b/block.ts")).toBeUndefined()
    expect(template.match("src/show/a.b/block.ts")).toBeUndefined()
  })
})

describe("generate a door", () => {
  it("writes one sorted statement per source, marks type-only names, follows globs and skips tests", async () => {
    repo = makeRepo(kit)
    const result = await run("generate")
    expect(result).toMatchObject({ code: 0 })
    expect(result.out).toContain("wrote kit/src/index.ts: it does not exist")
    expect(read("kit/src/index.ts")).toBe(door)
  })

  it("keeps the source extension or drops it as import_extension says", async () => {
    repo = makeRepo({ ...kit, "packwerk.yml": `${config}import_extension: none\n` })
    await run("generate")
    expect(read("kit/src/index.ts")).toContain('from "./matrix"\n')
    repo.write("packwerk.yml", `${config}import_extension: ts\n`)
    repo.write("kit/src/index.ts", "")
    await run("generate")
    expect(read("kit/src/index.ts")).toContain('from "./matrix.ts"\n')
  })

  it("puts one name per line when a statement passes 120 characters", async () => {
    const names = Array.from({ length: 12 }, (_, index) => `aLongExportedName${String(index)}`)
    repo = makeRepo({
      "packwerk.yml": config,
      "kit/pack.yml": `door:\n  index.ts:\n    names.ts: [${names.join(", ")}]\n`,
      "kit/names.ts": names.map((name) => `export const ${name} = 1\n`).join(""),
      "kit/index.ts": "",
    })
    await run("generate")
    expect(read("kit/index.ts")).toBe(`export {\n${names.sort().map((name) => `  ${name},\n`).join("")}} from "./names.js"\n`)
  })

  it("writes nothing when the file is current, even after a formatter reflows it", async () => {
    repo = makeRepo(kit)
    await run("generate")
    repo.write("kit/src/index.ts", door.replace("{ type Matrix, apply as applyMatrix, identity }", "{\n  type Matrix,\n  apply as applyMatrix,\n  identity,\n}") + "\n")
    const again = await run("generate")
    expect(again.out).toBe("0 written, 1 current")
    expect(read("kit/src/index.ts")).toContain("  identity,\n")
    expect((await run("check")).code).toBe(0)
  })

  it("prints what it would write and writes nothing with --dry-run", async () => {
    repo = makeRepo(kit)
    const result = await run("generate", "--dry-run", "--json")
    expect(JSON.parse(result.out)).toEqual({
      dryRun: true,
      written: [{ file: "kit/src/index.ts", difference: "it does not exist" }],
      current: [],
    })
    expect(existsSync(path.join(repo.root, "kit/src/index.ts"))).toBe(false)
  })

  it("refuses with exit 2 and writes nothing when a source lacks a name, a glob matches nothing, a name comes twice, or the door is private", async () => {
    repo = makeRepo({
      ...kit,
      "kit/pack.yml":
        "public: [src/index.ts]\ndoor:\n  src/index.ts:\n    src/matrix.ts: [Matrix, gone, paint]\n    src/theme.ts: [paint]\n    src/none/*.ts: all\n  src/other.ts:\n    src/theme.ts: [Theme]\n",
    })
    const result = await run("generate")
    expect(result.code).toBe(2)
    expect(result.err.split("\n")).toEqual([
      "kit/pack.yml door kit/src/index.ts: kit/src/matrix.ts does not export gone; remove it from the door or export it from kit/src/matrix.ts; then run ts-packwerk generate",
      "kit/pack.yml door kit/src/index.ts: kit/src/matrix.ts does not export paint; remove it from the door or export it from kit/src/matrix.ts; then run ts-packwerk generate",
      "kit/pack.yml door kit/src/index.ts: the glob kit/src/none/*.ts matches no file; fix it in kit/pack.yml; then run ts-packwerk generate",
      "kit/pack.yml door kit/src/other.ts: it is not one of kit's public files; add it to public in kit/pack.yml; then run ts-packwerk generate",
    ])
    expect(existsSync(path.join(repo.root, "kit/src/index.ts"))).toBe(false)
  })

  it("refuses two sources that export one name into one door", async () => {
    repo = makeRepo({
      ...kit,
      "kit/pack.yml": "public: [src/index.ts]\ndoor:\n  src/index.ts:\n    src/matrix.ts: [apply as paint]\n    src/theme.ts: [paint]\n",
    })
    const result = await run("generate")
    expect(result).toMatchObject({ code: 2 })
    expect(result.err).toBe(
      "kit/pack.yml door kit/src/index.ts: paint comes from both kit/src/matrix.ts and kit/src/theme.ts; keep one in kit/pack.yml; then run ts-packwerk generate",
    )
  })
})

describe("rule generated", () => {
  it("fails a missing door and a door whose declaration changed, naming the difference and the command", async () => {
    repo = makeRepo(kit)
    const missing = await run("check")
    expect(missing.code).toBe(1)
    expect(missing.out).toContain("kit/src/index.ts  generated  kit/src/index.ts is stale: it does not exist; run ts-packwerk generate")
    await run("generate")
    expect((await run("check")).code).toBe(0)
    repo.write("kit/pack.yml", read("kit/pack.yml").replace("[Theme, paint]", "[Theme]"))
    const stale = await run("check")
    expect(stale.code).toBe(1)
    expect(stale.out).toContain(
      "kit/src/index.ts is stale: it exports paint from kit/src/theme.ts, which kit/pack.yml door does not list; run ts-packwerk generate",
    )
  })

  it("fails a hand edit that adds a local export or changes a type mark", async () => {
    repo = makeRepo(kit)
    await run("generate")
    repo.write("kit/src/index.ts", door.replace("type Theme", "Theme"))
    expect((await run("check")).out).toContain(
      "is stale: it exports Theme from kit/src/theme.ts where kit/pack.yml door gives type Theme from kit/src/theme.ts",
    )
    repo.write("kit/src/index.ts", `${door}export const extra = 1\n`)
    expect((await run("check")).out).toContain("is stale: line 5 exports extra that ts-packwerk does not write")
  })

  it("is not recorded by update-todo --all", async () => {
    repo = makeRepo(kit)
    const result = await run("update-todo", "--all")
    expect(result.code).toBe(1)
    expect(result.err).toContain("generated  kit/src/index.ts is stale")
  })
})

describe("generate --adopt", () => {
  const hand = {
    "packwerk.yml": config,
    "kit/pack.yml": "# keep me\nlayer: platform # and me\npublic: [src/index.ts]\n",
    "kit/src/matrix.ts": kit["kit/src/matrix.ts"],
    "kit/src/theme.ts": kit["kit/src/theme.ts"],
    "kit/src/sizes/small.ts": kit["kit/src/sizes/small.ts"],
    "kit/src/index.ts":
      'export { identity, apply as applyMatrix } from "./matrix.js"\nexport type { Matrix } from "./matrix.js"\nexport * from "./sizes/small.js"\nexport { type Theme, paint } from "./theme.js"\n',
  }

  it("writes the door entry into pack.yml, keeps its comments, and generate then keeps every name", async () => {
    repo = makeRepo(hand)
    const before = await run("door", "kit", "--json")
    const adopted = await run("generate", "--adopt", "kit/src/index.ts")
    expect(adopted).toMatchObject({ code: 0, out: "kit/pack.yml wrote door src/index.ts: 3 sources, 5 names; run ts-packwerk generate kit" })
    expect(read("kit/pack.yml")).toBe(
      "# keep me\nlayer: platform # and me\npublic: [src/index.ts]\ndoor:\n  src/index.ts:\n    src/matrix.ts: [Matrix, apply as applyMatrix, identity]\n    src/sizes/small.ts: all\n    src/theme.ts: [Theme, paint]\n",
    )
    expect((await run("generate", "--adopt", "kit/src/index.ts")).out).toContain("already holds")
    expect((await run("generate", "kit")).out).toBe("0 written, 1 current")
    repo.write("kit/src/index.ts", "")
    expect((await run("generate", "kit")).out).toContain("1 written, 0 current")
    const after = await run("door", "kit", "--json")
    const names = (text: string) =>
      (JSON.parse(text) as { interfaces: { names: { name: string; from: string; type: boolean }[] }[] }).interfaces
        .flatMap((face) => face.names.map((item) => `${item.type ? "type " : ""}${item.name} from ${item.from}`))
        .sort()
    expect(names(after.out)).toEqual(names(before.out))
    expect(names(after.out)).toHaveLength(6)
  })

  it("refuses a door with a local export, naming the line, and writes nothing", async () => {
    repo = makeRepo({ ...hand, "kit/src/index.ts": `${hand["kit/src/index.ts"]}export const local = 1\n` })
    const result = await run("generate", "--adopt", "kit/src/index.ts")
    expect(result.code).toBe(2)
    expect(result.err).toBe(
      "kit/src/index.ts:5 exports local declared in the door itself, which a door declaration cannot express; move it into a source file and re-export it; then run ts-packwerk generate --adopt kit/src/index.ts",
    )
    expect(read("kit/pack.yml")).toBe(hand["kit/pack.yml"])
  })
})

describe("generate lists", () => {
  const blocks = {
    "packwerk.yml": config,
    "taste/pack.yml":
      "lists:\n  blocks/<need>/list.ts:\n    name: <need>\n    items: blocks/<need>/<block>/block.ts\n    export: <block>\n",
    "taste/blocks/show/annotated-picture/block.ts": "export const annotatedPicture = 1\n",
    "taste/blocks/show/kpi/block.ts": "export const kpi = 1\n",
    "taste/blocks/data-chart/bar/block.ts": "export const bar = 1\n",
  }

  it("writes one list per need, items sorted, each imported by its export", async () => {
    repo = makeRepo(blocks)
    expect((await run("generate")).code).toBe(0)
    expect(read("taste/blocks/show/list.ts")).toBe(
      'import { annotatedPicture } from "./annotated-picture/block.js"\nimport { kpi } from "./kpi/block.js"\n\nexport const show = [annotatedPicture, kpi]\n',
    )
    expect(read("taste/blocks/data-chart/list.ts")).toBe('import { bar } from "./bar/block.js"\n\nexport const dataChart = [bar]\n')
    expect((await run("check")).code).toBe(0)
  })

  it("imports a literal export under the item name, or the default", async () => {
    repo = makeRepo({
      ...blocks,
      "taste/pack.yml": blocks["taste/pack.yml"].replace("export: <block>", "export: block"),
      "taste/blocks/show/kpi/block.ts": "export const block = 1\n",
    })
    const literal = await run("generate", "taste")
    expect(literal.err).toContain(
      "taste/pack.yml lists taste/blocks/<need>/list.ts: taste/blocks/show/annotated-picture/block.ts does not export block",
    )
    repo.write("taste/blocks/show/annotated-picture/block.ts", "export const block = 1\n")
    repo.write("taste/blocks/data-chart/bar/block.ts", "export const block = 1\n")
    await run("generate", "taste")
    expect(read("taste/blocks/show/list.ts")).toContain('import { block as kpi } from "./kpi/block.js"\n')
    repo.write("taste/pack.yml", blocks["taste/pack.yml"].replace("export: <block>", "export: default"))
    repo.write("taste/blocks/data-chart/bar/block.ts", "export default 1\n")
    await run("generate", "taste", "--dry-run")
    expect(read("taste/blocks/data-chart/list.ts")).toContain("import { block as bar }")
    repo.write("taste/blocks/show/annotated-picture/block.ts", "export default 1\n")
    repo.write("taste/blocks/show/kpi/block.ts", "export default 1\n")
    await run("generate", "taste")
    expect(read("taste/blocks/data-chart/list.ts")).toBe('import bar from "./bar/block.js"\n\nexport const dataChart = [bar]\n')
  })

  it("fails check when a new item file arrives, and generate brings the list current", { timeout: 30_000 }, async () => {
    repo = makeRepo(blocks)
    await run("generate")
    repo.write("taste/blocks/show/chart/block.ts", "export const chart = 1\n")
    const stale = fresh("check")
    expect(stale.out).toContain(
      "taste/blocks/show/list.ts is stale: item 2 is kpi (from taste/blocks/show/kpi/block.ts), not chart (from taste/blocks/show/chart/block.ts); run ts-packwerk generate",
    )
    fresh("generate")
    expect(read("taste/blocks/show/list.ts")).toContain("export const show = [annotatedPicture, chart, kpi]\n")
    writeFileSync(path.join(repo.root, "taste/blocks/show/list.ts"), read("taste/blocks/show/list.ts").replace("[annotatedPicture, chart, kpi]", "[\n  annotatedPicture,\n  chart,\n  kpi,\n]"))
    expect(fresh("check").code).toBe(0)
  })

  it("refuses a list declaration whose items lack the list file's placeholders", async () => {
    repo = makeRepo({ ...blocks, "taste/pack.yml": "lists:\n  blocks/<need>/list.ts:\n    name: all\n    items: blocks/<block>.ts\n    export: <block>\n" })
    const result = await run("generate")
    expect(result.code).toBe(2)
    expect(result.err).toContain("config  taste/pack.yml lists.blocks/<need>/list.ts items must hold every placeholder of the list file; it lacks <need>")
  })
})

describe("generate reads every file the repository holds", () => {
  it("lists item files that include leaves out", async () => {
    repo = makeRepo({
      "packwerk.yml": 'include: ["app/**/*.ts"]\n',
      "taste/pack.yml": "lists:\n  list.ts:\n    name: blocks\n    items: blocks/<block>.ts\n    export: <block>\n",
      "taste/blocks/kpi.ts": "export const kpi = 1\n",
    })
    expect((await run("generate")).code).toBe(0)
    expect(read("taste/list.ts")).toBe('import { kpi } from "./blocks/kpi.js"\n\nexport const blocks = [kpi]\n')
  })
})

describe("generate never loses code", () => {
  it("refuses with exit 2 to overwrite a declared file that holds code of its own, and writes nothing", async () => {
    repo = makeRepo({ ...kit, "kit/src/index.ts": `${door}export const local = () => 1\n` })
    const result = await run("generate")
    expect(result).toMatchObject({ code: 2, out: "" })
    expect(result.err).toBe(
      "kit/src/index.ts holds code ts-packwerk does not write (line 5 exports local that ts-packwerk does not write); move that code into a source file or delete kit/src/index.ts, then run ts-packwerk generate",
    )
    expect(read("kit/src/index.ts")).toContain("export const local")
  })

  it("rewrites a door left broken by a merge conflict", async () => {
    repo = makeRepo({ ...kit, "kit/src/index.ts": `<<<<<<< ours\n${door}=======\n${door}>>>>>>> theirs\n` })
    expect((await run("generate")).code).toBe(0)
    expect(read("kit/src/index.ts")).toBe(door)
  })
})

describe("generate reads the meaning a reviewer would", () => {
  const one = (pack: string, files: Readonly<Record<string, string>>) => ({ "packwerk.yml": config, "kit/pack.yml": pack, ...files })

  it("counts export type * as stale when the door says all, and writes export *", async () => {
    repo = makeRepo(
      one("public: [src/index.ts]\ndoor:\n  src/index.ts:\n    src/a.ts: all\n", {
        "kit/src/a.ts": "export const a = 1\nexport type T = 1\n",
        "kit/src/index.ts": 'export type * from "./a.js"\n',
      }),
    )
    expect((await run("check")).out).toContain(
      "kit/src/index.ts is stale: it exports the types of everything from kit/src/a.ts where kit/pack.yml door gives everything from kit/src/a.ts",
    )
    await run("generate")
    expect(read("kit/src/index.ts")).toBe('export * from "./a.js"\n')
    expect((await run("generate")).out).toBe("0 written, 1 current")
  })

  it("counts a type import in a list as stale", async () => {
    repo = makeRepo(
      one("lists:\n  list.ts:\n    name: blocks\n    items: blocks/<block>.ts\n    export: <block>\n", {
        "kit/blocks/kpi.ts": "export const kpi = 1\n",
        "kit/list.ts": 'import type { kpi } from "./blocks/kpi.js"\n\nexport const blocks = [kpi]\n',
      }),
    )
    expect((await run("check")).out).toContain("kit/list.ts is stale: line 1 imports kpi as a type, and a list holds values")
    await run("generate")
    expect(read("kit/list.ts")).toBe('import { kpi } from "./blocks/kpi.js"\n\nexport const blocks = [kpi]\n')
  })

  it("counts an empty list file as stale, not as code of its own", async () => {
    repo = makeRepo(
      one("lists:\n  list.ts:\n    name: blocks\n    items: blocks/<block>.ts\n    export: <block>\n", {
        "kit/blocks/kpi.ts": "export const kpi = 1\n",
        "kit/list.ts": "",
      }),
    )
    expect(await run("generate")).toMatchObject({ code: 0, out: "wrote kit/list.ts: it holds no list\n1 written, 0 current" })
  })

  it("never reads a generated file as an item", async () => {
    repo = makeRepo(
      one("lists:\n  src/<group>/index.ts:\n    name: index\n    items: src/<group>/<item>.ts\n    export: <item>\n", {
        "kit/src/shapes/circle.ts": "export const circle = 1\n",
        "kit/src/shapes/square.ts": "export const square = 1\n",
      }),
    )
    await run("generate")
    expect(read("kit/src/shapes/index.ts")).toBe(
      'import { circle } from "./circle.js"\nimport { square } from "./square.js"\n\nexport const index = [circle, square]\n',
    )
    expect((await run("generate")).out).toBe("0 written, 1 current")
  })

  it("reaches the fixed point in one run when a door covers a list or another door written in the same run", async () => {
    repo = makeRepo(
      one(
        "public: [src/index.ts, src/inner.ts]\ndoor:\n  src/index.ts:\n    src/*/list.ts: all\n    src/inner.ts: all\n  src/inner.ts:\n    src/a.ts: [a, T]\nlists:\n  src/<group>/list.ts:\n    name: <group>\n    items: src/<group>/<item>/shape.ts\n    export: shape\n",
        {
          "kit/src/a.ts": "export const a = 1\nexport type T = 1\n",
          "kit/src/shapes/circle/shape.ts": "export const shape = 1\n",
        },
      ),
    )
    expect((await run("generate")).out).toContain("3 written, 0 current")
    expect(read("kit/src/index.ts")).toBe('export * from "./inner.js"\nexport * from "./shapes/list.js"\n')
    expect((await run("generate")).out).toBe("0 written, 3 current")
    expect((await run("check")).code).toBe(0)
  })

  it("refuses doors that cover each other with exit 2", async () => {
    repo = makeRepo(
      one("public: [src/index.ts, src/sub/index.ts]\ndoor:\n  src/index.ts:\n    src/sub/index.ts: all\n  src/sub/index.ts:\n    src/*.ts: all\n", {
        "kit/src/a.ts": "export const a = 1\n",
      }),
    )
    const result = await run("generate")
    expect(result.code).toBe(2)
    expect(result.err).toBe(
      "kit/pack.yml door kit/src/index.ts: it reads kit/src/sub/index.ts, which reads kit/src/index.ts back; drop one of the two sources in kit/pack.yml, then run ts-packwerk generate",
    )
  })

  it("refuses a target under a file or on a folder before writing anything", async () => {
    repo = makeRepo(
      one("public: [src/aa.ts, src/zz/a.ts/index.ts, src/dir]\ndoor:\n  src/aa.ts:\n    src/a.ts: [a]\n  src/zz/a.ts/index.ts:\n    src/a.ts: [a]\n  src/dir:\n    src/a.ts: [a]\n", {
        "kit/src/a.ts": "export const a = 1\n",
        "kit/src/zz/a.ts": "export const z = 1\n",
        "kit/src/dir/x.ts": "export const x = 1\n",
      }),
    )
    const result = await run("generate")
    expect(result.code).toBe(2)
    expect(result.err.split("\n")).toEqual([
      "kit/pack.yml door kit/src/zz/a.ts/index.ts: kit/src/zz/a.ts is a file, so nothing can be written under it; change the path in kit/pack.yml; then run ts-packwerk generate",
      "kit/pack.yml door kit/src/dir: it is a folder; change the path in kit/pack.yml; then run ts-packwerk generate",
    ])
    expect(existsSync(path.join(repo.root, "kit/src/aa.ts"))).toBe(false)
    const check = await run("check")
    expect(check.code).toBe(1)
    expect(check.out).toContain("kit/src/dir: it is a folder")
  })
})

describe("check reads a folder named like a source file", () => {
  it("reports a door that is a folder instead of failing to read it", async () => {
    repo = makeRepo({
      "packwerk.yml": config,
      "kit/pack.yml": "public: [src/index.ts]\ndoor:\n  src/index.ts:\n    src/a.ts: [a]\n",
      "kit/src/a.ts": "export const a = 1\n",
      "kit/src/index.ts/keep.md": "",
    })
    const check = await run("check")
    expect(check).toMatchObject({ code: 1, err: "" })
    expect(check.out).toContain("kit/pack.yml door kit/src/index.ts: it is a folder; change the path in kit/pack.yml; then run ts-packwerk generate")
  })
})

describe("generate marks and picks sources as TypeScript reads them", () => {
  const one = (pack: string, files: Readonly<Record<string, string>>) => ({ "packwerk.yml": config, "kit/pack.yml": pack, ...files })

  it("treats a name that is both a type and a value as a value, and keeps an export type mark as written", async () => {
    repo = makeRepo(
      one("public: [src/index.ts]\ndoor:\n  src/index.ts:\n    src/a.ts: [a, Foo, Z]\n", {
        "kit/src/a.ts": 'import { Z } from "./z.js"\nexport const a = 1\nexport interface Foo { x: number }\nexport const Foo = 2\nexport type { Z }\n',
        "kit/src/z.ts": "export class Z {}\n",
      }),
    )
    await run("generate")
    expect(read("kit/src/index.ts")).toBe('export { Foo, type Z, a } from "./a.js"\n')
  })

  it("takes only JS and TS files under an all glob and refuses a declaration file named directly", async () => {
    repo = makeRepo(
      one("public: [src/index.ts]\ndoor:\n  src/index.ts:\n    src/*: all\n", {
        "kit/src/a.ts": "export const a = 1\n",
        "kit/src/data.json": '{"x":1}\n',
        "kit/src/types.d.ts": "export declare const d: number\n",
        "kit/src/readme.md": "# hi\n",
      }),
    )
    await run("generate")
    expect(read("kit/src/index.ts")).toBe('export * from "./a.js"\n')
    repo.write("kit/pack.yml", "public: [src/index.ts]\ndoor:\n  src/index.ts:\n    src/types.d.ts: [d]\n")
    const result = await run("generate")
    expect(result.code).toBe(2)
    expect(result.err).toBe(
      "kit/pack.yml door kit/src/index.ts: kit/src/types.d.ts is a declaration file, which a door cannot re-export at run time; name the file that holds the code in kit/pack.yml; then run ts-packwerk generate",
    )
  })

  it("keeps .mjs and .cjs with import_extension none", async () => {
    repo = makeRepo({
      ...one("public: [src/index.ts]\ndoor:\n  src/index.ts:\n    src/m.mts: [m]\n    src/c.cts: [c]\n", {
        "kit/src/m.mts": "export const m = 1\n",
        "kit/src/c.cts": "export const c = 1\n",
      }),
      "packwerk.yml": `${config}import_extension: none\n`,
    })
    await run("generate")
    expect(read("kit/src/index.ts")).toBe('export { c } from "./c.cjs"\nexport { m } from "./m.mjs"\n')
    expect((await run("generate")).out).toBe("0 written, 1 current")
  })
})

describe("generate refuses item names a list cannot hold", () => {
  const blocks = (names: readonly string[]) => ({
    "packwerk.yml": config,
    "kit/pack.yml": "lists:\n  src/<need>/list.ts:\n    name: <need>\n    items: src/<need>/<block>/block.ts\n    export: block\n",
    ...Object.fromEntries(names.map((name) => [`kit/src/show/${name}/block.ts`, "export const block = 1\n"])),
  })

  it("refuses a reserved word, naming the folder to rename", async () => {
    repo = makeRepo(blocks(["kpi", "class"]))
    const result = await run("generate")
    expect(result.code).toBe(2)
    expect(result.err).toBe(
      "kit/pack.yml lists kit/src/<need>/list.ts: kit/src/show/class/block.ts gives the item class, which is a reserved word; rename kit/src/show/class; then run ts-packwerk generate",
    )
  })

  it("refuses an item named like its list", async () => {
    repo = makeRepo(blocks(["kpi", "show"]))
    const result = await run("generate")
    expect(result.code).toBe(2)
    expect(result.err).toBe(
      "kit/pack.yml lists kit/src/<need>/list.ts: kit/src/show/show/block.ts gives the item show, which is the list's own name; rename kit/src/show/show; then run ts-packwerk generate",
    )
  })

  it("names both folders when two items share a name", async () => {
    repo = makeRepo(blocks(["a-b", "a--b"]))
    const result = await run("generate")
    expect(result.code).toBe(2)
    expect(result.err).toBe(
      "kit/pack.yml lists kit/src/<need>/list.ts: kit/src/show/list.ts has two items named aB, from kit/src/show/a--b and kit/src/show/a-b; rename one folder; then run ts-packwerk generate",
    )
  })
})

describe("generate --adopt and flags", () => {
  const hand = {
    "packwerk.yml": config,
    "kit/pack.yml": "public: [src/index.ts]\n",
    "kit/src/a.ts": "export const a = 1\nexport type T = 1\n",
    "kit/src/index.ts": 'export { a } from "./a.js"\nexport type { T } from "./a.js"\n',
  }

  it("rewrites the door file in the generator's form", async () => {
    repo = makeRepo(hand)
    expect((await run("generate", "--adopt", "kit/src/index.ts")).code).toBe(0)
    expect(read("kit/src/index.ts")).toBe('export { type T, a } from "./a.js"\n')
    expect((await run("generate")).out).toBe("0 written, 1 current")
  })

  it("compares the adopted file to the root after resolving links", async () => {
    repo = makeRepo(hand)
    const alias = `${repo.root}-alias`
    symlinkSync(repo.root, alias, "dir")
    const err: string[] = []
    const code = await runCli(["generate", "--adopt", path.join(repo.root, "kit/src/index.ts"), "--root", alias], {
      out: () => undefined,
      err: (text) => err.push(text),
    })
    rmSync(alias)
    expect({ code, err }).toEqual({ code: 0, err: [] })
  })

  it("refuses a bare --adopt and an unknown flag as usage errors", async () => {
    repo = makeRepo(hand)
    const bare = await run("generate", "--adopt")
    expect(bare.code).toBe(2)
    expect(bare.err).toBe("--adopt needs a door file, as in ts-packwerk generate --adopt packages/kit/src/index.ts")
    const unknown = await run("generate", "--dryrun")
    expect(unknown.code).toBe(2)
    expect(unknown.err).toBe("generate takes --adopt, --dry-run, --json, --root, not --dryrun; run ts-packwerk help")
  })
})
