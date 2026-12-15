# Changelog

## 0.3.1

- `budget_drift` says a limit below its count "sits below its count" instead of "sits at its count".

## 0.3.0

- `budget_headroom` in `packwerk.yml`, a fraction such as `0.1`, makes `size_budget`, `door_budget` and `folder_size` name a limit that far above the count. `max_lines` rounds up to the next 10; the others round up to the next whole number. The number the message names passes the next check. `shrink` writes that same limit into `max_public_names`. With the setting absent, advice still names the exact count.
- A limit at or below its count, or more than 25% above it and more than 2 above that, fails `budget_drift` and names the limit to set. A limit below the count is described as sitting at its count. A count of zero is left alone. The rule covers `max_lines`, `max_public_names` and each named `max_files` folder. One `max_files` number that caps every folder is not drifted. With the setting on, a limit inside the band is quiet.

## 0.2.2

Fixes from a move of one function and its test into another pack that already used it, and from the review of that fix. Each item changes what 0.2.1 did.

- `move` into a pack that exists goes through doors and never writes a path into another pack's private files. What the moved file reads from the pack it left, it imports through that pack's door, by the specifier the new pack already uses for it, else the package's `exports` path; imports that end at one door merge. A name no door exports refuses the move with the import, the names, the file that holds them and the door to add them to; `--expose` adds them to the `door:` entry or the hand-written door, and names the exports whose types a pack with `enforce_public_types` needs written.
- A pack's door is its `door:` file, else its only public file. A pack that lists several public files and declares no door has none: a moved file other packs read is added to its `public` list at its new path (`--expose`), and a name that would need a door there refuses the move even with `--expose`.
- The moved file's names leave the old pack's door, entry and line both, instead of the door importing the new pack. Readers follow: in the new pack they import the moved file, `x.name` off a namespace included; in another pack they need the new pack's door, which `--expose` fills. A file that imported the moved file by path from another pack refuses the move. What the moved file read through the new pack's door it imports from the files behind it, and `move` names the door names no other pack reads any more.
- Into a pack nested inside the one it leaves, the parent's door keeps the names, re-exported from the nested door, and readers in other packs keep the parent's door. A moved file that would import its new pack's parent refuses the move and names the file to move with it.
- `move` never writes a relative path into another package. A door in another package that its `exports` do not reach refuses the move.
- With `enforce_privacy: false` on the pack a file leaves, the moved file's relative imports are rewritten as in 0.2.1 inside one package; across packages they go through the door.
- Before it writes, `move` checks that every relative import it reads still reaches the same file after the move, and refuses one that would reach a different file of the same name.
- A move that stops partway, at any write, finishes when run again: `move` records its writes in `ts-packwerk-move.json` in the git folder first, a rerun completes them, and another move refuses until then. The record holds what each file held when the move was planned, and a rerun refuses and names each file changed since, instead of overwriting the edit. Of two moves started at once only one writes, and a record that cannot be read refuses.
- `--expose` refuses to push a door over `max_public_names` or to import up a layer; `--allow-violations` writes it anyway. Without `--expose` an import up a layer is printed. A workspace package the importer's `package.json` does not list is printed.
- `--expose` writes a door's new import in the style of that door, else of its pack: `.js`, `.ts` or none.
- `move`'s left behind list names the files that name a name that left a door, such as a test that lists a door's names, and every read of that door's whole namespace, including one passed whole to a function. It leaves out lines the move itself adds, such as a new `public` entry.
- `--dry-run` names each edited file by its path after the move.
- `plan --map` with no `packs` costs a move into packs that exist: the names that would cross which door in both directions, public apart from private, the files that would read a moved file by path, the names that leave a door and who reads them, whole-namespace readers included. `--json` gives each list.
- `door_budget` names the pack, the budget, the count, the names added since `max_public_names` last changed when git can tell, and both fixes: make a name private, or raise the budget.

## 0.2.1

Fixes from the first adoption of 0.2.0 in a large project.

