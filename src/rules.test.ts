import { describe, expect, it } from "vitest"
import { makeRepo } from "./fixture.ts"
import { runCli } from "./cli.ts"
import { loadWorkspace } from "./workspace.ts"
import { dependencyCycles, findings, referenceLoops } from "./rules.ts"
import type { Pack, Reference, Workspace } from "./workspace.ts"

const pack = (name: string, extra: Partial<Pack> = {}): Pack => ({
  name,
  layer: undefined,
  enforceDependencies: true,
  enforcePrivacy: true,
  enforceLayers: true,
  dependencies: [],
  publicPaths: [`${name}/index.ts`],
  publicDeclared: true,
  interfaces: new Map([["default", [`${name}/index.ts`]]]),
  interfaceDependencies: new Map(),
  declaredInterfaces: new Map(),
  enforcePublicTypes: false,
  ownsTables: [],
  maxPublicNames: undefined,
  maxLines: undefined,
  units: [],
  layout: undefined,
  maxFiles: undefined,
  doors: [],
  lists: [],
  visibleTo: undefined,
  enforceFolderPrivacy: false,
  metadata: {},
  ...extra,
})

const uses = (file: string, target: string, specifier = "./x.js"): Reference => ({
  file,
  line: 1,
  column: 1,
  specifier,
  typeOnly: false,
  reexport: false,
  names: [],
  target: { kind: "file", file: target },
})

const workspace = (packs: Pack[], references: Reference[], packageRoots = ["app"]): Workspace => ({
  root: "/repo",
  config: {
    include: [],
    exclude: [],
    layers: ["app", "legacy", "feature", "platform"],
    tableExempt: [],
    importExtension: "js",
    testFiles: [],
    testInputs: [],
    tests: false,
    testExempt: [],
    homes: false,
    maxFiles: undefined,
    budgetHeadroom: undefined,
  },
  packs,
  files: [],
  references,
  packageRoots,
  tableUses: [],
  typeGaps: [],
  problems: [],
})

const rules = (space: Workspace) => findings(space).map((item) => `${item.rule} ${item.file} -> ${item.target}`)

describe("findings", () => {
  it("passes a reference to a declared pack's public path", () => {
    const space = workspace(
      [pack("app/editor", { dependencies: ["app/kit"] }), pack("app/kit")],
      [uses("app/editor/a.ts", "app/kit/index.ts")],
    )
    expect(rules(space)).toEqual([])
  })

  it("flags an undeclared pack and a private file", () => {
    const space = workspace([pack("app/editor"), pack("app/kit")], [uses("app/editor/a.ts", "app/kit/inner.ts")])
    expect(rules(space)).toEqual([
      "dependency app/editor/a.ts -> app/kit/inner.ts",
      "privacy app/editor/a.ts -> app/kit/inner.ts",
    ])
  })

  it("lets a pack opt out of each rule", () => {
    const space = workspace(
      [pack("app/editor", { enforceDependencies: false }), pack("app/kit", { enforcePrivacy: false })],
      [uses("app/editor/a.ts", "app/kit/inner.ts")],
    )
    expect(rules(space)).toEqual([])
  })

  it("keeps a lower layer from using a higher one, so a legacy pack stays quarantined", () => {
    const space = workspace(
      [
        pack("app/doom", { layer: "feature", dependencies: ["app/old"] }),
        pack("app/old", { layer: "legacy", dependencies: ["app/doom"] }),
      ],
      [uses("app/doom/a.ts", "app/old/index.ts"), uses("app/old/b.ts", "app/doom/index.ts")],
    )
    expect(rules(space)).toEqual([
      "layer app/doom/a.ts -> app/old/index.ts",
      "cycle app/doom/pack.yml -> app/doom -> app/old -> app/doom",
    ])
  })

  it("leaves references between packages to package.json", () => {
    const space = workspace(
      [pack("app/editor"), pack("lib/core", { publicPaths: ["lib/core/src/index.ts"] })],
      [uses("app/editor/a.ts", "lib/core/src/index.ts", "@acme/core")],
      ["app", "lib/core"],
    )
    expect(rules(space)).toEqual([])
  })

  it("flags a relative path that leaves its package", () => {
    const space = workspace([], [uses("app/a.ts", "lib/core/src/x.ts", "../lib/core/src/x.js")], ["app", "lib/core"])
    expect(rules(space)).toEqual(["package app/a.ts -> lib/core/src/x.ts"])
  })

  it("flags packages missing from package.json and dev packages that run", () => {
    const reference = (name: string, declared: "runtime" | "dev" | "missing", typeOnly = false): Reference => ({
      ...uses("app/a.ts", ""),
      specifier: name,
      typeOnly,
      target: { kind: "package", name, declared },
    })
    const space = workspace(
      [],
      [
        reference("react", "runtime"),
        reference("vitest", "dev"),
        reference("vite", "dev", true),
        reference("left-pad", "missing"),
      ],
    )
    expect(rules(space)).toEqual(["package app/a.ts -> vitest", "package app/a.ts -> left-pad"])
  })

  it("lets a test use a devDependency, and still flags one in product code", () => {
    const reference = (file: string, name: string): Reference => ({
      ...uses(file, ""),
      specifier: name,
      target: { kind: "package", name, declared: "dev" },
    })
    const space = workspace(
      [],
      [
        reference("app/a.test.ts", "vitest"),
        reference("app/testing/harness.ts", "fast-check"),
        reference("app/a.ts", "vitest"),
      ],
    )
    expect(rules({ ...space, config: { ...space.config, tests: true } })).toEqual(["package app/a.ts -> vitest"])
  })

  it("lets a test use its own pack's private files and flags another pack's", () => {
    const space = workspace(
      [pack("app/editor", { dependencies: ["app/kit"] }), pack("app/kit")],
      [
        uses("app/editor/editor.test.ts", "app/editor/editor.ts"),
        uses("app/editor/editor.test.ts", "app/kit/hidden.ts"),
      ],
    )
    expect(rules({ ...space, config: { ...space.config, tests: true } })).toEqual([
      "privacy app/editor/editor.test.ts -> app/kit/hidden.ts",
    ])
  })
})

