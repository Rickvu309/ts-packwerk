import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { door, doorText } from "./door.ts"
import { adoptDoor, generate } from "./generate-command.ts"
import { runNew } from "./new.ts"
import { runShrink } from "./shrink.ts"
import { doorDiff, doorDiffText, parseSavedDoor } from "./door-diff.ts"
import { contextText, context, explainLines } from "./context.ts"
import { graphText, packGraph } from "./graph.ts"
import { baseHealth, changesText, doorWorkspace, gotWorse, health, healthChanges, healthText, sources } from "./health.ts"
import { compareText, intoPacksJson, intoPacksText, mapProblems, plan, planIntoPacks, planText, readPackMap, totals, type PackMap } from "./plan.ts"
import { forgetTexts, move, readMoveMap } from "./move.ts"
import { split } from "./split.ts"
import { affected, docs, loopMembers, sarif, starterConfig } from "./report.ts"
import {
  budgetNotes,
  findings,
  measures,
  referenceLoops,
  todoRules,
  type Finding,
  type Loop,
} from "./rules.ts"
import { budgetsAt, sinceBase, type BaseBudgets } from "./base-budgets.ts"
import { folderNotes, whereText, whereTo } from "./layout.ts"
import { git, GitError } from "./git.ts"
import { homesFile, placeFor, readHomes, staleHome, writeHomes } from "./homes.ts"
import { forgetTracked } from "./tracked.ts"
import { forgetParsed } from "./parsed.ts"
import { whereArgument } from "./where-arg.ts"
import { ConfigError, judge, readTodos, writeTodos, type Verdict } from "./todo.ts"
import { givenFiles, testsCommand } from "./tests.ts"
import { touches, touchesText } from "./touches.ts"
import { configFile, openWorkspace, openSetup, packOf, type Pack, type Workspace } from "./workspace.ts"

type Io = { readonly out: (line: string) => void; readonly err: (line: string) => void; readonly step?: (what: string) => void }

const usage = `usage: ts-packwerk <command> [options]

commands:
  init                  write a starter ${configFile}
  check [--json|--sarif]  report references that break pack rules and are not in a pack_todo.yml
  update-todo           remove fixed violations from pack_todo.yml files
  update-todo --all     record every current violation, and with homes on every homeless file in ${homesFile}, for a repo adopting packs
  explain <pack>        describe a pack: its rules, who may use it, public paths, budgets, units, what it uses and what uses it
  door <pack> [--json]  every name the pack's public files export, who uses each, and the ones nobody or only tests use
  door <pack> --against <door.json> [--fail-on-removed]  names added and removed since a saved door --json
  graph <pack> [--json] imports among the pack's own files: value and type-only edges, the most imported files, cycles
  plan --map <file> [--json]  cost a split before moving: lines per pack, imports across and up the order, the door each pack needs; a map with no packs costs a move into packs that exist: what would cross which door, both ways
  compare <map> <map> [<map>]  the totals of two or three maps side by side
  affected [files...]   list the packs a change reaches; without files, the files changed since --base
  touches [files...] [--max <n>] [--json]  the packs whose own files a change edits, public files named; fail above n packs
  tests [files...] [--run <command>] [--batch <n>] [--strict] [--types] [--json]  the test files a change can break; without files, the files changed since --base
  docs --out <file>     write a page of every pack, its layer, interfaces and dependencies
  docs --out <file> --check  fail when that page is stale
  move <from> <to> [--expose] [--allow-violations]  move a file or folder and rewrite every reference to it; into another pack, through its doors, --expose making public the names it needs; --allow-violations writes a move that goes over a door budget or up a layer
  where <path or file name> [--json]  the pack and layout entry that admit a path, or up to five places it could go
  generate [pack...] [--dry-run] [--json]  write each door and list pack.yml declares, only where its meaning changed
  generate --adopt <door file>  write a hand-written door's re-exports into its pack.yml door entry
  new <unit folder or file> [--dry-run]  create the files a pack's layout needs for that unit
  new pack <folder> [--dry-run]  write a pack.yml with no dependencies
  shrink <pack> [--dry-run] [--json]  remove the public names nobody uses from the pack's door
  context <pack> [--full] [--json]  everything an agent needs to work in one pack, at most 200 lines
  health [--base <ref>] [--fail-on-worse] [--json]  one line per pack: files, lines, public names, depth, largest folder, todos, budget headroom; with --base, what got worse and better
  move --map <file>     move every entry of {"files": {from: to}, "folders": {from: to}}; --dry-run writes nothing
  split --map <file> [--step <n>] [--dry-run] [--json]  split a pack into the map's nested packs, one step per pack, bottom first

options:
  --root <dir>          repository root (default: nearest folder with ${configFile})
  --base <ref>          git ref for affected and touches (default: origin/main); with check, budgets may not rise above that ref's`

