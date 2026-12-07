import { afterEach, describe, expect, it } from "vitest"
import { runCli } from "./cli.ts"
import { makeRepo, type Repo } from "./fixture.ts"

let repo: Repo
afterEach(() => repo.remove())

const run = async (...argv: string[]) => {
  const err: string[] = []
  const code = await runCli([...argv, "--root", repo.root], { out: () => undefined, err: (text) => err.push(text) })
  return { code, err: err.join("\n") }
}

describe("a flag with no value", () => {
  it.each([
    [["health", "--base"], "--base needs a value, as in ts-packwerk health --base <ref>"],
    [["health", "--base", "--json"], "--base needs a value, as in ts-packwerk health --base <ref>"],
    [["split", "--map", "m.json", "--step"], "--step needs a value, as in ts-packwerk split --map m.json --step <n>"],
  ])("is a usage error naming the form: %s", async (argv, message) => {
    repo = makeRepo({ "packwerk.yml": 'include: ["**/*.ts"]\n', "package.json": "{}" })
    const result = await run(...argv)
    expect(result).toEqual({ code: 2, err: message })
  })
})