describe("the testing interface", () => {
  const support = (name = "app/kit"): Pack =>
    pack(name, {
      publicPaths: [`${name}/index.ts`, `${name}/testing/fixtures.ts`],
      interfaces: new Map([
        ["default", [`${name}/index.ts`]],
        ["testing", [`${name}/testing/fixtures.ts`]],
      ]),
    })

  const importer = (name = "app/editor", extra: Partial<Pack> = {}): Pack =>
    pack(name, { dependencies: ["app/kit"], ...extra })

  const messages = (space: Workspace) => findings(space).map((item) => `${item.rule}: ${item.message}`)

  it("lets a test of a pack that declares the interface use it", () => {
    const space = workspace(
      [importer("app/editor", { declaredInterfaces: new Map([["app/kit", ["testing"]]]) }), support()],
      [uses("app/editor/editor.test.ts", "app/kit/testing/fixtures.ts")],
    )
    expect(messages(space)).toEqual([])
  })

  it("lets a testing/ file of a pack that declares the interface use it", () => {
    const space = workspace(
      [importer("app/editor", { declaredInterfaces: new Map([["app/kit", ["testing"]]]) }), support()],
      [uses("app/editor/testing/setup.ts", "app/kit/testing/fixtures.ts")],
    )
    expect(messages(space)).toEqual([])
  })

  it("flags a product file for importing test support it has not declared", () => {
    const space = workspace([importer(), support()], [uses("app/editor/editor.ts", "app/kit/testing/fixtures.ts")])
    expect(messages(space)).toEqual([
      "testing: app/kit/testing/fixtures.ts is test support in app/kit; import it only from a test or a testing/ file, and import product code from app/kit's other public paths; then run ts-packwerk check",
      "testing: app/editor uses app/kit's testing interface (app/kit/testing/fixtures.ts) without declaring it; add app/kit#testing to app/editor/pack.yml dependencies; then run ts-packwerk check",
    ])
  })

  it("flags a test that imports an undeclared interface", () => {
    const space = workspace([importer(), support()], [uses("app/editor/editor.test.ts", "app/kit/testing/fixtures.ts")])
    expect(messages(space)).toEqual([
      "testing: app/editor uses app/kit's testing interface (app/kit/testing/fixtures.ts) without declaring it; add app/kit#testing to app/editor/pack.yml dependencies; then run ts-packwerk check",
    ])
  })

  it("flags the owning pack's product code importing its own test support, without asking for a declaration", () => {
    const space = workspace([support()], [uses("app/kit/product.ts", "app/kit/testing/fixtures.ts")])
    expect(messages(space)).toEqual([
      "testing: app/kit/testing/fixtures.ts is test support in app/kit; import it only from a test or a testing/ file, and import product code from app/kit's other public paths; then run ts-packwerk check",
    ])
  })

  it("keeps a bare dependency from erasing a declared testing interface", () => {
    const declared = { declaredInterfaces: new Map([["app/kit", ["testing"]]]) }
    const space = workspace([importer("app/editor", declared), support()], [
      uses("app/editor/editor.ts", "app/kit/testing/fixtures.ts"),
      uses("app/editor/editor.test.ts", "app/kit/testing/fixtures.ts"),
    ])
    expect(messages(space)).toEqual([
      "testing: app/kit/testing/fixtures.ts is test support in app/kit; import it only from a test or a testing/ file, and import product code from app/kit's other public paths; then run ts-packwerk check",
    ])
  })

  it("holds a declared interface, not a folder name", () => {
    const space = workspace(
      [
        pack("app/editor", { dependencies: ["app/kit"] }),
        pack("app/kit", {
          publicPaths: ["app/kit/index.ts", "app/kit/testing/fixtures.ts"],
          interfaces: new Map([["default", ["app/kit/index.ts", "app/kit/testing/fixtures.ts"]]]),
        }),
      ],
      [uses("app/editor/editor.ts", "app/kit/testing/fixtures.ts")],
    )
    expect(messages(space)).toEqual([])
  })

  it("lets a pack opt out of enforcing its declared dependencies", () => {
    const space = workspace(
      [pack("app/editor", { dependencies: ["app/kit"], enforceDependencies: false }), support()],
      [
        uses("app/editor/editor.test.ts", "app/kit/testing/fixtures.ts"),
        uses("app/editor/editor.ts", "app/kit/testing/fixtures.ts"),
      ],
    )
    expect(messages(space)).toEqual([
      "testing: app/kit/testing/fixtures.ts is test support in app/kit; import it only from a test or a testing/ file, and import product code from app/kit's other public paths; then run ts-packwerk check",
    ])
  })
})

