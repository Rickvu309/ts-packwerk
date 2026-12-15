import { readFileSync } from "node:fs"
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

const base = {
  "packwerk.yml": 'include: ["**/*.ts"]\n',
  "package.json": JSON.stringify({ name: "app", type: "module" }),
  "app/pack.yml": "dependencies: [lib]\n",
}

const lib = {
  "lib/a.ts": "export const one = 1\nexport const two = 2\nexport type Shape = number\n",
  "lib/b.ts": "export const three = 3\nexport const four = 4\n",
  "lib/c.ts": "export const five = 5\n",
}

describe("door", () => {
  it("puts names reached only through a whole namespace in their own bucket, with the files", async () => {
    repo = makeRepo({
      ...base,
      ...lib,
      "lib/pack.yml": "public: [index.ts]\n",
      "lib/index.ts": 'export { one, two, type Shape } from "./a.ts"\nexport { three, four } from "./b.ts"\n',
      "app/read.ts": 'import * as lib from "../lib/index.ts"\nimport { one } from "../lib/index.ts"\nexport const all = [lib, one]\n',
      "app/read.test.ts": 'import { three } from "../lib/index.ts"\nexport type All = typeof import("../lib/index.ts")\nexport const t = three\n',
    })
    const text = await run("door", "lib")
    expect(text.out).toContain("used by product code: 1")
    expect(text.out).toContain("reached only through a whole namespace or by files include leaves out: 4 names, via app/read.test.ts, app/read.ts")
    expect(text.out).toContain("used by nobody: 0")
    const parsed = JSON.parse((await run("door", "lib", "--json")).out) as { interfaces: { names: Record<string, unknown>[] }[] }
    const names = parsed.interfaces[0]?.names ?? []
    expect(names.find((item) => item.name === "two")).toMatchObject({ use: "namespace", namespace: ["app/read.test.ts", "app/read.ts"] })
    expect(names.find((item) => item.name === "Shape")).toMatchObject({ use: "namespace", namespace: ["app/read.test.ts"] })
    expect(names.find((item) => item.name === "three")).toMatchObject({ use: "namespace" })
    expect(names.find((item) => item.name === "one")).toMatchObject({ use: "product", namespace: ["app/read.test.ts", "app/read.ts"] })
  })

  it("keeps a name tests read by name in the tests bucket when only a test takes the whole namespace", async () => {
    repo = makeRepo({
      ...base,
      ...lib,
      "lib/pack.yml": "public: [index.ts]\n",
      "lib/index.ts": 'export { one, two } from "./a.ts"\n',
      "app/read.test.ts": 'import { one } from "../lib/index.ts"\nexport type All = typeof import("../lib/index.ts")\nexport const t = one\n',
    })
    const parsed = JSON.parse((await run("door", "lib", "--json")).out) as { interfaces: { names: Record<string, unknown>[] }[] }
    const names = parsed.interfaces[0]?.names ?? []
    expect(names.find((item) => item.name === "one")).toMatchObject({ use: "tests" })
    expect(names.find((item) => item.name === "two")).toMatchObject({ use: "namespace" })
  })

  it("counts names other packs read through a sibling interface that re-exports them as uses of the source interface", async () => {
    repo = makeRepo({
      ...base,
      ...lib,
      "lib/pack.yml": "public:\n  runtime: [index.ts]\n  extra: [extra.ts]\n  testing: [testing.ts]\n",
      "lib/index.ts": 'export { one, two, three, four } from "./a.ts"\n',
      "lib/a.ts": "export const one = 1\nexport const two = 2\nexport const three = 3\nexport const four = 4\n",
      "lib/extra.ts": 'export { one, two as deux } from "./index.ts"\n',
      "lib/testing.ts": 'export * from "./index.ts"\n',
      "app/read.ts": 'import { one, deux } from "../lib/extra.ts"\nexport const r = [one, deux]\n',
      "app/read.test.ts": 'import { three } from "../lib/testing.ts"\nexport const t = three\n',
    })
    const parsed = JSON.parse((await run("door", "lib", "--json")).out) as { interfaces: { name: string; names: Record<string, unknown>[] }[] }
    const runtime = parsed.interfaces.find((face) => face.name === "runtime")?.names ?? []
    expect(runtime.map((item) => [item.name, item.use])).toEqual([
      ["one", "product"],
      ["two", "product"],
      ["three", "tests"],
      ["four", "none"],
    ])
    const result = await run("shrink", "lib")
    expect(result.out).toContain("removed 1 name from lib: four")
    expect(read("lib/index.ts")).toBe('export { one, two, three } from "./a.ts"\n')
  })
})

