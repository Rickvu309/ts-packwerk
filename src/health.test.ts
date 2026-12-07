import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { runCli } from "./cli.ts"
import { app, makeRepo, type Repo } from "./fixture.ts"
import { baseHealth } from "./health.ts"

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

const git = (...args: string[]) => execFileSync("git", ["-C", repo.root, ...args], { stdio: "pipe" }).toString()

const commit = (message: string) => {
  git("add", "-A")
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", message)
  return git("rev-parse", "HEAD").trim()
}

const kit = () => {
  repo = makeRepo({
    ...app,
    "apps/web/src/kit/pack.yml":
      "layer: platform\npublic: [index.ts, theme.ts]\nmax_public_names: 4\nmax_lines: 10\nmax_files: { .: 6 }\n",
    "apps/web/src/kit/index.ts": 'export const button = "button"\nexport { small } from "./sizes.js"\n',
    "apps/web/src/kit/sizes.ts": "export const small = 1\n\nexport const large = 2\n",
    "apps/web/src/kit/sizes.test.ts": 'import { small } from "./sizes.js"\nexport const seen = small\n',
    "apps/web/src/kit/pack_todo.yml":
      "apps/web/src/editor:\n  apps/web/src/editor/editor.ts:\n    violations: [privacy]\n    files: [apps/web/src/kit/sizes.ts]\n",
  })
  repo.link("apps/web/node_modules/@acme/core", "packages/core")
  git("init", "-q")
  return commit("base")
}