const line = (finding: Finding): string =>
  `${finding.line === 0 ? finding.file : `${finding.file}:${String(finding.line)}:${String(finding.column)}`}  ${finding.rule}  ${finding.message}`

const closedBy = (loop: Loop, verdict: Verdict): string => {
  const closing =
    ([from, to]: readonly [string, string]) =>
    (finding: Finding) =>
      finding.rule === "dependency" && finding.fromPack === from && finding.toPack === to
  if (loop.undeclared.some((edge) => verdict.fresh.some(closing(edge)))) return "new violations"
  return loop.undeclared.every((edge) => verdict.listed.some(closing(edge))) ? "known violations" : "unchecked uses"
}

const packNamed = (workspace: Workspace, name: string, io: Io): Pack | undefined => {
  const pack = workspace.packs.find((item) => item.name === name.replace(/\/$/, ""))
  if (pack === undefined) io.err(`no pack named ${name}; name one of these packs: ${workspace.packs.map((item) => item.name).join(", ")}`)
  return pack
}

const explain = (workspace: Workspace, name: string, io: Io): number => {
  const pack = packNamed(workspace, name, io)
  if (pack === undefined) return 2
  for (const text of explainLines(workspace, pack)) io.out(text)
  return 0
}

const findRoot = (start: string): string => {
  let directory = path.resolve(start)
  for (;;) {
    if (existsConfig(directory)) return directory
    const parent = path.dirname(directory)
    if (parent === directory) return path.resolve(start)
    directory = parent
  }
}

const existsConfig = (directory: string): boolean => existsSync(path.join(directory, configFile))

const valueOf = (args: string[], name: string): string | undefined => {
  const at = args.indexOf(name)
  return at >= 0 ? args.splice(at, 2)[1] : undefined
}

const changedSince = (root: string, base: string): string[] => {
  const fork = git(root, ["merge-base", "HEAD", base]).trim()
  const listed = [git(root, ["diff", "--name-only", "--no-renames", fork]), git(root, ["ls-files", "--others", "--exclude-standard"])]
  return [
    ...new Set(
      listed
        .join("\n")
        .split("\n")
        .filter((file) => file !== ""),
    ),
  ]
}

const distinctNames = (files: readonly string[]): string[] => {
  const parts = files.map((file) => path.resolve(file).replace(/\.json$/, "").split(path.sep))
  for (let depth = 1; ; depth += 1) {
    const names = parts.map((part) => part.slice(-depth).join("/"))
    if (new Set(names).size === names.length || parts.every((part) => part.length <= depth)) return names
  }
}

const flagsOf: Readonly<Record<string, readonly string[]>> = {
  init: [],
  check: ["--base", "--json", "--sarif"],
  "update-todo": ["--all", "--base"],
  explain: [],
  door: ["--against", "--fail-on-removed", "--json"],
  graph: ["--json"],
  plan: ["--json", "--map"],
  compare: ["--json"],
  affected: ["--base"],
  touches: ["--base", "--json", "--max"],
  tests: ["--base", "--batch", "--json", "--run", "--strict", "--types"],
  docs: ["--check", "--out"],
  move: ["--allow-violations", "--dry-run", "--expose", "--map"],
  split: ["--dry-run", "--json", "--map", "--step"],
  where: ["--json"],
  generate: ["--adopt", "--dry-run", "--json"],
  new: ["--dry-run"],
  shrink: ["--dry-run", "--json"],
  health: ["--base", "--fail-on-worse", "--json"],
  context: ["--full", "--json"],
}

const commands = Object.keys(flagsOf)

