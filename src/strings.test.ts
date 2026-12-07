import { describe, expect, it } from "vitest"
import { forgetStrings, stringsCached, stringsOf, warmStrings } from "./strings.ts"

const items = [
  { file: "a.ts", source: 'import { x } from "./x.js"\nexport * from "./y.js"\nvi.mock("./z.js")\n' },
  { file: "b.ts", source: 'const url = new URL("./icon.svg", import.meta.url)\nexport const pages = import.meta.glob(["./p/*.ts"])\n' },
  { file: "c.ts", source: 'export type T = import("./t.js").T\nexport const later = () => import(`./later.js`)\n' },
  { file: "d.ts", source: "export const broken = (\n" },
]

describe("warmStrings", () => {
  it("finds in worker threads the strings a file holds, as one thread does", async () => {
    forgetStrings()
    const here = items.map(({ file, source }) => stringsOf(file, source))
    await warmStrings(items, 2)
    expect(items.map(({ file, source }) => stringsCached(file, source))).toEqual(here)
    expect(here.flat().map((item) => item.value)).toEqual(
      expect.arrayContaining(["./x.js", "./y.js", "./z.js", "./icon.svg", "./p/*.ts", "./t.js", "./later.js"]),
    )
    forgetStrings()
  })
})