describe("health", { timeout: 20_000 }, () => {
  it("prints one line per pack, sorted, with size, door, depth, largest folder, todos and budget headroom", async () => {
    kit()
    const result = await run("health")
    expect(result.code).toBe(0)
    const lines = result.out.split("\n")
    expect(lines[0]).toMatch(/^pack\s+files\s+lines\s+names\s+depth\s+largest folder\s+todos\s+budgets$/)
    expect(lines.slice(1, 4).map((line) => line.split(/\s+/)[0])).toEqual([
      "apps/web/src",
      "apps/web/src/editor",
      "apps/web/src/kit",
    ])
    expect(lines[3]).toMatch(
      /^apps\/web\/src\/kit\s+6\s+6\s+3\s+2\.0\s+\. 6\s+1\s+max_public_names 1 left, max_lines 4 left, max_files \. 0 left$/,
    )
    expect(lines[1]).toMatch(/^apps\/web\/src\s+2\s+3\s+0\s+-\s+\. 2\s+0\s+none$/)
    expect(lines.at(-1)).toBe("run ts-packwerk context <pack> to work in one pack, or ts-packwerk health --base <ref> to see what a change made worse")
  })

  it("gives every measure in --json, with no depth when a pack exports nothing", async () => {
    kit()
    repo.write("apps/web/src/empty/pack.yml", "layer: platform\n")
    repo.write("apps/web/src/empty/notes.md", "hi\n")
    const result = await run("health", "--json")
    const parsed = JSON.parse(result.out) as { packs: Record<string, unknown>[] }
    expect(parsed.packs.find((item) => item.pack === "apps/web/src/empty")).toEqual({
      pack: "apps/web/src/empty",
      files: 2,
      lines: 0,
      publicNames: 0,
      depth: null,
      largestFolder: { folder: ".", files: 2 },
      todos: 0,
      budgets: [],
    })
    expect(parsed.packs.find((item) => item.pack === "apps/web/src/kit")?.budgets).toEqual([
      { budget: "max_public_names", limit: 4, count: 3, left: 1 },
      { budget: "max_lines", limit: 10, count: 6, left: 4 },
      { budget: "max_files .", limit: 6, count: 6, left: 0 },
    ])
  })

  it("names what got worse and better since a base, worse first, and fails on worse only when asked", async () => {
    const base = kit()
    repo.write("apps/web/src/kit/index.ts", 'export const button = "button"\nexport { small, large } from "./sizes.js"\n')
    repo.write("apps/web/src/editor/notes.md", "plan\n")
    repo.write("apps/web/src/kit/pack_todo.yml", "")
    commit("plant")
    const result = await run("health", "--base", base)
    expect(result.code).toBe(0)
    expect(result.out.split("\n")).toEqual([
      `since ${base}:`,
      "apps/web/src/editor  worse: files 4 -> 5, largest folder 4 -> 5",
      "apps/web/src/kit  worse: public names 3 -> 4, depth 2.0 -> 1.5; better: todos 1 -> 0",
      "run ts-packwerk health to see every measure; with --fail-on-worse, a measure that got worse fails",
    ])
    const failing = await run("health", "--base", base, "--fail-on-worse")
    expect(failing.code).toBe(1)
    const json = JSON.parse((await run("health", "--base", base, "--json")).out) as { changes: unknown[] }
    expect(json.changes[1]).toEqual({
      pack: "apps/web/src/kit",
      status: "changed",
      worse: [
        { measure: "public names", before: 3, after: 4 },
        { measure: "depth", before: 2, after: 1.5 },
      ],
      better: [{ measure: "todos", before: 1, after: 0 }],
    })
  })

  it("counts a budget raised or dropped as worse and a lowered one as better, and names new and gone packs", async () => {
    const base = kit()
    repo.write(
      "apps/web/src/kit/pack.yml",
      "layer: platform\npublic: [index.ts, theme.ts]\nmax_public_names: 3\nmax_lines: 12\n",
    )
    rmSync(path.join(repo.root, "apps/web/src/editor"), { recursive: true })
    repo.write("apps/web/src/pack.yml", "layer: app\ndependencies: [apps/web/src/kit]\n")
    repo.write("apps/web/src/main.ts", 'import { button } from "./kit/index.js"\nexport const main = [button]\n')
    repo.write("apps/web/src/tools/pack.yml", "layer: platform\n")
    repo.write("apps/web/src/tools/index.ts", "export const tool = 1\n")
    commit("change budgets")
    const result = await run("health", "--base", base, "--fail-on-worse")
    expect(result.code).toBe(1)
    expect(result.out).toContain("apps/web/src/kit  worse: max_lines 10 -> 12, max_files . 6 -> none; better: max_public_names 4 -> 3")
    expect(result.out).toContain("apps/web/src/editor  gone")
    expect(result.out).toContain("apps/web/src/tools  new")
  })

  it("says nothing changed when the base measures the same", async () => {
    const base = kit()
    const result = await run("health", "--base", base, "--fail-on-worse")
    expect(result.code).toBe(0)
    expect(result.out.split("\n")[1]).toBe("no pack got worse or better")
  })

  it("refuses --fail-on-worse without a base", async () => {
    kit()
    const result = await run("health", "--fail-on-worse")
    expect(result.code).toBe(2)
    expect(result.out).toBe("--fail-on-worse compares with a base; run ts-packwerk health --base <ref> --fail-on-worse")
  })

  it("refuses a ref that is not a commit, in one line with exit 2", async () => {
    kit()
    const result = await run("health", "--base", "nope")
    expect(result.code).toBe(2)
    expect(result.out).toBe(`--base nope is not a commit in ${repo.root}; name a branch, tag or commit, as in ts-packwerk health --base origin/main`)
  })

  it("reads the base in a temporary checkout under the temp folder it is given, and removes it", async () => {
    const base = kit()
    const temp = mkdtempSync(path.join(tmpdir(), "health-temp-"))
    try {
      const measured = await baseHealth(repo.root, base, temp)
      expect(typeof measured === "string" ? measured : measured.packs.map((item) => item.pack)).toEqual([
        "apps/web/src",
        "apps/web/src/editor",
        "apps/web/src/kit",
      ])
      expect(readdirSync(temp)).toEqual([])
      expect(git("worktree", "list").trim().split("\n")).toHaveLength(1)
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })

  it("removes the temporary checkout when the base cannot be measured", async () => {
    kit()
    repo.write("packwerk.yml", "include: [1\n")
    commit("break config")
    repo.write("packwerk.yml", app["packwerk.yml"])
    const temp = mkdtempSync(path.join(tmpdir(), "health-temp-"))
    try {
      const measured = await baseHealth(repo.root, "HEAD", temp)
      expect(measured).toMatch(/^ts-packwerk cannot read the packs at HEAD: packwerk\.yml is not valid YAML/)
      expect(readdirSync(temp)).toEqual([])
      expect(git("worktree", "list").trim().split("\n")).toHaveLength(1)
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })
  const renameKit = (to: string) => {
    git("mv", "apps/web/src/kit", to)
    repo.write("apps/web/src/pack.yml", `layer: app\ndependencies: [apps/web/src/editor, ${to}]\n`)
    repo.write("apps/web/src/editor/pack.yml", `layer: feature\ndependencies: [${to}]\n`)
  }

  it("matches a renamed pack to what it was and fails when it got worse", async () => {
    const base = kit()
    renameKit("apps/web/src/ui")
    repo.write("apps/web/src/ui/index.ts", 'export const button = "button"\nexport { small, large } from "./sizes.js"\n')
    commit("rename")
    const result = await run("health", "--base", base, "--fail-on-worse")
    expect(result.code).toBe(1)
    expect(result.out).toContain("apps/web/src/ui (was apps/web/src/kit)  worse: public names 3 -> 4")
    expect(result.out).not.toContain("apps/web/src/kit  gone")
    expect(result.out).not.toContain("apps/web/src/ui  new")
    const json = JSON.parse((await run("health", "--base", base, "--json")).out) as { changes: unknown[] }
    expect(json.changes[0]).toMatchObject({ pack: "apps/web/src/ui", from: "apps/web/src/kit", status: "changed" })
  })

  it("says a renamed pack that kept every measure was renamed, and passes", async () => {
    const base = kit()
    renameKit("apps/web/src/ui")
    commit("rename")
    const result = await run("health", "--base", base, "--fail-on-worse")
    expect(result.code).toBe(0)
    expect(result.out).toContain("apps/web/src/ui (was apps/web/src/kit)  renamed")
  })

  it("compares a new pack that took files from a pack that stays with that pack", async () => {
    const base = kit()
    repo.write("apps/web/src/big/pack.yml", "layer: platform\n")
    git("mv", "apps/web/src/kit/sizes.ts", "apps/web/src/big/sizes.ts")
    repo.write("apps/web/src/big/more.ts", "export const more = 3\n".repeat(8))
    repo.write("apps/web/src/kit/index.ts", 'export const button = "button"\nexport { small } from "../big/sizes.js"\n')
    commit("split")
    const result = await run("health", "--base", base, "--fail-on-worse")
    expect(result.code).toBe(1)
    expect(result.out).toMatch(/apps\/web\/src\/big \(from apps\/web\/src\/kit\)  worse: lines 6 -> 11; better: files 6 -> 3/)
  })

  const windows = process.platform === "win32"
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    const sent = windows ? "raised inside the process, as Windows sends no signal to a child" : "sent during the checkout"
    it(`removes the temporary checkout and exits ${String(code)} on ${signal} ${sent}`, () => {
      const base = kit()
      const hooks = path.join(repo.root, ".hooks")
      repo.write(".hooks/post-checkout", `#!/bin/sh\nkill -${signal.slice(3)} "$HEALTH_PID"\n`)
      chmodSync(path.join(hooks, "post-checkout"), 0o755)
      if (!windows) git("config", "core.hooksPath", hooks)
      const temp = mkdtempSync(path.join(tmpdir(), "health-temp-"))
      try {
        const raise = windows ? `setImmediate(() => process.emit(${JSON.stringify(signal)})); ` : ""
        const script = `process.env.HEALTH_PID = String(process.pid); const { baseHealth } = await import(${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, "health.ts")).href)}); ${raise}await baseHealth(${JSON.stringify(repo.root)}, ${JSON.stringify(base)}, ${JSON.stringify(temp)}); console.log("finished")`
        const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" })
        expect(child.status).toBe(code)
        expect(child.stdout).not.toContain("finished")
        expect(readdirSync(temp)).toEqual([])
        expect(git("worktree", "list").trim().split("\n")).toHaveLength(1)
      } finally {
        rmSync(temp, { recursive: true, force: true })
      }
    })
  }
})