export const runCli = async (argv: readonly string[], io: Io): Promise<number> => {
  try {
    return await runCommand(argv, io)
  } catch (error) {
    const stderr = (error as { stderr?: unknown }).stderr
    const detail = Buffer.isBuffer(stderr) || typeof stderr === "string" ? String(stderr).trim().split("\n")[0] : ""
    const message = error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error)
    if (error instanceof ConfigError) {
      io.err(`config  ${error.message}`)
      return 2
    }
    io.err(error instanceof GitError || detail === undefined || detail === "" ? message : `${message}: ${detail}`)
    return 2
  }
}

const runCommand = async (argv: readonly string[], io: Io): Promise<number> => {
  forgetTracked()
  forgetParsed()
  forgetTexts()
  const args = [...argv]
  const asked = argv.filter((arg) => arg.startsWith("--"))
  const given = valueOf(args, "--root")
  const root = given === undefined ? findRoot(process.cwd()) : path.resolve(given)
  const out = valueOf(args, "--out")
  const mapFile = valueOf(args, "--map")
  const givenBase = valueOf(args, "--base")
  const base = givenBase ?? "origin/main"
  const against = valueOf(args, "--against")
  const max = valueOf(args, "--max")
  const adopted = valueOf(args, "--adopt")
  const stepText = valueOf(args, "--step")
  const runWith = valueOf(args, "--run")
  const batch = valueOf(args, "--batch")
  const flags = new Set(args.filter((arg) => arg.startsWith("--")))
  const json = flags.has("--json")
  const all = flags.has("--all")
  const [command, ...rest] = args.filter((arg) => !arg.startsWith("--"))
  if (command === undefined || command === "help" || flags.has("--help")) {
    io.out(usage)
    return command === undefined && !flags.has("--help") ? 2 : 0
  }
  if (!commands.includes(command)) {
    io.err(`unknown command ${command}\n\n${usage}`)
    return 2
  }
  const allowed = [...(flagsOf[command] ?? []), "--root"].sort()
  const unknown = asked.find((flag) => !allowed.includes(flag))
  if (unknown !== undefined) {
    io.err(`${command} takes ${allowed.join(", ")}, not ${unknown}; run ts-packwerk help`)
    return 2
  }
  const values: Record<string, readonly [string | undefined, string]> = {
    "--root": [given, "<folder>"],
    "--out": [out, "<file>"],
    "--map": [mapFile, "<file>"],
    "--base": [givenBase, "<ref>"],
    "--against": [against, "<door.json>"],
    "--max": [max, "<n>"],
    "--step": [stepText, "<n>"],
    "--run": [runWith, "<command>"],
    "--batch": [batch, "<n>"],
  }
  const empty = asked.find((flag) => {
    const value = values[flag]?.[0]
    return flag in values && (value === undefined || value.startsWith("--"))
  })
  if (empty !== undefined) {
    const example = command === "split" && empty === "--step" ? `split --map ${mapFile ?? "<file>"}` : command
    io.err(`${empty} needs a value, as in ts-packwerk ${example} ${empty} ${values[empty]?.[1] ?? ""}`)
    return 2
  }
  if ((command === "shrink" || command === "context") && rest[0] === undefined) {
    io.err(`${command} needs a pack, as in ts-packwerk ${command} <pack>`)
    return 2
  }
  if (asked.includes("--adopt") && (adopted === undefined || adopted.startsWith("--"))) {
    io.err("--adopt needs a door file, as in ts-packwerk generate --adopt packages/kit/src/index.ts")
    return 2
  }
  if (command === "init") {
    const file = path.join(root, configFile)
    if (existsSync(file)) {
      io.err(`${configFile} already exists`)
      return 1
    }
    writeFileSync(file, starterConfig)
    io.out(`wrote ${configFile}; add a pack.yml to each folder that should be a pack, then run ts-packwerk check`)
    return 0
  }
  if (command === "move") {
    const [from, to] = rest.map((entry) =>
      (path.isAbsolute(entry) ? path.relative(realpathSync(root), entry) : entry).split(path.sep).join("/"),
    )
    if (mapFile === undefined && (from === undefined || to === undefined)) {
      io.err("move needs <from> <to> or --map <file>")
      return 2
    }
    const folder = [from, to].some(
      (entry) =>
        entry !== undefined && existsSync(path.join(root, entry)) && statSync(path.join(root, entry)).isDirectory(),
    )
    const map =
      mapFile !== undefined
        ? readMoveMap(readFileSync(path.resolve(mapFile), "utf8"))
        : { files: folder ? {} : { [from ?? ""]: to ?? "" }, folders: folder ? { [from ?? ""]: to ?? "" } : {} }
    const extra = ["--expose", "--allow-violations"].filter((flag) => flags.has(flag))
    const command = ["ts-packwerk move", ...(mapFile !== undefined ? ["--map", mapFile] : [from ?? "", to ?? ""]), ...extra].join(" ")
    return move(root, map, flags.has("--dry-run"), io, { expose: flags.has("--expose"), allowViolations: flags.has("--allow-violations"), command })
  }
  if (command === "new") return runNew(root, rest, flags.has("--dry-run"), io)
  if (command === "split") {
    if (mapFile === undefined) {
      io.err("split needs --map <file>, the map plan and move take; run ts-packwerk plan --map <file> to cost it first")
      return 2
    }
    let map: PackMap
    try {
      map = readPackMap(readFileSync(path.resolve(mapFile), "utf8"))
    } catch (error) {
      const why = error instanceof SyntaxError ? "is not JSON" : "cannot be read"
      io.err(`split  ${mapFile} ${why}; write the map plan takes, then run ts-packwerk plan --map ${mapFile}`)
      return 2
    }
    const step = stepText === undefined ? undefined : Number(stepText)
    return split(root, map, { step, dryRun: flags.has("--dry-run"), json, mapFile }, io)
  }
  if (command === "where") {
    const argument = whereArgument(root, rest[0])
    if (typeof argument === "string") {
      io.err(argument)
      return 2
    }
    const setup = openSetup(root)
    if (setup.problems.length > 0) {
      for (const problem of setup.problems) io.err(`config  ${problem}`)
      return 2
    }
    const found = whereTo(setup, argument.path, argument.isPath)
    const home =
      argument.isPath && packOf(setup.packs, found.path) === undefined
        ? `${found.path} is in no pack; ${placeFor(setup.root, setup.packs, path.posix.dirname(found.path))}`
        : null
    const answer = { ...found, home }
    const text = [...(home === null ? [] : [home]), ...(home !== null && found.candidates.length === 0 ? [] : whereText(found))]
    io.out(json ? JSON.stringify(answer, null, 2) : text.join("\n"))
    return answer.admitted === null ? 1 : 0
  }
  if (command === "health") {
    if (givenBase === undefined && flags.has("--fail-on-worse")) {
      io.err("--fail-on-worse compares with a base; run ts-packwerk health --base <ref> --fail-on-worse")
      return 2
    }
    const measured = doorWorkspace(root)
    if (measured.problems.length > 0) {
      for (const problem of measured.problems) io.err(`config  ${problem}`)
      return 2
    }
    const now = health(measured)
    if (givenBase === undefined) {
      io.out(json ? JSON.stringify({ packs: now }, null, 2) : healthText(now).join("\n"))
      return 0
    }
    const before = await baseHealth(root, givenBase, tmpdir())
    if (typeof before === "string") {
      io.err(before)
      return 2
    }
    const changes = healthChanges(before.packs, now, sources(before.packs, now, before.renames))
    io.out(json ? JSON.stringify({ base: givenBase, packs: now, changes }, null, 2) : changesText(givenBase, changes).join("\n"))
    return flags.has("--fail-on-worse") && gotWorse(changes) ? 1 : 0
  }
  const started = performance.now()
  const workspace = await openWorkspace(root)
  if (workspace.problems.length > 0) {
    for (const problem of workspace.problems) io.err(`config  ${problem}`)
    return 2
  }
  if (command === "explain") return explain(workspace, rest[0] ?? "", io)
  if (command === "shrink") {
    const pack = packNamed(workspace, rest[0] ?? "", io)
    if (pack === undefined) return 2
    return runShrink(workspace, pack, flags.has("--dry-run"), json, io)
  }
  if (command === "context") {
    const pack = packNamed(workspace, rest[0] ?? "", io)
    if (pack === undefined) return 2
    const found = context(workspace, pack)
    io.out(json ? JSON.stringify(found, null, 2) : contextText(found, flags.has("--full")).join("\n"))
    return 0
  }
  if (command === "generate") {
    if (adopted === undefined) {
      const packs = rest.map((name) => packNamed(workspace, name, io))
      if (packs.some((pack) => pack === undefined)) return 2
      const named = packs.filter((pack) => pack !== undefined)
      return generate(workspace, named.length > 0 ? named : workspace.packs, flags.has("--dry-run"), json, io)
    }
    return adoptDoor(workspace, adopted, flags.has("--dry-run"), json, io)
  }
  if (command === "door" || command === "graph") {
    const pack = packNamed(workspace, rest[0] ?? "", io)
    if (pack === undefined) return 2
    if (command === "door" && against !== undefined) {
      const saved = existsSync(against) ? parseSavedDoor(readFileSync(against, "utf8")) : "does not exist"
      if (typeof saved === "string") {
        io.err(`${against} ${saved}${existsSync(against) ? "" : `; run ts-packwerk door ${pack.name} --json > ${against}`}`)
        return 2
      }
      const diff = doorDiff(door(workspace, pack), saved)
      io.out(
        json
          ? JSON.stringify({ pack: pack.name, interfaces: diff }, null, 2)
          : doorDiffText(pack.name, against, diff).join("\n"),
      )
      return flags.has("--fail-on-removed") && diff.some((face) => face.removed.length > 0) ? 1 : 0
    }
    if (command === "door") {
      const faces = door(workspace, pack)
      io.out(json ? JSON.stringify({ pack: pack.name, interfaces: faces }, null, 2) : doorText(pack, faces).join("\n"))
    } else {
      const graph = packGraph(workspace, pack)
      io.out(json ? JSON.stringify(graph, null, 2) : graphText(graph).join("\n"))
    }
    return 0
  }
  if (command === "plan" || command === "compare") {
    const files = command === "plan" ? (mapFile === undefined ? [] : [mapFile]) : rest
    if (command === "plan" ? files.length !== 1 : files.length < 2 || files.length > 3) {
      io.err(command === "plan" ? "plan needs --map <file>" : "compare needs two or three map files")
      return 2
    }
    const maps = files.map((file) => [file, readPackMap(readFileSync(path.resolve(file), "utf8"))] as const)
    const problems = maps.flatMap(([file, map]) => mapProblems(workspace, map).map((problem) => `${file}  ${problem}`))
    if (problems.length > 0) {
      for (const problem of problems) io.err(`map  ${problem}`)
      return 2
    }
    const [single] = maps
    if (command === "plan" && single !== undefined && single[1].packs.length === 0) {
      const result = planIntoPacks(workspace, single[1])
      io.out(json ? JSON.stringify(intoPacksJson(result), null, 2) : intoPacksText(workspace, result, single[0]).join("\n"))
      return 0
    }
    const names = distinctNames(files)
    const results = maps.map(([file, map], index) => [names[index] ?? file, plan(workspace, map)] as const)
    if (command === "compare") {
      io.out(
        json
          ? JSON.stringify(Object.fromEntries(results.map(([name, result]) => [name, totals(result)])), null, 2)
          : compareText(results).join("\n"),
      )
      return 0
    }
    const [only] = results
    if (only !== undefined)
      io.out(json ? JSON.stringify(only[1], null, 2) : planText(only[1], files[0] ?? "").join("\n"))
    return 0
  }
  if (command === "affected") {
    for (const pack of affected(workspace, rest.length > 0 ? rest : changedSince(root, base))) io.out(pack)
    return 0
  }
  if (command === "touches") {
    const limit = max === undefined ? undefined : Number(max)
    if (limit !== undefined && !(Number.isInteger(limit) && limit >= 0)) {
      io.err(`--max takes a whole number, not ${max ?? ""}; as in ts-packwerk touches --max 1`)
      return 2
    }
    const report = touches(workspace, rest.length > 0 ? rest : changedSince(root, base))
    io.out(json ? JSON.stringify(report, null, 2) : touchesText(report, limit).join("\n"))
    return limit !== undefined && report.packs.length > limit ? 1 : 0
  }
  if (command === "tests") {
    const changed = rest.length > 0 ? givenFiles(workspace.root, rest) : changedSince(root, base)
    return testsCommand(workspace, changed, { run: runWith, batch, json, flags, base }, io)
  }
  if (command === "docs") {
    if (out === undefined) {
      io.err("docs needs --out <file>")
      return 2
    }
    const page = docs(workspace)
    const file = path.resolve(root, out)
    if (flags.has("--check")) {
      if (existsSync(file) && readFileSync(file, "utf8") === page) return 0
      io.err(`${out} is stale; run ts-packwerk docs --out ${out}`)
      return 1
    }
    writeFileSync(file, page)
    io.out(`wrote ${out}`)
    return 0
  }
  let before: BaseBudgets | undefined
  if (givenBase !== undefined) {
    try {
      before = budgetsAt(root, givenBase, workspace.packs)
    } catch (error) {
      if (!(error instanceof GitError)) throw error
      io.err(error.message)
      return 2
    }
  }
  const measured = measures(workspace)
  const found = [...findings(workspace, measured), ...(before === undefined ? [] : sinceBase(workspace.packs, workspace.config, before))]
  const todos = new Map(readTodos(root, workspace.packs))
  if (workspace.config.homes) {
    const homes = readHomes(root)
    if (typeof homes === "string") {
      io.err(`config  ${homes}`)
      return 2
    }
    todos.set("", homes)
  }
  const verdict = judge(found, todos)
  const notes = [...budgetNotes(measured, workspace.config.budgetHeadroom), ...folderNotes(workspace)]
  if (command === "update-todo") {
    const recorded = all ? found : verdict.listed
    const written = writeTodos(root, workspace.packs, recorded.filter((item) => item.rule !== "home"))
    const stale = verdict.stale.filter((entry) => entry.rule !== "home").length
    io.out(`${String(written)} violations in pack_todo.yml files, ${String(stale)} fixed ones removed`)
    if (workspace.config.homes) {
      const homes = writeHomes(root, recorded)
      io.out(`${String(homes)} homeless files in ${homesFile}, ${String(verdict.stale.length - stale)} with a home or gone removed`)
    }
    const unrecorded = all ? found.filter((item) => !todoRules.has(item.rule)) : verdict.fresh
    for (const finding of unrecorded) io.err(line(finding))
    if (!all && verdict.fresh.length > 0) io.err("these new violations are not recorded; fix them, then run ts-packwerk check")
    return unrecorded.length === 0 ? 0 : 1
  }
  const seconds = ((performance.now() - started) / 1000).toFixed(2)
  if (flags.has("--sarif")) {
    io.out(sarif(verdict.fresh))
  } else if (json) {
    io.out(
      JSON.stringify({ fresh: verdict.fresh, stale: verdict.stale, listed: verdict.listed.length, notes }, null, 2),
    )
  } else {
    for (const finding of verdict.fresh) io.out(line(finding))
    if (notes.length > 0)
      io.out(`note  ${notes.length === 1 ? "1 budget has" : `${String(notes.length)} budgets have`} room to drop; to see each one's headroom, run ts-packwerk health`)
    for (const entry of verdict.stale) {
      if (entry.rule === "home") {
        io.out(staleHome(workspace, entry.file))
        continue
      }
      io.out(
        `${entry.file}  stale  ${entry.fromPack}/pack_todo.yml lists ${entry.rule} on ${entry.target}, which is fixed; run ts-packwerk update-todo`,
      )
    }
    io.out(
      `${String(workspace.files.length)} files, ${String(workspace.packs.length)} packs, ${String(verdict.fresh.length)} new violations, ${String(verdict.stale.length)} stale todos, ${String(verdict.listed.length)} known, ${seconds} s`,
    )
    for (const loop of referenceLoops(workspace))
      io.out(`loop through ${closedBy(loop, verdict)}: ${loopMembers(loop)}`)
  }
  return verdict.fresh.length === 0 && verdict.stale.length === 0 ? 0 : 1
}

if (import.meta.main) {
  process.exitCode = await runCli(process.argv.slice(2), {
    out: (text) => console.log(text),
    err: (text) => console.error(text),
  })
}