describe("tables", () => {
  it("flags SQL naming another pack's table, and not the owner's own", () => {
    const space = {
      ...workspace([pack("app/doom", { ownsTables: ["deck.doom"] }), pack("app/mcp")], []),
      tableUses: [
        { file: "app/doom/store.ts", line: 3, column: 9, table: "deck.doom" },
        { file: "app/mcp/mcp.ts", line: 7, column: 22, table: "deck.doom" },
      ],
    }
    expect(
      findings(space).map(
        (item) => `${item.rule} ${item.file}:${String(item.line)} -> ${item.target} (${item.toPack})`,
      ),
    ).toEqual(["table app/mcp/mcp.ts:7 -> deck.doom (app/doom)"])
  })
})

describe("privacy messages", () => {
  it("name at most three public paths, so a wide door stays one readable line", () => {
    const open = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"].map((file) => `lib/${file}`)
    const space = workspace(
      [pack("app", { dependencies: ["lib"] }), pack("lib", { publicPaths: open })],
      [uses("app/x.ts", "lib/z.ts")],
    )
    expect(findings(space).map((item) => item.message)).toEqual([
      "lib/z.ts is private to lib; import a public path (lib/a.ts, lib/b.ts, lib/c.ts and 2 more) or add this file to public in lib/pack.yml; to see what the public paths export, run ts-packwerk door lib",
    ])
  })
})