- An import's bundler query (`?raw`, `?url`, `?inline`, `?worker`) is not part of its path: every rule checks the file it names, so an import of a public file with a query passes `privacy`.
- Inside git, `include` picks from the files git tracks or would track, the same list `homes` reads, so a file git ignores is never parsed or reported. Outside git, `include` still globs the folder.
- `loadWorkspace` reads git's file list again on each load, so a second load in one process sees files added since the first.
- The library's `findings` reports what `check` reports, `door_budget` and `size_budget` included; `check` and `findings` share one path.
- A passing `check` prints one note with how many budgets could drop, instead of one per budget; `health` shows each pack's headroom and `check --json` still lists each budget in `notes`.
- `size_budget` names what to do: see what grew with `health --base`, raise `max_lines` in the pack's `pack.yml` when the growth is intended, or split the pack. A missing pack, a bad `--max` and a bad `--batch` end with the fix too.

## 0.2.0

0.1 checked one question: is this import allowed. 0.2 keeps the whole repository in order: every file has a home, every folder a shape, shared files are generated, and the tool does the moving, splitting and scaffolding itself. Every failure ends with the command that acts on it.

Breaking:

- `packwerk.yml` and `pack.yml` refuse a key ts-packwerk does not know, naming the nearest setting. Data for other tools goes under `metadata`, in both files. A top-level key such as `todo_ceiling` must move under `metadata:`.
- A type written as `import("./x").Name` or `typeof import("./x")` is now a reference, so `check` may find boundary breaks 0.1.5 missed.
- `move` is async in the library export.
- `pack_todo.yml` is read strictly: an unknown key or a wrong shape is a configuration error, and no command rewrites or deletes a todo file it could not read.
- `require("…")` and `import x = require("…")` are references, so `check` holds them to the pack rules.

Every file has a home, every folder a shape:

