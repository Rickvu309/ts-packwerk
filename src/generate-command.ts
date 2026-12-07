import { existsSync, realpathSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { adopt } from "./adopt.ts"
import { holdsCode, planGenerated, writeGenerated } from "./generate.ts"
import { openWorkspace, packOf, type Pack, type Workspace } from "./workspace.ts"

type Io = { readonly out: (line: string) => void; readonly err: (line: string) => void }

export const generate = (workspace: Workspace, packs: readonly Pack[], dryRun: boolean, json: boolean, io: Io): number => {
  const { planned, problems } = planGenerated(workspace, packs)
  const refused = [...problems.map((problem) => problem.message), ...holdsCode(workspace.root, planned)]
  if (refused.length > 0) {
    for (const message of refused) io.err(message)
    return 2
  }
  const { written, current } = writeGenerated(workspace.root, planned, dryRun)
  if (json) {
    io.out(JSON.stringify({ dryRun, written, current }, null, 2))
    return 0
  }
  for (const item of written) io.out(`${dryRun ? "would write" : "wrote"} ${item.file}: ${item.difference}`)
  io.out(
    planned.length === 0
      ? "no pack declares a door or lists; add door: or lists: to a pack.yml, then run ts-packwerk generate"
      : `${String(written.length)} ${dryRun ? "to write" : "written"}, ${String(current.length)} current`,
  )
  return 0
}

const inRoot = (root: string, given: string): string => {
  const full = path.isAbsolute(given) ? given : path.join(root, given)
  const real = existsSync(full) ? realpathSync(full) : full
  return path.relative(realpathSync(root), real).split(path.sep).join("/")
}

const rewriteDoor = async (root: string, file: string): Promise<void> => {
  const workspace = await openWorkspace(root)
  const pack = packOf(workspace.packs, file)
  if (pack === undefined || workspace.problems.length > 0) return
  const { planned, problems } = planGenerated(workspace, [pack])
  const door = planned.find((item) => item.file === file)
  if (problems.length === 0 && door !== undefined) writeFileSync(path.join(root, file), door.text)
}

export const adoptDoor = async (workspace: Workspace, given: string, dryRun: boolean, json: boolean, io: Io): Promise<number> => {
  const root = workspace.root
  const file = inRoot(root, given)
  const pack = packOf(workspace.packs, file)
  if (pack === undefined || !statSync(path.join(root, file), { throwIfNoEntry: false })?.isFile()) {
    io.err(`${file} is not a file in any pack; name a pack's door file, as in ts-packwerk generate --adopt packages/kit/src/index.ts`)
    return 2
  }
  const result = adopt(root, pack, file, dryRun)
  if (typeof result === "string") {
    io.err(result)
    return 2
  }
  if (!dryRun) await rewriteDoor(root, file)
  const verb = !result.changed ? "already holds" : dryRun ? "would write" : "wrote"
  io.out(
    json
      ? JSON.stringify({ ...result, dryRun }, null, 2)
      : `${result.manifest} ${verb} door ${result.key}: ${String(result.sources)} sources, ${String(result.names)} names; run ts-packwerk generate ${pack.name}`,
  )
  return 0
}