describe("privacy message for a pack with a door", () => {
  it("says to add the name under the file's source in door: and generate", async () => {
    const repo = makeRepo({
      "packwerk.yml": 'include: ["**/*.ts"]\n',
      "app/pack.yml": "dependencies: [lib]\n",
      "app/x.ts": 'import { z } from "../lib/inner/z.js"\nexport const x = z\n',
      "lib/pack.yml": "door:\n  index.ts:\n    inner/y.ts: [y]\n",
      "lib/index.ts": 'export { y } from "./inner/y.js"\n',
      "lib/inner/y.ts": "export const y = 1\n",
      "lib/inner/z.ts": "export const z = 1\n",
    })
    const out: string[] = []
    await runCli(["check", "--root", repo.root], { out: (text) => out.push(text), err: (text) => out.push(text) })
    repo.remove()
    expect(out.join("\n")).toContain(
      "lib/inner/z.ts is private to lib; import a public path (lib/index.ts) or add the names you need under inner/z.ts in the door: entry of lib/pack.yml, then run ts-packwerk generate lib",
    )
  })
})

describe("nested packs", () => {
  const message = (space: Workspace) => findings(space).map((item) => `${item.rule}  ${item.message}`)

  it("pass when the parent keeps only its door and depends on each nested pack", () => {
    const space = workspace(
      [
        pack("app/doom", { dependencies: ["app/doom/media", "app/doom/model"] }),
        pack("app/doom/media", { dependencies: ["app/doom/model"] }),
        pack("app/doom/model"),
      ],
      [
        uses("app/doom/index.ts", "app/doom/media/index.ts"),
        uses("app/doom/index.ts", "app/doom/model/index.ts"),
        uses("app/doom/testing/fake.ts", "app/doom/model/index.ts"),
        uses("app/doom/media/a.ts", "app/doom/model/index.ts"),
      ],
    )
    expect(findings(space)).toEqual([])
  })

  it("say a file the nested pack needs is still in the parent, and point to plan instead of a dependency", () => {
    const space = workspace(
      [pack("app/doom", { dependencies: ["app/doom/media"], enforcePrivacy: false }), pack("app/doom/media")],
      [uses("app/doom/index.ts", "app/doom/media/index.ts"), uses("app/doom/media/a.ts", "app/doom/shape.ts")],
    )
    expect(message(space)).toEqual([
      "dependency  app/doom/media uses app/doom/shape.ts, which is still in its parent pack app/doom: that file has not been moved into a pack yet. Do not list app/doom as a dependency, which would make a cycle; move the file into app/doom/media or a nested pack app/doom/media depends on, and to see what is left of the split, run ts-packwerk plan --map <split map>, where <split map> is a map (the JSON file plan and move take: packs bottom first, then files and folders to move)",
    ])
  })

  it("name the file that holds each name a nested pack reads through its parent's door", async () => {
    const repo = makeRepo({
      "packwerk.yml": 'include: ["**/*.ts"]\ntests: true\n',
      "package.json": JSON.stringify({ name: "app", type: "module" }),
      "doom/pack.yml": "dependencies: [doom/model]\npublic: [index.ts]\n",
      "doom/index.ts": 'export { shape } from "./model/shape.ts"\nexport * from "./model/ink.ts"\nexport { left } from "./left.ts"\n',
      "doom/left.ts": "export const left = 1\n",
      "doom/model/pack.yml": "public: [shape.ts, ink.ts]\n",
      "doom/model/shape.ts": "export const shape = 1\n",
      "doom/model/ink.ts": "export const ink = 1\n",
      "doom/model/shape.test.ts": 'import { shape, ink, left } from "../index.ts"\nexport const seen = [shape, ink, left]\n',
    })
    try {
      const found = findings(await loadWorkspace(repo.root)).filter((item) => item.rule === "dependency")
      expect(found.map((item) => item.message)).toEqual([
        "doom/model imports doom/index.ts, the door of its parent pack doom; a parent depends on its nested packs and never the other way, so import each name from the file that holds it: shape from doom/model/shape.ts, ink from doom/model/ink.ts, left from doom/left.ts, which is still in doom and must move into a nested pack first; then run ts-packwerk check",
      ])
    } finally {
      repo.remove()
    }
  })

  it("tell a test that reads a pack above its own to move up into that pack", () => {
    const space = workspace(
      [pack("app/doom/core"), pack("app/doom/media", { dependencies: ["app/doom/core"] })],
      [uses("app/doom/core/logo.test.ts", "app/doom/media/index.ts")],
    )
    expect(message(space)).toEqual([
      "dependency  app/doom/core uses app/doom/media (app/doom/media/index.ts), but app/doom/media already depends on app/doom/core (app/doom/media -> app/doom/core), so listing it would make a cycle; app/doom/core/logo.test.ts is test code, so move it into app/doom/media, which can read both: run ts-packwerk move app/doom/core/logo.test.ts app/doom/media/logo.test.ts",
    ])
  })

  it("never ask for a dependency that would close a cycle", () => {
    const space = workspace(
      [pack("app/a", { dependencies: ["app/b"] }), pack("app/b", { dependencies: ["app/c"] }), pack("app/c")],
      [uses("app/c/x.ts", "app/a/index.ts")],
    )
    expect(message(space)).toEqual([
      "dependency  app/c uses app/a (app/a/index.ts), but app/a already depends on app/c (app/a -> app/b -> app/c), so listing it would make a cycle; move what app/c needs from app/a into app/c or a pack both depend on; to see what it reads, run ts-packwerk door app/a",
    ])
  })
})