const unusedOf = async (): Promise<string[]> => {
  const parsed = JSON.parse((await run("door", "lib", "--json")).out) as { interfaces: { names: { name: string; use: string }[] }[] }
  return (parsed.interfaces[0]?.names ?? []).filter((item) => item.use === "none").map((item) => item.name)
}

describe("door and files include leaves out", () => {
  const door = {
    ...base,
    ...lib,
    "lib/pack.yml": "public: [index.ts]\n",
    "lib/index.ts": 'export { one, two } from "./a.ts"\nexport { three } from "./b.ts"\n',
    "app/read.ts": 'import { one } from "../lib/index.ts"\nexport const r = one\n',
  }

  it.each([
    ["a whole namespace", 'import * as lib from "../lib/index.ts"\nconsole.log(Object.keys(lib))\n'],
    ["a dynamic import", 'const lib = await import("../lib/index.js")\nconsole.log(lib)\n'],
    ["require", 'const lib = require("../lib")\nconsole.log(lib)\n'],
  ])("counts every name used when a file outside include loads the door file through %s", async (_, text) => {
    repo = makeRepo({ ...door, "scripts/dump.mjs": text })
    expect(await unusedOf()).toEqual([])
  })

  it("counts every name used when a file outside include loads the door through its package name and subpath", async () => {
    repo = makeRepo({
      ...door,
      "lib/package.json": JSON.stringify({ name: "@acme/lib", exports: { "./kit": "./dist/index.js" } }),
      "scripts/dump.mjs": 'const lib = await import("@acme/lib/kit")\nconsole.log(lib)\n',
    })
    expect(await unusedOf()).toEqual([])
    repo.write("scripts/dump.mjs", 'const lib = await import("@acme/lib/other")\nconsole.log(lib)\n')
    expect(await unusedOf()).toEqual(["two", "three"])
  })

  it("counts every name used when a file outside include loads the door through a tsconfig path or a package import", async () => {
    repo = makeRepo({
      ...door,
      "packwerk.yml": 'include: ["lib/**/*.ts", "app/**/*.ts"]\n',
      "package.json": JSON.stringify({ name: "app", type: "module", imports: { "#lib": "./lib/index.ts" } }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@lib": ["./lib/index.ts"] } } }),
      "scripts/s.ts": 'import * as lib from "@lib"\nfor (const k in lib) console.log(k)\n',
    })
    expect(await unusedOf()).toEqual([])
    repo.write("scripts/s.ts", 'const lib = await import("#lib")\nconsole.log(lib)\n')
    expect(await unusedOf()).toEqual([])
    repo.write("scripts/s.ts", 'export * from "@lib"\n')
    expect(await unusedOf()).toEqual([])
    repo.write("scripts/s.ts", 'console.log("@lib", "../lib/index.ts")\n')
    expect(await unusedOf()).toEqual(["two", "three"])
  })

  it("counts a name the pack's own file outside include reads", async () => {
    repo = makeRepo({ ...door, "lib/scripts/use.mjs": "console.log(globalThis.lib.three)\n" })
    expect(await unusedOf()).toEqual(["two"])
    repo.write("lib/scripts/use.mjs", 'import { three } from "../index.ts"\nconsole.log(three)\n')
    expect(await unusedOf()).toEqual([])
  })
})

const generated = {
  ...base,
  "app/pack.yml": "dependencies: [lib, lib#testing]\n",
  ...lib,
  "lib/pack.yml":
    "# the lib\npublic:\n  runtime: [index.ts]\n  testing: [testing.ts]\nmax_public_names: 9 # budget\ndoor:\n  index.ts:\n    a.ts: [one, two, Shape] # keep\n    b.ts: [three, four as quatre]\n    c.ts: [five]\n",
  "lib/testing.ts": "export const fake = 1\n",
  "app/read.ts": 'import { one, quatre } from "../lib/index.ts"\nexport const r = [one, quatre]\n',
  "app/read.test.ts": 'import { three } from "../lib/index.ts"\nimport { fake } from "../lib/testing.ts"\nexport const t = [three, fake]\n',
}

describe("shrink", () => {
  it("removes names nobody uses from the door entry, keeps comments, regenerates and lowers the budget", async () => {
    repo = makeRepo(generated)
    expect((await run("generate")).code).toBe(0)
    const before = read("lib/pack.yml")
    const dry = await run("shrink", "lib", "--dry-run")
    expect(dry.code).toBe(0)
    expect(dry.out).toContain("would remove 3 names from lib: Shape, two, five")
    expect(read("lib/pack.yml")).toBe(before)
    const result = await run("shrink", "lib")
    expect(result.code).toBe(0)
    expect(result.out).toContain("removed 3 names from lib: Shape, two, five")
    expect(result.out).toContain("max_public_names lowered from 9 to 3")
    expect(read("lib/pack.yml")).toBe(
      "# the lib\npublic:\n  runtime: [index.ts]\n  testing: [testing.ts]\nmax_public_names: 3 # budget\ndoor:\n  index.ts:\n    a.ts: [one] # keep\n    b.ts: [three, four as quatre]\n",
    )
    expect(read("lib/index.ts")).toBe('export { one } from "./a.js"\nexport { four as quatre, three } from "./b.js"\n')
    expect((await run("check")).code).toBe(0)
    const again = await run("shrink", "lib")
    expect(again.code).toBe(0)
    expect(again.out).toContain("nothing to remove from lib")
  })

  it("keeps names only tests use and takes no --tests", async () => {
    repo = makeRepo(generated)
    await run("generate")
    const result = await run("shrink", "lib", "--json")
    expect(result.code).toBe(0)
    expect(JSON.parse(result.out)).toMatchObject({ pack: "lib", dryRun: false, removed: ["Shape", "two", "five"] })
    expect(read("lib/index.ts")).toBe('export { one } from "./a.js"\nexport { four as quatre, three } from "./b.js"\n')
    expect(read("lib/testing.ts")).toBe("export const fake = 1\n")
    expect((await run("shrink", "lib", "--tests")).code).toBe(2)
  })

  it("removes a name only from the interface that leaves it unused", async () => {
    repo = makeRepo({
      ...base,
      ...lib,
      "lib/pack.yml": "public:\n  runtime: [index.ts]\n  extra: [extra.ts]\n",
      "lib/index.ts": 'export { one, two } from "./a.ts"\n',
      "lib/extra.ts": 'export { one } from "./a.ts"\nexport { three } from "./b.ts"\n',
      "app/pack.yml": "dependencies: [lib, lib#extra]\n",
      "app/read.ts": 'import { one, two } from "../lib/index.ts"\nimport { three } from "../lib/extra.ts"\nexport const r = [one, two, three]\n',
    })
    const result = await run("shrink", "lib")
    expect(result.out).toContain("removed 1 name from lib: one")
    expect(read("lib/index.ts")).toBe('export { one, two } from "./a.ts"\n')
    expect(read("lib/extra.ts")).toBe('export { three } from "./b.ts"\n')
  })

  it("removes a name only from the declared door entry of the interface that leaves it unused", async () => {
    repo = makeRepo({
      ...base,
      ...lib,
      "lib/pack.yml":
        "public:\n  runtime: [index.ts]\n  extra: [extra.ts]\ndoor:\n  index.ts:\n    a.ts: [one, two]\n  extra.ts:\n    a.ts: [one]\n    b.ts: [three]\n",
      "app/pack.yml": "dependencies: [lib, lib#extra]\n",
      "app/read.ts": 'import { one, two } from "../lib/index.ts"\nimport { three } from "../lib/extra.ts"\nexport const r = [one, two, three]\n',
    })
    expect((await run("generate")).code).toBe(0)
    const result = await run("shrink", "lib")
    expect(result.out).toContain("removed 1 name from lib: one")
    expect(read("lib/pack.yml")).toBe(
      "public:\n  runtime: [index.ts]\n  extra: [extra.ts]\ndoor:\n  index.ts:\n    a.ts: [one, two]\n  extra.ts:\n    b.ts: [three]\n",
    )
    expect(read("lib/index.ts")).toBe('export { one, two } from "./a.js"\n')
    expect((await run("check")).code).toBe(0)
  })

  it("never edits the testing interface's door entry", async () => {
    repo = makeRepo({
      ...base,
      ...lib,
      "lib/pack.yml":
        "public:\n  runtime: [index.ts]\n  testing: [testing.ts]\ndoor:\n  index.ts:\n    a.ts: [one, two]\n  testing.ts:\n    a.ts: [one, two]\n",
      "app/pack.yml": "dependencies: [lib, lib#testing]\n",
      "app/read.ts": 'import { two } from "../lib/index.ts"\nexport const r = two\n',
      "app/read.test.ts": 'import { one } from "../lib/testing.ts"\nexport const t = one\n',
    })
    expect((await run("generate")).code).toBe(0)
    const result = await run("shrink", "lib")
    expect(result.out).toContain("removed 1 name from lib: one")
    expect(read("lib/pack.yml")).toBe(
      "public:\n  runtime: [index.ts]\n  testing: [testing.ts]\ndoor:\n  index.ts:\n    a.ts: [two]\n  testing.ts:\n    a.ts: [one, two]\n",
    )
    expect(read("lib/testing.ts")).toBe('export { one, two } from "./a.js"\n')
  })

  it("lists names reached through a whole namespace and names behind all, and keeps them", async () => {
    repo = makeRepo({
      ...generated,
      "lib/pack.yml": "public: [index.ts]\ndoor:\n  index.ts:\n    a.ts: [one, two]\n    b.ts: all\n",
      "app/whole.ts": 'export type Lib = typeof import("../lib/index.ts")\n',
      "app/read.ts": 'import { one } from "../lib/index.ts"\nexport const r = one\n',
      "app/read.test.ts": "export const t = 1\n",
    })
    await run("generate")
    repo.write("app/whole.ts", "export const w = 1\n")
    repo.write("app/spread.ts", 'import * as lib from "../lib/index.ts"\nexport const s = { ...lib }\n')
    repo.write("lib/a.ts", "export const one = 1\nexport const two = 2\nexport type Shape = number\n")
    const result = await run("shrink", "lib", "--dry-run")
    expect(result.out).toContain("kept 3 names reached only through a whole namespace: two, three, four; look at app/spread.ts")
    expect(result.out).toContain("nothing to remove from lib")
    repo.write("app/spread.ts", "export const s = 1\n")
    const behind = await run("shrink", "lib", "--dry-run")
    expect(behind.out).toContain("would remove 1 name from lib: two")
    expect(behind.out).toContain("cannot remove 2 names behind b.ts: all in lib/pack.yml: three, four; list the names b.ts should export instead of all")
  })

  it("edits a hand-written door, dropping a statement left empty, and lists what it cannot remove", async () => {
    repo = makeRepo({
      ...base,
      ...lib,
      "lib/pack.yml": "public: [index.ts]\nmax_public_names: 20\n",
      "lib/index.ts":
        'export { one, two, type Shape } from "./a.ts"\nexport {\n  three,\n  four as quatre,\n} from "./b.ts"\nexport * from "./c.ts"\nexport const local = 1\n',
      "app/read.ts": 'import { one } from "../lib/index.ts"\nexport const r = one\n',
    })
    const result = await run("shrink", "lib")
    expect(result.code).toBe(0)
    expect(result.out).toContain("removed 4 names from lib: two, Shape, three, quatre")
    expect(result.out).toContain("cannot remove 2 names lib/index.ts does not re-export by name: five, local; remove them by hand")
    expect(result.out).toContain("max_public_names lowered from 20 to 3")
    expect(read("lib/index.ts")).toBe('export { one } from "./a.ts"\nexport * from "./c.ts"\nexport const local = 1\n')
    expect(read("lib/pack.yml")).toBe("public: [index.ts]\nmax_public_names: 3\n")
  })

  it("lowers max_public_names to the headroom limit, which the next check accepts", async () => {
    repo = makeRepo({
      ...base,
      ...lib,
      "packwerk.yml": `${base["packwerk.yml"]}budget_headroom: 0.1\n`,
      "lib/pack.yml": "public: [index.ts]\nmax_public_names: 20\n",
      "lib/index.ts":
        'export { one, two, type Shape } from "./a.ts"\nexport {\n  three,\n  four as quatre,\n} from "./b.ts"\nexport * from "./c.ts"\nexport const local = 1\n',
      "app/read.ts": 'import { one } from "../lib/index.ts"\nexport const r = one\n',
    })
    const result = await run("shrink", "lib")
    expect(result.code).toBe(0)
    expect(result.out).toContain("max_public_names lowered from 20 to 4")
    expect(read("lib/pack.yml")).toBe("public: [index.ts]\nmax_public_names: 4\n")
    const checked = await run("check")
    expect(checked.out).not.toContain("budget_drift")
    expect(checked.out).not.toContain("door_budget")
  })

  it("keeps a name the pack's own files read through its door", async () => {
    repo = makeRepo({
      ...base,
      ...lib,
      "lib/pack.yml": "public: [index.ts]\n",
      "lib/index.ts": 'export { one, two } from "./a.ts"\nexport { three } from "./b.ts"\n',
      "lib/inner.ts": 'import { two } from "./index.ts"\nexport const i = two\n',
      "app/read.ts": 'import { three } from "../lib/index.ts"\nexport const r = three\n',
    })
    const result = await run("shrink", "lib", "--dry-run")
    expect(result.out).toContain("would remove 1 name from lib: one")
    expect(result.out).toContain("kept 1 name the pack's own files read through its door: two")
  })

  it("keeps an interface whose every name looks unused, since something may load the pack unseen", async () => {
    repo = makeRepo({
      ...base,
      ...lib,
      "lib/pack.yml": "public: [index.ts]\n",
      "lib/index.ts": 'export { one, two } from "./a.ts"\n',
    })
    const result = await run("shrink", "lib")
    expect(result.out).toContain("nothing to remove from lib")
    expect(result.out).toContain(
      "kept 2 names: every name of lib/index.ts looks unused, so something may load lib in a way ts-packwerk cannot see, such as a script or a path in a string; check, then remove them by hand",
    )
    expect(read("lib/index.ts")).toBe('export { one, two } from "./a.ts"\n')
  })

  it("leaves a hand-written door file a module when every statement in it goes", async () => {
    repo = makeRepo({
      ...base,
      ...lib,
      "lib/pack.yml": "public: [index.ts, extra.ts]\n",
      "lib/index.ts": 'export { one } from "./a.ts"\n',
      "lib/extra.ts": 'export { five } from "./c.ts"\n',
      "app/read.ts": 'import { one } from "../lib/index.ts"\nexport const r = one\n',
    })
    expect((await run("shrink", "lib")).out).toContain("removed 1 name from lib: five")
    expect(read("lib/extra.ts")).toBe("export {}\n")
  })

  it("keeps each rebuilt statement's own terminator, so two statements on one line still parse", async () => {
    repo = makeRepo({
      ...base,
      ...lib,
      "lib/pack.yml": "public: [index.ts]\n",
      "lib/index.ts": 'export { one, two } from "./a.ts"; export { three } from "./b.ts"\nexport {\n  four,\n  five,\n} from "./b.ts";\n',
      "lib/c.ts": "export const five = 5\n",
      "lib/b.ts": "export const three = 3\nexport const four = 4\nexport const five = 5\n",
      "app/read.ts": 'import { one, three, four } from "../lib/index.ts"\nexport const r = [one, three, four]\n',
    })
    expect((await run("shrink", "lib")).out).toContain("removed 2 names from lib: two, five")
    expect(read("lib/index.ts")).toBe('export { one } from "./a.ts"; export { three } from "./b.ts"\nexport {\n  four,\n} from "./b.ts";\n')
  })

  it("refuses with exit 2 and writes nothing when the new text would not parse", async () => {
    const broken = 'export { one, two } from "./a.ts"\nreturn 1\n'
    repo = makeRepo({
      ...base,
      ...lib,
      "lib/pack.yml": "public: [index.ts]\nmax_public_names: 9\n",
      "lib/index.ts": broken,
      "app/read.ts": 'import { one } from "../lib/index.ts"\nexport const r = one\n',
    })
    const result = await run("shrink", "lib")
    expect(result.code).toBe(2)
    expect(result.err).toBe("shrink would write lib/index.ts that does not parse, so it wrote nothing; fix lib/index.ts by hand, then run ts-packwerk shrink lib")
    expect(read("lib/index.ts")).toBe(broken)
    expect(read("lib/pack.yml")).toBe("public: [index.ts]\nmax_public_names: 9\n")
  })

  it("calls a missing pack a usage error naming the form", async () => {
    repo = makeRepo({ ...base, ...lib, "lib/pack.yml": "public: [index.ts]\n", "lib/index.ts": "export {}\n" })
    for (const command of ["shrink", "context"]) {
      const result = await run(command)
      expect(result.code).toBe(2)
      expect(result.err).toBe(`${command} needs a pack, as in ts-packwerk ${command} <pack>`)
    }
  })

  it("refuses a pack that does not exist", async () => {
    repo = makeRepo({ ...base, ...lib, "lib/pack.yml": "public: [index.ts]\n", "lib/index.ts": "export {}\n" })
    const result = await run("shrink", "nowhere")
    expect(result.code).toBe(2)
    expect(result.err).toContain("no pack named nowhere")
  })
})
