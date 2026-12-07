import { execFileSync } from "node:child_process"
import { rmSync, symlinkSync } from "node:fs"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { makeRepo, type Repo } from "./fixture.ts"
import { runCli } from "./cli.ts"
import { trackedFiles } from "./tracked.ts"

let repo: Repo
afterEach(() => repo.remove())

const files = {
  "README.md": "# a\n",
  "src/a.ts": "export const a = 1\n",
  "src/data/card.json": "{}\n",
  "node_modules/x/index.js": "",
  "dist/a.js": "",
  ".gitignore": "ignored.log\nnode_modules\ndist\n",
  "ignored.log": "",
}

describe("trackedFiles", () => {
  it("lists every file git holds or would add, and leaves out ignored and deleted ones", () => {
    repo = makeRepo(files)
    const run = (...args: string[]) => execFileSync("git", ["-C", repo.root, ...args], { stdio: "pipe" })
    run("init", "-q")
    run("add", "README.md", "src/a.ts", ".gitignore")
    repo.write("src/new.ts", "")
    repo.write("nested/inner.ts", "")
    run("-C", "nested", "init", "-q")
    rmSync(path.join(repo.root, "README.md"))
    expect(trackedFiles(repo.root)).toEqual([".gitignore", "src/a.ts", "src/data/card.json", "src/new.ts"])
  })

  it("walks the folder outside git, skipping node_modules, dist and .git", () => {
    repo = makeRepo(files)
    expect(trackedFiles(repo.root)).toEqual([
      ".gitignore",
      "README.md",
      "ignored.log",
      "src/a.ts",
      "src/data/card.json",
    ])
  })

  it("walks the disk when the enclosing repository ignores the root, leaving a nested repository out", () => {
    repo = makeRepo({ ".gitignore": "inner/\n", "inner/a.ts": "", "inner/sub/b.ts": "", "inner/nested/c.ts": "" })
    const run = (...args: string[]) => execFileSync("git", ["-C", repo.root, ...args], { stdio: "pipe" })
    run("init", "-q")
    run("-C", "inner/nested", "init", "-q")
    expect(trackedFiles(path.join(repo.root, "inner"))).toEqual(["a.ts", "sub/b.ts"])
  })

  it("keeps a broken link and counts a link to a folder as one file, in git and outside it", () => {
    repo = makeRepo({ "src/a.ts": "", "data/x.json": "{}" })
    symlinkSync("nowhere", path.join(repo.root, "broken.txt"))
    repo.link("linked", "data")
    expect(trackedFiles(repo.root)).toEqual(["broken.txt", "data/x.json", "linked", "src/a.ts"])
    const inGit = makeRepo({ "src/a.ts": "", "data/x.json": "{}" })
    try {
      symlinkSync("nowhere", path.join(inGit.root, "broken.txt"))
      inGit.link("linked", "data")
      execFileSync("git", ["-C", inGit.root, "init", "-q"], { stdio: "pipe" })
      execFileSync("git", ["-C", inGit.root, "add", "-A"], { stdio: "pipe" })
      expect(trackedFiles(inGit.root)).toEqual(["broken.txt", "data/x.json", "linked", "src/a.ts"])
    } finally {
      inGit.remove()
    }
  })

  it("refuses a file include matches that cannot be read, in one config line", async () => {
    repo = makeRepo({ "packwerk.yml": 'include: ["src/**/*.ts"]\n', "src/pack.yml": "", "src/a.ts": "" })
    symlinkSync("nowhere.ts", path.join(repo.root, "src/broken.ts"))
    const out: string[] = []
    const code = await runCli(["check", "--root", repo.root], { out: (text) => out.push(text), err: (text) => out.push(text) })
    expect(out).toEqual([
      "config  src/broken.ts matches include but cannot be read; fix or remove it, or add it to exclude in packwerk.yml; then run ts-packwerk check",
    ])
    expect(code).toBe(2)
  })
})