describe("cycle findings", () => {
  it("tell a nested pack to drop its parent from its dependencies", () => {
    const space = workspace(
      [pack("app/doom", { dependencies: ["app/doom/media"] }), pack("app/doom/media", { dependencies: ["app/doom"] })],
      [],
    )
    expect(findings(space).map((item) => item.message)).toEqual([
      "dependencies form a cycle: app/doom -> app/doom/media -> app/doom; a nested pack never depends on its parent pack, so remove app/doom from app/doom/media/pack.yml, and move the files it needs out of the parent into nested packs; to see what is left, run ts-packwerk plan --map <split map>, where <split map> is a map (the JSON file plan and move take: packs bottom first, then files and folders to move)",
    ])
  })


  it("print a loop that exists in the declared dependencies", () => {
    const space = workspace(
      [
        pack("app/doom", { dependencies: ["app/media", "app/redact"] }),
        pack("app/media", { dependencies: ["app/doom"] }),
        pack("app/redact", { dependencies: ["app/doom"] }),
      ],
      [],
    )
    expect(findings(space).map((item) => item.message)).toEqual([
      "dependencies form a cycle: app/doom -> app/media -> app/doom (the loop holds app/doom, app/media, app/redact); remove the dependency that should not be there from its pack.yml and move the code that needs it; then run ts-packwerk check",
    ])
  })
})

describe("dependencyCycles", () => {
  it("finds each strongly connected set once, and self loops", () => {
    const cycles = dependencyCycles([
      pack("a", { dependencies: ["b"] }),
      pack("b", { dependencies: ["c"] }),
      pack("c", { dependencies: ["a", "d"] }),
      pack("d"),
      pack("e", { dependencies: ["e"] }),
    ])
    expect(cycles).toEqual([["a", "b", "c"], ["e"]])
  })
})

describe("referenceLoops", () => {
  it("finds packs whose real references form a loop, with the uses no pack.yml declares", () => {
    const space = workspace(
      [
        pack("app/a", { dependencies: ["app/b"] }),
        pack("app/b", { dependencies: ["app/c"] }),
        pack("app/c"),
        pack("app/d", { dependencies: ["app/e"] }),
        pack("app/e", { dependencies: ["app/d"] }),
        pack("lib/f"),
      ],
      [
        uses("app/a/x.ts", "app/b/index.ts"),
        uses("app/b/x.ts", "app/c/index.ts"),
        uses("app/c/x.ts", "app/a/index.ts"),
        uses("app/d/x.ts", "app/e/index.ts"),
        uses("app/e/x.ts", "app/d/index.ts"),
        uses("app/c/x.ts", "lib/f/index.ts", "@acme/f"),
        uses("lib/f/x.ts", "app/c/index.ts", "@acme/c"),
      ],
      ["app", "lib/f"],
    )
    expect(referenceLoops(space)).toEqual([{ packs: ["app/a", "app/b", "app/c"], undeclared: [["app/c", "app/a"]] }])
  })
})
