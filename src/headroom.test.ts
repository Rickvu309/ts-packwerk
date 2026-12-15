import { describe, expect, it } from "vitest"
import { advisedLimit, driftHow, driftWords } from "./headroom.ts"

describe("budget headroom", () => {
  it("matches the 10% rule: lines round up to the next 10, other budgets to the next whole number", () => {
    expect(advisedLimit("max_lines", 6364, 0.1)).toBe(7010)
    expect(advisedLimit("max_public_names", 20, 0.1)).toBe(22)
    expect(advisedLimit("max_files src", 5, 0.1)).toBe(6)
    expect(advisedLimit("max_lines", 5, 0.1)).toBe(10)
    expect(advisedLimit("max_public_names", 2, 0.1)).toBe(3)
  })

  it("names a limit at its count, below its count, or far above it, and stays quiet inside the band", () => {
    expect(driftWords("max_lines", 6364, 6364, 0.1)).toBe(
      "max_lines of 6364 sits at its count of 6364; set it to about 7010, 10% above",
    )
    expect(driftWords("max_lines", 100, 6364, 0.1)).toContain("sits below its count of 6364")
    expect(driftWords("max_public_names", 40, 20, 0.1)).toBe(
      "max_public_names of 40 sits far above its count of 20; set it to about 22, 10% above",
    )
    expect(driftWords("max_lines", 7010, 6364, 0.1)).toBeUndefined()
    expect(driftWords("max_lines", 0, 0, 0.1)).toBeUndefined()
    expect(driftHow("max_lines", 7957, 6364, 0.1)).toBeUndefined()
    expect(driftHow("max_lines", 7958, 6364, 0.1)).toBe("above")
  })
})
