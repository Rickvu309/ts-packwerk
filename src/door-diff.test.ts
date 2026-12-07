import { readFileSync } from "node:fs"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { runCli } from "./cli.ts"
import { app, makeRepo, type Repo } from "./fixture.ts"

let repo: Repo
afterEach(() => repo.remove())

const kit = {
  "apps/web/src/kit/pack.yml": "layer: platform\npublic:\n  runtime: [index.ts]\n  testing: [testing/index.ts]\n",
  "apps/web/src/kit/index.ts": 'export const button = "button"\nexport type Theme = { ink: string }\n',
  "apps/web/src/kit/testing/index.ts": "export const fakeTheme = {}\n",
}

const run = async (...argv: string[]) => {
  const out: string[] = []
  const code = await runCli([...argv, "--root", repo.root], {
    out: (text) => out.push(text),
    err: (text) => out.push(text),
  })
  return { code, out: out.join("\n") }
}

const saved = async () => {
  repo = makeRepo({ ...app, ...kit })
  repo.link("apps/web/node_modules/@acme/core", "packages/core")
  repo.write("door.json", (await run("door", "apps/web/src/kit", "--json")).out)
  return path.join(repo.root, "door.json")
}

describe("door --against", () => {
  it("prints no change against the door it saved", async () => {
    const file = await saved()
    const result = await run("door", "apps/web/src/kit", "--against", file, "--fail-on-removed")
    expect(result.code).toBe(0)
    expect(result.out).toBe([`# apps/web/src/kit door against ${file}`, "runtime: no change", "testing: no change"].join("\n"))
  })

  it("lists names added and removed per interface, and fails on a removal only when asked", async () => {
    const file = await saved()
    repo.write("apps/web/src/kit/index.ts", 'export const button = "button"\nexport const icon = 1\nexport const badge = 2\n')
    const result = await run("door", "apps/web/src/kit", "--against", file)
    expect(result.code).toBe(0)
    expect(result.out).toBe(
      [
        `# apps/web/src/kit door against ${file}`,
        "runtime: 2 added: badge, icon; 1 removed: Theme",
        "testing: no change",
      ].join("\n"),
    )
    expect((await run("door", "apps/web/src/kit", "--against", file, "--fail-on-removed")).code).toBe(1)
  })

  it("passes --fail-on-removed when names were only added", async () => {
    const file = await saved()
    repo.write("apps/web/src/kit/testing/index.ts", "export const fakeTheme = {}\nexport const fakeIcon = 1\n")
    const result = await run("door", "apps/web/src/kit", "--against", file, "--fail-on-removed", "--json")
    expect(result.code).toBe(0)
    expect(JSON.parse(result.out)).toEqual({
      pack: "apps/web/src/kit",
      interfaces: [
        { name: "runtime", added: [], removed: [] },
        { name: "testing", added: ["fakeIcon"], removed: [] },
      ],
    })
  })

  it("refuses a file that is not a saved door", async () => {
    const file = await saved()
    repo.write("door.json", readFileSync(file, "utf8").replace('"interfaces"', '"faces"'))
    const result = await run("door", "apps/web/src/kit", "--against", file)
    expect(result.code).toBe(2)
    expect(result.out).toBe(`${file} has no interfaces list; save it with door <pack> --json`)
  })

  it("points a missing saved door at the command that writes one", async () => {
    await saved()
    const result = await run("door", "apps/web/src/kit", "--against", "old.json")
    expect(result.code).toBe(2)
    expect(result.out).toBe("old.json does not exist; run ts-packwerk door apps/web/src/kit --json > old.json")
  })
})
