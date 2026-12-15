const lineStep = 10
const farAbove = 1.25
const farSlack = 2

export const advisedLimit = (budget: string, count: number, headroom: number): number => {
  const grown = count * (1 + headroom)
  return budget === "max_lines" ? Math.ceil(grown / lineStep) * lineStep : Math.ceil(grown)
}

const band = (budget: string, count: number, headroom: number): number =>
  Math.max(count * farAbove + farSlack, advisedLimit(budget, count, headroom))

export const percentText = (headroom: number): string => {
  const tenths = Math.round(headroom * 1000) / 10
  return `${Number.isInteger(tenths) ? String(tenths) : tenths.toFixed(1)}%`
}

export const driftHow = (budget: string, limit: number, count: number, headroom: number): "below" | "at" | "above" | undefined => {
  if (count === 0) return undefined
  if (limit > count && limit <= band(budget, count, headroom)) return undefined
  return limit < count ? "below" : limit === count ? "at" : "above"
}

export const driftWords = (budget: string, limit: number, count: number, headroom: number): string | undefined => {
  const how = driftHow(budget, limit, count, headroom)
  if (how === undefined) return undefined
  const sits = { below: "sits below its count", at: "sits at its count", above: "sits far above its count" }[how]
  return `${budget} of ${String(limit)} ${sits} of ${String(count)}; set it to about ${String(advisedLimit(budget, count, headroom))}, ${percentText(headroom)} above`
}