- `homes: true` in `packwerk.yml`: every file the repository holds (git's tracked and untracked files, ignored ones left out) must sit in a pack, or fails `home` with where it could go. `update-todo --all` records today's homeless files once in `packwerk_todo.yml`, and that list only shrinks. Packs are found among the same files, so a `pack.yml` in a dot folder counts and one in an ignored folder or a nested repository does not.
- `layout:` in `pack.yml` declares the files a pack may hold, one entry per line, with `*`, `**`, `{a,b}` and `<name>` placeholders, `?` for optional. A file outside the layout or a required file that is missing fails `layout`, recordable in `pack_todo.yml`. `max_files` limits the files in a folder, per pack or for the whole repository, and fails `folder_size`.
- `where <path or file name>` answers where a file goes: the entry that admits it, or up to five places, the unit folder it would become first.
- `new <unit folder or file>` creates every file the layout requires for that unit, never overwriting. `new pack <folder>` writes a `pack.yml`.

Nothing shared is written by hand:

- `door:` in `pack.yml` declares a pack's door file by source and name, and `lists:` declares array files built from the folders that hold their items. `generate` writes them, only where their meaning changed, so a formatter may reflow them. A stale one fails `generated`. `generate --adopt <door file>` turns a hand-written door into a declaration and rewrites the file in generated form.

Finer access:

- `visible_to` lists the only packs that may use a pack (`visibility`); `enforce_folder_privacy` lets only the parent and packs in its folder use it (`folder_privacy`). Files in no pack are held to both. Both are recordable.

The tool does the work:

- `check --base` holds every budget, `max_files` included, of every pack that had one at the base, following moved, merged and deleted `pack.yml` files, so a budget cannot vanish unseen.
- `split --map <map>` splits a pack into nested packs, one step per pack, bottom first: it moves the files, writes each `pack.yml`, generates each door, reroutes every import from outside to the door, and updates the parent. It checks every step before writing, refuses with the fix for each import up the order, prints what it left behind, and a rerun after a stop at any point finishes the same tree. `--step <n>` runs one step so each can land alone.
- `shrink <pack>` removes the public names nobody uses, from a `door:` entry or a hand-written door, per interface, never the `testing` one, and lowers `max_public_names`. `door` reports apart the names reached only through a whole namespace or by code files `include` leaves out, and `shrink` never removes those.

Health you can read:

- `health` prints one line per pack: files, lines, public names, depth, largest folder, todos and budget headroom. `health --base <ref>` names what got worse and better, following renamed packs; `--fail-on-worse` exits 1.
- `context <pack>` gives an agent what it needs to work in one pack in at most 200 lines, with the commands that act on it.
- `tests [files...]` names the tests a change can break, through any chain of imports, `vi.mock` paths, renamed and deleted files, with "cannot tell" for files no import reaches; `--run <command> --batch <n>` prints the command lines.

Speed:

- Each file is parsed once per run, and repositories of 600 files or more are read in worker threads. On a 3,300-file repository `check` with every rule on takes about 1.2 s, and a split of 172 files into 8 packs about 20 s.

Also in this release:

- `split` finishes every part of a step on a rerun after a stop at any write, refuses a door file that holds code, a default export read off a namespace or `import()`, a map entry in no listed pack and a listed pack with no file, writes the door in the repository's import extension, prints what the moves left behind, and says the code fix and the file behind each re-exported name for an import up the order. `plan` points at `split` and lists each file a parent keeps that still needs a map entry. A pack with `door:` is told to add the name under its source there and run `generate`.
- `health` prints one line per pack: files, non-test lines, public names, depth (lines per public name), the largest folder, recorded todos and budget headroom. `health --base <ref>` measures the ref in a temporary checkout and names what got worse and better per pack, worse first, and new and gone packs; `--fail-on-worse` exits 1 when anything got worse. `--json` gives every measure.
- `context <pack>` gives an agent everything it needs to work in one pack in at most 200 lines: what it is, its door with uses, layout, budgets, todos by rule, its loop, where its tests sit and the commands that act on it. `--full` lifts the cap; `--json` gives every field.
- `visible_to` in `pack.yml` lists the only packs that may use a pack; any other user fails `visibility`. `enforce_folder_privacy: true` lets only the parent pack and packs in its folder use a pack; any other user fails `folder_privacy`. Both can be recorded in `pack_todo.yml`, and `explain` and `docs` show both.
- `tests [files...]` names the test files a change can break, through imports however many steps away, with the total count. Type-only imports do not count unless `--types`. A changed file no import reaches is listed as "cannot tell" with its pack and exits 1; `--strict` takes every test of that pack. `--run <command>` prints the command lines and `--batch <n>` splits them. `--json` gives all of it. `test_files` in `packwerk.yml` sets what counts as a test, and `test_inputs` maps files no import reaches, such as data files and runner setup files, to the files that read them.
- `door <pack>` lists every name a pack's interfaces export, whether it is a type, which packs use it in product code and in tests, and the names only tests or nobody use. `--json` gives every name.
- `door <pack> --against <door.json>` compares the door with one saved by `door <pack> --json` and prints the names added and removed per interface. `--fail-on-removed` exits 1 when a name was removed.
- `graph <pack>` reads the imports among a pack's own files: value imports apart from type-only ones, the most imported files, and every cycle, with whether value imports close it. `--json` gives the whole graph.
- `plan --map <file>` costs a split before any file moves. The map lists the future packs bottom first and where files go, in the `files` and `folders` shape `move` takes. It prints files and lines per pack, imports across packs and up the order with value apart from type-only, each upward import with its names, and the door each pack needs. `--json` gives all of it.
- `compare <map> <map> [<map>]` puts two or three maps' totals side by side.
- `touches [files...]` lists the packs whose own files a change edits, apart into packs where only private files changed and packs where a public file or `pack.yml` changed. Without files it reads the diff from `--base`. `--max <n>` fails when more than n packs are edited. `--json` gives the files.
- `move <from> <to>` and `move --map <file>` move files and folders, with their test siblings, and rewrite every import, export, mock path, `new URL`, `import.meta.glob`, alias and each exact old path in `packwerk.yml`, `pack.yml`, `pack_todo.yml` and the files the new `cited` globs name. It lists the old paths, bare file names and `dist/` paths it left behind. A second run changes nothing; on a branch written before the move it repairs the old imports. `--dry-run` prints every edit.
- `move` checks the whole map before it writes: it refuses two sources to one path, a file onto a folder and a destination inside a folder the map moves away, and orders a file moving out of a moved folder first. It moves untracked files with a plain rename, takes only `<stem>.test.*` and `<stem>.spec.*` along, rewrites the folder-relative paths in `pack.yml`, `package.json` and `tsconfig*.json`, lists what it left behind once per file with a count, and stops a failed move with one line and exit 2.
- `max_public_names` in `pack.yml` is a door budget: `check` fails with `door_budget` when the pack's interfaces, `testing` left out, export more names, and names `ts-packwerk door <pack>`.
- `max_lines` in `pack.yml` is a size budget: `check` fails with `size_budget` when the pack's own non-test files, nested packs left out, hold more lines, and names `ts-packwerk graph <pack>` and `ts-packwerk plan`.
- Budgets only shrink. `check --base <ref>` fails a budget raised or removed since that ref. Under budget, `check` prints a note with the number to lower it to. `pack_todo.yml` cannot record either budget.
- `units` in `pack.yml` names unit folders by glob. A file in one unit may not import a file in another unit of the same pack, and fails as `unit`, which `pack_todo.yml` can record so a large pack can adopt it and shrink the debt.
- `explain` shows a pack's public name count, its non-test lines, their budgets and its units.
- Each reference carries `names`: the names it imports or re-exports, the members it reads off `import * as x`, and `*` for `export *`.
- `door` and `plan` never call a used name unused: a dynamic `import()`, an `import.meta.glob` match, and an `import * as x` used any way but `x.name` read every value name, shown as `*value` in a reference's `names`; a type is reached only as `x.Type`. A namespace re-exported with `export { x }` reads every name. `plan` counts every name a re-export across packs passes on. One export walker serves `door`, `plan` and the door budget.
- An `export * from` a package or file ts-packwerk cannot read is printed as `not counted` by `door`, and fails `max_public_names`.
- `check --base` follows a pack folder moved since the ref, so a move cannot raise its budget unseen, and fails a pack with a budget it cannot match.
- `touches` and `affected` count a file moved between packs in both. A failed git call or other error prints one line and exits 2.
- `compare` names maps by as much of their path as tells them apart.
- Unit globs that pick nested folders are a configuration error.
- The `cycle` message prints a loop that exists. A nested pack reaching into its parent's remaining files is told the file has not moved yet and to run `plan`, and a dependency that would close a cycle is never suggested. The README explains splitting a pack into nested packs and what `check --json` returns.
- A map entry that names a missing file is reported as stale.
- A type written as `import("./x").Name` is a type-only reference that reads `Name`, and `typeof import("./x")` reads every name, so `check`, `door`, `graph`, `plan`, `touches` and the budgets all see it. 0.1.5 missed it. `move` finds it through the same collector.
- `plan` counts a nested pack's import of a file its parent still holds as up the order, names the file behind each name an import reads through a re-export, gives each listed pack the `dependencies` and `public` files its `pack.yml` needs in `--json`, runs on a map that has already moved, and ends with every step of the split.
- `check` names the file that holds each name a nested pack reads through its parent's door, tells a test that reads a pack above its own to move into it, and names at most three public paths in a privacy message.
- `move` spells out the runs a map needs when one run cannot carry it out, with the paths for each.
- `touches` counts a pack's default public file as public even when the change deletes it.

## 0.1.5

- A pack's `testing` interface is test support: a file outside a test or a `testing/` folder may not import it, and the importing pack must declare `pack#testing` in its dependencies, which a bare dependency does not cover. Both fail as the new `testing` rule, which `pack_todo.yml` can record.

## 0.1.4

- `tests: true` checks test files and `testing/` folders that `exclude` would drop. A test is held to its pack's dependencies, may import that pack's private files, and may import a devDependency of its package or of the repository root. `test_exempt` leaves named tests unchecked.

## 0.1.3

- The `docs` page says it is written from every `pack.yml`, which is what it reads since 0.1.2.

## 0.1.2

- `import.meta.glob` with string-literal patterns adds one reference per included file it matches, relative to the importing file; `!` patterns exclude.
- `check` names each loop the real references make between packs of one package, after its summary, and whether known violations, new ones or unchecked uses close it. `explain` shows the loop a pack is in. Loops are reported, not failed.
- `explain` lists public files no other pack references.
- `docs` describes only what packs declare, so a new import never makes the page stale.
- A repository reached through a symlink resolves to its real path, so its imports are checked.

## 0.1.0

- First release: dependencies, privacy, named interfaces, layers, tables, public types, cycles and package rules, with `pack_todo.yml`, `explain`, `affected`, `docs` and an editor plugin.
