import { afterEach, describe, expect, it } from "vitest"
import { app, makeRepo, type Repo } from "./fixture.ts"
import { newResolver } from "./resolver.ts"
import { scanHere, scanInWorkers } from "./scan-pool.ts"
import { openSetup } from "./workspace.ts"

let repo: Repo
afterEach(() => repo.remove())

describe("scanAll", () => {
  it("finds the same requests, targets and table uses in worker threads as in this one", async () => {
    repo = makeRepo({
      ...app,
      "apps/web/src/editor/pack.yml": "layer: feature\ndependencies: [apps/web/src/kit]\nowns_tables: [deck.doom]\n",
      "apps/web/src/editor/store.ts": 'export const read = "select * from deck.doom"\nexport const shape = (): import("../kit/theme.js").Theme => ({ ink: "" })\n',
      "apps/web/src/editor/parts.ts": 'import * as kit from "../kit/index.js"\nexport const parts = import.meta.glob("./*.ts")\nexport const all = kit\n',
    })
    repo.link("apps/web/node_modules/@acme/core", "packages/core")
    const setup = openSetup(repo.root)
    const here = await scanHere(setup.job, newResolver())
    const threads = await scanInWorkers(setup.job, 3)
    expect(here.flatMap((scan) => scan.requests).length).toBeGreaterThan(5)
    expect(here.flatMap((scan) => scan.tableUses)).toHaveLength(1)
    expect(threads).toEqual(here)
  })
})
