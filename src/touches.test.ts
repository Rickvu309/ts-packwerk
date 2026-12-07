import { execFileSync } from "node:child_process"
import { afterEach, describe, expect, it } from "vitest"
import { runCli } from "./cli.ts"
import { app, makeRepo, type Repo } from "./fixture.ts"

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

const open = () => {
  repo = makeRepo(app)
  repo.link("apps/web/node_modules/@acme/core", "packages/core")
}

describe("touches", () => {
  it("names one pack when a change stays among its private files", async () => {
    open()
    const result = await run("touches", "apps/web/src/editor/editor.ts", "apps/web/src/editor/lazy.ts", "--max", "1")
    expect(result.code).toBe(0)
    expect(result.out).toBe(["apps/web/src/editor  private only, 2 files", "1 pack edited"].join("\n"))
  })

  it("names the public files a change edits and fails above --max", async () => {
    open()
    const result = await run(
      "touches",
      "apps/web/src/kit/index.ts",
      "apps/web/src/editor/lazy.ts",
      "apps/web/src/kit/pack.yml",
      "README.md",
      "--max",
      "1",
    )
    expect(result.code).toBe(1)
    expect(result.out).toBe(
      [
        "apps/web/src/editor  private only, 1 file",
        "apps/web/src/kit  public: apps/web/src/kit/index.ts, apps/web/src/kit/pack.yml",
        "outside any pack: 1 file",
        "2 packs edited, more than --max 1",
      ].join("\n"),
    )
  })

  it("counts a package without a pack.yml as one unit, like affected", async () => {
    open()
    const result = await run("touches", "packages/core/src/index.ts", "--json")
    expect(result.code).toBe(0)
    expect(JSON.parse(result.out)).toEqual({
      packs: [{ pack: "packages/core", public: [], private: ["packages/core/src/index.ts"] }],
      outside: [],
    })
  })

  it("reads the diff from --base without file arguments", async () => {
    open()
    const git = (...args: string[]) => execFileSync("git", ["-C", repo.root, ...args], { encoding: "utf8" })
    git("init", "-q", "-b", "main")
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base")
    git("add", ".")
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "all")
    repo.write("apps/web/src/editor/lazy.ts", "export const lazy = 2\n")
    const result = await run("touches", "--base", "HEAD")
    expect(result.out).toBe(["apps/web/src/editor  private only, 1 file", "1 pack edited"].join("\n"))
  })

  it("names both packs of a file moved between them since --base", async () => {
    open()
    const git = (...args: string[]) => execFileSync("git", ["-C", repo.root, ...args], { encoding: "utf8" })
    git("init", "-q", "-b", "main")
    git("add", ".")
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "all")
    git("mv", "apps/web/src/editor/lazy.ts", "apps/web/src/kit/lazy.ts")
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "move")
    const result = await run("touches", "--base", "HEAD~1")
    expect(result.out).toBe(
      ["apps/web/src/editor  private only, 1 file", "apps/web/src/kit  private only, 1 file", "2 packs edited"].join("\n"),
    )
  })

  it("calls a deleted default index file public, since it was the pack's door", async () => {
    open()
    const git = (...args: string[]) => execFileSync("git", ["-C", repo.root, ...args], { encoding: "utf8" })
    git("init", "-q", "-b", "main")
    git("add", ".")
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "all")
    git("rm", "-q", "apps/web/src/editor/index.ts")
    const result = await run("touches", "--base", "HEAD")
    expect(result.out).toBe(["apps/web/src/editor  public: apps/web/src/editor/index.ts", "1 pack edited"].join("\n"))
  })

  it("prints one line and exits 2 when git cannot read the base", async () => {
    open()
    execFileSync("git", ["-C", repo.root, "init", "-q"])
    for (const command of ["touches", "affected"]) {
      const result = await run(command, "--base", "nowhere")
      expect(result.code).toBe(2)
      expect(result.out).toBe("git merge-base HEAD nowhere failed: fatal: Not a valid object name HEAD")
    }
  })

  it("refuses a --max that is not a whole number", async () => {
    open()
    const result = await run("touches", "apps/web/src/main.ts", "--max", "one")
    expect(result.code).toBe(2)
    expect(result.out).toBe("--max takes a whole number, not one; as in ts-packwerk touches --max 1")
  })
})
