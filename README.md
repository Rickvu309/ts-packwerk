# ts-packwerk

Packs for TypeScript, after Shopify's [Packwerk](https://github.com/Shopify/packwerk). A pack is a folder with a `pack.yml`. It owns every file under it, down to the next pack. ts-packwerk reads every import, resolves it the way TypeScript and Node do, and reports the ones that break a pack's rules.

`package.json` already governs references between workspace packages. `pack.yml` governs references inside one package, where an `@/*` path alias otherwise lets any file reach any other.

## Install

```sh
npm install --save-dev ts-packwerk     # Node 24 or newer
npx ts-packwerk init
```

## Run it

```sh
ts-packwerk init                       # write a starter packwerk.yml
ts-packwerk check                      # new violations and stale todos fail; --json or --sarif for machines
ts-packwerk update-todo                # remove fixed violations from pack_todo.yml
ts-packwerk update-todo --all          # record every violation, once, when adopting packs; with homes, every homeless file
ts-packwerk explain <pack>             # what a pack enforces, exposes, uses and is used by
ts-packwerk door <pack>                # every public name, who uses it, and the ones only tests or nobody use
ts-packwerk graph <pack>               # imports among a pack's own files, value apart from type-only, and its cycles
ts-packwerk plan --map split.json      # cost a split before moving a file: lines, imports up the order, doors
ts-packwerk plan --map moves.json      # cost a move into packs that exist: what crosses which door, both ways
ts-packwerk compare a.json b.json      # two or three maps' totals side by side
ts-packwerk affected [files...]        # packs a change reaches; without files, the diff from --base (origin/main)
ts-packwerk touches [files...]         # packs a change edits, public files named; --max 1 fails a change that edits two
ts-packwerk tests [files...]           # the test files a change can break, and the commands to run them
ts-packwerk docs --out packs.md        # a page of what every pack declares; add --check to fail when it is stale
ts-packwerk move <from> <to>           # move a file or folder and rewrite every reference to it; --expose and --allow-violations, see move
ts-packwerk move --map moves.json      # move many at once; --dry-run prints every edit and writes nothing
ts-packwerk split --map split.json     # split a pack into the map's nested packs, one step per pack; --step, --dry-run, --json
ts-packwerk where <path or file name>  # the layout entry that admits a path, or the places it could go; --json for machines
ts-packwerk generate [pack...]         # write every door and list pack.yml declares; --dry-run, --json
ts-packwerk generate --adopt <door>    # turn a hand-written door into a door: entry in its pack.yml
ts-packwerk new <unit folder or file>  # create the files a pack's layout needs for that unit; --dry-run
ts-packwerk new pack <folder>          # write a pack.yml with dependencies: []; --dry-run
ts-packwerk shrink <pack>              # remove the public names nobody uses; --dry-run, --json
ts-packwerk health                     # one line per pack: size, door, depth, largest folder, todos, budget headroom
ts-packwerk health --base origin/main  # what a change made worse or better; --fail-on-worse exits 1 on any worse
ts-packwerk context <pack>             # everything an agent needs to work in one pack, at most 200 lines; --full, --json
```

A flag a command does not take is a usage error (exit 2) that names the flags it does take.

## packwerk.yml

```yaml
include: ["apps/*/src/**/*.{ts,tsx}"]
exclude: ["**/*.test.ts"]
layers: [app, legacy, feature, platform] # top to bottom; a pack may use its own layer or lower
table_exempt: ["src/migrations.ts"] # files that may name any table, such as migrations
tests: true # also check test files and testing/ folders that exclude would drop
test_exempt: ["src/read-source.test.ts"] # tests that read the repo on purpose
max_files: 60 # most files directly in any folder of the repository, packed or not; a pack can set its own
budget_headroom: 0.1 # advice names a limit this far above the count; max_lines rounds up to the next 10. Leave it out and advice names the exact count
cited: ["specs/*/covers.json", "**/*.rule.md"] # files that name source paths as plain strings, which move rewrites
homes: true # every file the repository holds sits in a pack; default false
import_extension: js # how generated files end a specifier: js (.ts -> .js, the default), ts (keep it) or none
metadata: { todo_ceiling: 0 } # data for other tools; ts-packwerk refuses any other key it does not know
test_files: ["**/*.test.ts", "!e2e/**"] # what tests counts as a test; ! drops files; default every *.test.* and *.spec.*
test_inputs: # files no import reaches, and the files that read them, so tests can follow them
  "src/data/*.json": "src/data/load.ts"
  "{vitest.config.ts,test/setup.ts}": "**/*.test.ts" # runner config and setup files reach every test
```

## pack.yml

```yaml
layer: feature
dependencies: [apps/web/src/design] # packs this pack may use, by folder
public: [index.ts] # files other packs may import, relative to this pack's folder; default index.ts or src/index.ts
enforce_dependencies: true # each rule defaults to true
enforce_privacy: true
enforce_layers: true
owns_tables: [deck.doom] # SQL tables only this pack's files may name
enforce_public_types: true # every export reachable from a public file writes its type
max_public_names: 289 # budget: names the public interfaces export, testing left out
max_lines: 30000 # budget: non-test lines of the files this pack owns, nested packs left out
units: ["blocks/*/*", "parts/*"] # folders, relative to the pack, that may not import each other
layout: [src/*.ts, package.json] # the files this pack may hold and must hold; see Every folder has a shape
max_files: 40 # most files directly in each folder this pack holds; or a map such as { src: 40, .: 10 }
door: { src/index.ts: { src/matrix.ts: [Matrix, apply as applyMatrix] } } # the door file ts-packwerk writes; see generate
lists: {} # files ts-packwerk writes, one per folder; see generate
visible_to: [apps/web/src/editor] # only these packs may use this pack; see Who may use a pack
enforce_folder_privacy: true # only the parent pack and packs in its folder may use this pack; default false
```

A key ts-packwerk does not know is a configuration error that names the nearest setting, so a misspelled `max_public_name` cannot drop a budget unseen. Data for other tools goes under `metadata`, in `pack.yml` and in `packwerk.yml` alike.

Every path in `pack.yml`, in `public` and its interfaces as in `units`, is relative to the folder that holds the `pack.yml`. Pack names, in `dependencies` and in every message, are folders relative to the repository root.

Budgets only shrink. `check` fails when a pack is over its budget. A `door_budget` failure names the pack, the budget and the count, the public names added since the commit that last changed `max_public_names` when git can tell, and the two fixes: make a name private, or raise the budget. Set `budget_headroom` to a fraction such as `0.1` and every raise names a limit that far above the count, so the number in the message passes the next check. `max_lines` rounds up to the next 10; `max_public_names` and `max_files` round up to the next whole number. The same number is what `shrink` writes into `max_public_names`. A limit at or below its count, or more than 25% above it and more than 2 above that, fails `budget_drift` and names the limit to set. A limit below the count is still described as sitting at its count, and a count of zero is left alone. The rule covers `max_lines`, `max_public_names` and each named `max_files` folder. One `max_files` number that caps every folder is a ceiling, not a count to sit just above, so it is not drifted. With `budget_headroom` set, a limit inside that band is quiet. With it absent, advice names the exact count, `budget_drift` stays quiet, and when budgets are under a passing `check` prints one note with how many could drop. `health` shows each pack's headroom, and `check --json` lists each budget in `notes` with the number it can drop to. A note never fails `check`. `check --base <ref>` also fails when a budget is higher than the same pack's budget at that ref, or when a pack that had a budget there has none now. `max_files` is a budget here too: a pack's `max_files`, each folder entry of its map, and `packwerk.yml`'s `max_files` fail when raised or removed since the ref. ts-packwerk walks every pack that had a budget at the ref and finds where its files are now through git's rename detection. A new pack that holds most of the files of a pack gone since the ref is that pack moved, and keeps its budgets, so a move cannot raise or drop one unseen. A pack whose `pack.yml` is gone while its files remain, in another pack or in none, fails with each budget it had; a pack whose files are all gone passes. A new pack carved out of a pack that still exists starts with no budgets of its own to keep. A new pack with a budget fails when a pack with a budget disappeared with its files and the new pack's files have no history at the ref, since it may be that pack moved without git seeing the move; a pack that is plainly new passes. An `export * from` a package or a file ts-packwerk cannot read fails `max_public_names`, since its names cannot be counted. Neither budget can be recorded in `pack_todo.yml`; to pass, shrink the pack, or lower the budget to what `check` measures.

A unit is one piece of work in one folder, such as a block. A file inside one unit folder may not import a file inside another unit folder of the same pack. Files outside every unit folder are shared, and any unit may import them. Unit folders may not nest: when one glob picks a folder inside another unit folder, as `["blocks/*", "blocks/*/*"]` would, ts-packwerk stops with a configuration error that names both globs.

A pack can split its public files into named interfaces, and a dependency can name one:

```yaml
# packages/mcp/pack.yml
public:
  runtime: [src/index.ts]
  evals: [src/evals.ts]

# apps/api/src/mcp/pack.yml
dependencies: [packages/mcp#runtime] # may not import the evals interface
```

The `testing` interface is test support. Only a test file or a `testing/` folder file may import it, and the importing pack must name it in dependencies, as in `apps/api/src/account#testing`; a bare dependency on the pack does not cover it.

## Who may use a pack

`dependencies` says what a pack may use. Two keys say who may use it. "Use" is what `dependency` means: a file of one pack references a file of another.

`visible_to` lists the only packs that may use this one, by folder. A pack may also be used by packs nested inside it, packs nested inside a listed pack, and its parent pack (the nearest pack whose folder holds it), since a parent's door re-exports its nested packs. Any other user fails `visibility`. Each listed name must be a pack, or `check` stops with a configuration error. Leave `visible_to` out and every pack may use this one.

```yaml
# packages/doom/src/model/pack.yml
visible_to: [packages/doom/src/layout, apps/api/src/decks]
```

`enforce_folder_privacy: true` keeps a pack inside its parent's folder. Only the parent pack and packs anywhere inside the parent's folder may use it: its siblings, their nested packs, and its own nested packs. When no pack holds it, the repository root is the parent, so the key changes nothing. Any other user fails `folder_privacy`, with a message that names the parent's door to import instead.

Both rules hold a file that belongs to no pack too, as if its pack were the repository root, `.`: it may use a pack with `visible_to` only through that pack's parent's door, and its uses are recorded in the root `pack_todo.yml` by `update-todo`.

```text
apps/web/src/main.ts uses packages/doom/src/model, which is private to packages/doom; import it through packages/doom's door (packages/doom/src/index.ts) instead; run ts-packwerk explain packages/doom/src/model
```

Both rules check every use, whether or not the user lists the pack in `dependencies`, and both can be recorded in `pack_todo.yml`. `explain <pack>` prints `visible to` and `folder privacy`, and `docs` adds a Visible to column.

## Rules

| Rule             | Fails when                                                                                                                                                 |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dependency`     | a file uses a pack in the same package that its pack does not list                                                                                         |
| `privacy`        | a file imports another pack's file that is not public                                                                                                      |
| `interface`      | a pack that names interfaces of another pack imports a file outside them                                                                                   |
| `testing`        | a file outside a test or a `testing/` folder imports another pack's `testing` interface, or the importer's pack does not declare `pack#testing`            |
| `public_type`    | an export reachable from a public file of a pack with `enforce_public_types` has no written type                                                           |
| `layer`          | a pack uses a pack in a higher layer                                                                                                                       |
| `table`          | a string or template literal names a table that another pack owns                                                                                          |
| `cycle`          | pack dependencies form a cycle                                                                                                                             |
| `package`        | an import names a package missing from the nearest `package.json`, a runtime import names a devDependency, or a relative path reaches into another package |
| `unit`           | a file in one unit folder imports a file in another unit folder of the same pack                                                                           |
| `door_budget`    | a pack's public interfaces, `testing` left out, export more names than `max_public_names`                                                                  |
| `size_budget`    | a pack's own non-test files hold more lines than `max_lines`                                                                                               |
| `budget_drift`   | with `budget_headroom` set, a `max_lines`, `max_public_names` or named `max_files` limit is at or below its count, or more than 25% above it and more than 2 above that |
| `home`           | with `homes: true`, a file the repository holds is in no pack                                                                                              |
| `layout`         | a file a pack holds matches no entry of its `layout`, or a file its `layout` requires is missing                                                           |
| `folder_size`    | a folder holds more files directly in it than its `max_files`                                                                                              |
| `generated`      | a door or list file that `pack.yml` declares is missing, or exports something other than the declaration gives; or the declaration cannot be generated     |
| `visibility`     | a pack uses a pack whose `visible_to` leaves it out: not listed, not nested in a listed pack or the used pack, not its parent                              |
| `folder_privacy` | a pack uses a pack with `enforce_folder_privacy` from outside that pack's parent folder                                                                    |

`dependency`, `privacy`, `interface`, `testing`, `layer`, `table`, `public_type`, `unit`, `layout`, `visibility` and `folder_privacy` violations can be recorded in a pack's `pack_todo.yml`. A recorded violation passes; a fixed one still listed fails as stale until `update-todo` removes it. `update-todo` never records a new violation, so the file only shrinks. A `pack_todo.yml` maps each pack it uses to targets, and each target to `violations` and `files`, both lists; a file of another shape, or with any other key, is a configuration error that names it (exit 2), and no command rewrites or deletes it. So a large pack can turn on `units` with `update-todo --all` and pay its cross-unit imports down one by one. `door_budget`, `size_budget`, `folder_size` and `budget_drift` cannot be recorded: the budget is already the recorded debt. `home` is recorded in the root `packwerk_todo.yml` instead; see [Every file has a home](#every-file-has-a-home).

`check` exits 0 when nothing is new or stale, 1 when there are violations, and 2 for a configuration error, a bad argument or a failed git call, which it prints in one line. `check --json` prints one object:

```json
{
  "fresh": [{ "rule": "dependency", "file": "a/x.ts", "line": 1, "column": 21, "fromPack": "a", "toPack": "b", "target": "b/y.ts", "message": "..." }],
  "stale": [{ "rule": "privacy", "file": "a/x.ts", "fromPack": "a", "toPack": "b", "target": "b/y.ts" }],
  "listed": 12,
  "notes": ["a has 40 public names under its max_public_names of 50; lower it to 40"]
}
```

`fresh` holds the violations that fail, `stale` the `pack_todo.yml` entries that are fixed, `listed` the number of recorded violations that still hold, and `notes` the budgets that can drop. `--sarif` prints the fresh violations as SARIF 2.1.

`check` also names, after its summary, each loop the real references make between packs of one package, and whether known violations, new ones or unchecked uses close it. A loop is reported, not failed: its undeclared uses are already `dependency` violations, and a loop of declared dependencies fails as `cycle`. `explain` shows the loop a pack is in.

A public file that no other pack references is listed by `explain`, so a public list can shrink to what other packs use. It is reported, not failed.

With `tests: true`, a file that `include` matches and `exclude` would drop is checked when it is a test (`*.test.ts`, `*.spec.ts`, and the same for `.tsx`, `.mts`, `.cts`) or lives in a `testing` folder. It is held to its pack's dependencies. It may import that pack's private files. It may import a devDependency of the nearest package, or of the repository root. `test_exempt` names tests that stay unchecked, such as a test that reads source across the repo on purpose. `tests` defaults to false, so an exclude of `**/*.test.ts` keeps today's behavior.

Type-only imports count, since they couple packs too, and so does a type written as `import("./x").Name` or `typeof import("./x")`. Dynamic `import()` counts when its argument is a string literal. `import.meta.glob` counts once per included file its string-literal patterns match, relative to the importing file; a `!` pattern excludes. A bundler query such as `?raw`, `?url`, `?inline` or `?worker` is not part of the path: every rule checks the file the import names.

Inside git, `include` picks from the files git tracks or would track, the same list `homes` reads, so a file git ignores is never parsed. Outside git, `include` globs the folder.

## Every file has a home

With `homes: true` in `packwerk.yml`, every file the repository holds belongs to a pack: code, tests, scripts, data, docs and config alike, not only the files `include` parses. Inside git, the files are the ones `git ls-files -co --exclude-standard` lists, so tracked and untracked files count and ignored ones do not; outside git, or when the root sits in a folder its enclosing repository ignores, every file under the root except `node_modules`, `dist` and `.git`. A symlink is one file, even a broken one or one to a folder. A nested git repository inside the root, such as a checkout under `.claude/worktrees`, is outside the repository by design: its files have no home to find and are not counted. A file no pack holds fails `check` as `home`, one line per file, with where it could go and the command that answers in full:

```text
tools/sync/run.ts  home  tools/sync/run.ts is in no pack; move it into tools/lint, the nearest pack, or add a pack.yml to tools/sync, its package root; run ts-packwerk where tools/sync/run.ts
brand-new-area/x.ts  home  brand-new-area/x.ts is in no pack; add a pack.yml to brand-new-area; run ts-packwerk where brand-new-area/x.ts
```

The nearest pack is the one that shares the longest folder prefix with the file. The folder to give a `pack.yml` is the file's package root, the nearest folder above it with a `package.json`, or else its top folder. A file at the repository root has a home only in a root `pack.yml`, which holds every file no other pack holds; most repositories record their root files instead, so a root file's line ends `record it with ts-packwerk update-todo --all`.

Packs are found among the same files, so a `pack.yml` inside a dot folder such as `.github` is a pack, and one inside an ignored folder is not.

To adopt it, give the large areas a `pack.yml` (a pack with no rules beyond the defaults is enough to be a home), then record the rest once. A pack made only to give files a home is a pack like any other, so the reads its files already make across pack lines show up as `dependency` and `privacy` violations; record them with `update-todo --all` too, or open the pack with `public`:

```sh
ts-packwerk update-todo --all   # writes today's homeless files to packwerk_todo.yml
ts-packwerk check               # passes; a new homeless file fails
ts-packwerk update-todo         # drops listed files that now have a home or are gone; never adds one
```

`packwerk_todo.yml` sits at the repository root and holds one sorted list:

```yaml
homeless:
  - package.json
  - packwerk.yml
```

The file holds nothing else: another key, a `homeless` that is not a list of paths, or YAML that does not parse is a configuration error naming the file, and `check` and `update-todo` exit 2 without touching it until it is fixed by hand. A listed file that has since gained a home or is gone fails `check` as stale until `update-todo` removes it, so the list only shrinks. With `homes` off, `check` and `update-todo` leave `packwerk_todo.yml` alone. In `check --json` a homeless file is a `fresh` entry with rule `home`, line 0 and empty `fromPack`, `toPack` and `target`; a recorded one counts in `listed`, and a stale one is a `stale` entry of the same shape.
## Every folder has a shape

A pack's `layout` lists the files it may hold, one entry per line, relative to the pack's folder:

```yaml
# packages/taste/pack.yml
layout:
  - package.json                               # no glob, no placeholder: the pack must hold it
  - src/*.ts                                   # a glob admits files; it never requires one
  - src/blocks/<need>/<block>/block.ts         # a template: <need> and <block> are each one folder name
  - src/blocks/<need>/<block>/block.test.ts    # required beside every block.ts, since it binds the same names
  - src/blocks/<need>/<block>/{sample.ts,card.json}?  # "?" at the end: allowed, never required
  - src/blocks/<need>/list.ts                  # required once any file binds <need>
max_files: { src/blocks: 12 }
```

An entry mixes literal text with `*` (any text within one folder name), `**` (any number of folders, as a piece of its own), `{a,b}` (one of the choices) and `<name>` placeholders. A placeholder matches one path piece with no `/` and no `.`, and the same placeholder twice in one entry must match the same text; a placeholder cannot sit inside `{}`. `?` at the end marks the entry optional.

- A file the pack holds passes when some entry matches it. The pack's own `pack.yml` and `pack_todo.yml` always pass. A pack without `layout` lets any file in. A nested pack's files are its own, so the parent's layout never sees them.
- An entry without `?`, `*`, `**` and `{}` is required. With no placeholder, the file must exist. With placeholders, it must exist for every set of values that a file of the pack binds through an entry carrying all of those placeholders: above, `src/blocks/chart/bar/block.ts` binds `need=chart, block=bar`, so `src/blocks/chart/bar/block.test.ts` and `src/blocks/chart/list.ts` must exist.
- Layouts read every file the repository holds (`git ls-files` with untracked files, ignored ones left out), not only the files `include` parses, so data files and docs are held to the shape too.

A misplaced file fails `layout` with the best place it could go, and a missing file names the file that requires it and the `new` command that creates it:

```text
packages/taste/src/blocks/chart/bar/helper.ts  layout  packages/taste/src/blocks/chart/bar/helper.ts is not in packages/taste's layout; it could go packages/taste/src/helper.ts; run ts-packwerk where packages/taste/src/blocks/chart/bar/helper.ts
packages/taste/src/blocks/chart/line/block.test.ts  layout  packages/taste/src/blocks/chart/line/block.test.ts is missing; packages/taste's layout needs it beside packages/taste/src/blocks/chart/line/block.ts; run ts-packwerk new packages/taste/src/blocks/chart/line
```

To adopt a layout in a pack that does not fit it yet, declare the target shape, keep today's shared files in with plain entries, and run `update-todo --all`: today's misplaced and missing files go into `pack_todo.yml`, and from then on only a new one fails. Move a file into shape and `update-todo` drops its entry.

`max_files` limits the files directly in a folder; files in its subfolders count toward those subfolders. In `pack.yml` it is a number for every folder the pack holds, or a map from folder, relative to the pack (`.` is the pack's own folder), to a number; a key that names no folder of the pack, holds `..`, or names a nested pack's folder is a configuration error. A folder the map does not name takes `packwerk.yml`'s `max_files`, which is the limit for every folder in the repository, inside a pack or not. A folder over its limit fails `folder_size`; one under a limit set for it by name counts toward the note budgets get.

`where` answers where a file goes, from the same layouts:

```sh
$ ts-packwerk where packages/taste/src/blocks/chart/bar/sample.ts      # exit 0: admitted
packages/taste/src/blocks/chart/bar/sample.ts: packages/taste, layout entry src/blocks/<need>/<block>/{sample.ts,card.json}?
$ ts-packwerk where block.test.ts                                      # exit 1: up to five places, best first
block.test.ts fits no layout as given; it could go:
  packages/taste/src/blocks/<need>/<block>/block.test.ts  (packages/taste, layout entry src/blocks/<need>/<block>/block.test.ts)
```

Give it a path or a bare file name. An argument is a path when it holds `/` or names a file at the root, such as `package.json`; an absolute path is taken relative to the root, and `\` reads as `/`. A path that a layout admits prints the pack and the entry, and exits 0. Otherwise it lists up to five candidates and exits 1: entries of the pack that holds the path come first, then other packs'; within those, an entry whose last piece is literal text (`block.ts`) comes before a pattern (`*.ts`), a pattern with more literal text before one with less (`*.ts` before `*`), and then the entry that shares more folders with the given path. A candidate is an entry whose last piece matches the file name, and whose folders hold no `*`, `{}` or `[]` once filled (a `**` piece is dropped). A file that sits where a pack's unit folders sit, such as `src/blocks/agenda.ts` beside `src/blocks/<need>/<block>/block.ts`, is also offered as that unit, `src/blocks/<need>/agenda/block.ts`, after the entries whose last piece names it and before the catch-all patterns; its test, `agenda.test.ts`, goes to `block.test.ts` the same way. The file name fills the placeholders of the last piece; the others stay as `<need>` for you to choose. A path in a pack without `layout` is admitted. A path no pack holds first gets the line `check`'s `home` rule gives it: the nearest pack, or the folder to give a `pack.yml`. `--json` prints `{ "path", "admitted": { "pack", "entry" } | null, "candidates": [{ "path", "pack", "entry" }], "home": string | null }`; `entry` is null for a pack without layout. A missing or empty argument, a folder, or a path outside the root exits 2 with one line.

## door

`door <pack>` lists every name each of the pack's interfaces exports, following `export *` to the names behind it, and for each name whether it is a type and which packs use it, in product code and in tests apart. It prints, per interface, how many names product code uses, which names only tests use and which nobody uses. A `testing` interface lists only the unused ones, since tests are its users. `--json` gives every name with its source file and the number of files per using pack.

A name counts as used when another pack imports it by name, re-exports it, or reads it off an `import * as x` as `x.name`. An `export * from` the pack uses every name. A type written as `import("./x").Name` uses `Name`, and `typeof import("./x")` uses every name. A dynamic `import()` of a public file uses every value name, and so does an `import * as x` used any other way than `x.name`: destructured, read as `x["name"]`, passed whole as `use(x)`, spread, or written as `typeof x`. A type can only be reached as `x.Type`, so these leave types to the names read that way. `export { x }` passes the whole namespace on and uses every name. `require("./x")` with a string path is an import too: `const { a, b } = require("./x")` uses `a` and `b`, and any other `require` uses every value name; `import x = require("./x")` reads like `import * as x`. A name another pack reads through a sibling interface of the same pack, whose public file re-exports it from this interface's file, counts as a use of this interface too, under the name this interface exports. A name that no file reads by name, but that some file reaches through a whole namespace in one of these ways, is reported apart as `reached only through a whole namespace or by files include leaves out: N names, via <files>`, with `use: "namespace"` and the files in `namespace` under `--json`; read those files to see which names they really need. A product file reaching a name that way outranks a test reading it by name. ts-packwerk may call an unused name used; it never calls a used name unused, so a name it lists as used by nobody can be deleted. An `export * from` a package or a file it cannot read is printed as `not counted`, since its names are not in the door. A test is a `*.test.*` or `*.spec.*` file or a file in a `testing` folder. Only files that `include` matches are parsed. A name no parsed file reads, but that a code file outside `include` names as a whole word, such as a script under `scripts/`, joins the same bucket with that file listed, since its imports cannot be read. Such a file that loads an interface's door file uses every name of that interface, since it may load it whole: ts-packwerk takes the string in each `import … from`, `export … from`, `import(…)`, `import "…"` and `require(…)` and resolves it with the resolver `check` uses, so a relative path, a tsconfig `paths` alias such as `@lib`, or a `package.json` `imports` entry such as `#lib` counts. A relative path to the door with or without its extension, or its folder for an `index` file, and the package name and subpath whose `exports` lead to it, count as well. A path in any other string does not. This counts the pack's own files outside `include` too.

```text
runtime: 289 names (108 types) in packages/doom/src/index.ts
used by product code: 275
used only by tests: 2: Direction, LandBy
reached only through a whole namespace or by files include leaves out: 12 names, via apps/api/src/platform/bake-measure.ts, packages/live/src/doom-deck-drain.test.ts, …
used by nobody: 0
```

A door changes under other packs when a name leaves it. Save the door with `door <pack> --json > door.json`, and later `door <pack> --against door.json` prints, per interface, the names added and the names removed since. `--fail-on-removed` exits 1 when any name was removed, since that is what breaks code outside the pack; added names never fail. `--json` gives the same lists.

```text
# packages/doom door against door.json
runtime: 1 added: newName; 1 removed: oldName
testing: no change
```

## generate

A door file is written by ts-packwerk, never by hand. The pack declares it in `pack.yml`, and `generate` writes it:

```yaml
# packages/kit/pack.yml
public: [src/index.ts]
door:
  src/index.ts:                                   # the door file; it must be one of the pack's public files
    src/intent-read.ts: [Direction, Intent, intentsSchema]
    src/matrix.ts: [Matrix, apply as applyMatrix]  # "name as alias" exports apply under the name applyMatrix
    src/kit/*.ts: all                             # every export of every file the glob matches: export * from
```

```ts
// packages/kit/src/index.ts, as generate writes it
export { type Direction, type Intent, intentsSchema } from "./intent-read.js"
export * from "./kit/button.js"
export { type Matrix, apply as applyMatrix } from "./matrix.js"
```

One statement per source file, sorted by specifier. Names are sorted, and `type ` marks a name its source exports only as a type, or exports with `export type { ... }` as written. A name that is both a type and a value, such as an interface beside a const of one name, or a class, is a value. A statement longer than 120 characters puts one name per line. Paths are relative to the pack folder. A glob under `all` takes only `.ts .tsx .mts .cts .js .jsx .mjs .cjs` files, never a `.d.ts`, and skips test files and the door itself; a `.d.ts` named as a source is refused, since a door re-exports code at run time.

To make a name public, add it to the `door:` entry, or put the file under an `all` glob, and run `ts-packwerk generate`. Never edit the door file: `check` fails it under rule `generated`.

A list collects one export from each file of a folder shape, which ends a hand-kept registry:

```yaml
lists:
  src/blocks/<need>/list.ts:                      # one list file per <need> folder
    name: <need>                                  # the exported const, camelCased: data-chart -> dataChart
    items: src/blocks/<need>/<block>/block.ts     # one item per matching file; the item is camelCase(<block>)
    export: <block>                               # what each item file exports: a placeholder (camelCased), a name such as block, or default
```

```ts
// src/blocks/show/list.ts
import { annotatedPicture } from "./annotated-picture/block.js"
import { kpi } from "./kpi/block.js"

export const show = [annotatedPicture, kpi]
```

`<name>` matches one path piece with no `/` or `.`. `items` must hold every placeholder of the list file, and end in one more that names each item. Items are sorted by name. A literal export imports under the item name (`import { block as kpi }`), and `default` imports the default export. An item named with a reserved word (`class`), named like its own list, or two items with one name refuse with exit 2 and name the folder to rename.

A generated file is never an item: a list file that its own `items` shape matches, such as `src/<group>/index.ts` beside `src/<group>/<item>.ts`, is left out of its list. A door may read generated files: a source or `all` glob that covers a list or another door counts it as it will be after this run, so one `generate` reaches the result and a second run writes nothing. Doors that read each other in a loop refuse with exit 2.

`generate [pack...]` writes the doors and lists of the named packs, or of every pack. It writes only a file whose meaning changed, so it is safe to rerun and leaves a reformatted file alone. `--dry-run` prints what it would write and writes nothing. `--json` prints `{ dryRun, written: [{ file, difference }], current: [files] }`. Before writing anything it checks every declaration, and exits 2 with one line each and nothing written when a listed name is not exported by its source, a glob matches no file, two sources export one name into one door, a door file is not a public file of its pack, a declared file is a folder, or a folder on its path is a file. It also refuses to overwrite a declared file that holds code of its own, such as a local `export const`: move that code into a source file, or delete the file, and run it again. A file left broken by a merge conflict, and an empty list file, are rewritten.

`check` compares meaning, not bytes: for a door, each exported name with the file it comes from, its local name and its type mark, and each `export *` with its type mark (`export type *` is stale where the declaration says `all`); for a list, its name and its items in order, each a value import (`import type` is stale). A formatter may rewrap a generated file and it stays current. A stale file fails with the first difference: `packages/kit/src/index.ts is stale: it exports wrapRotation from packages/kit/src/angle.ts, which packages/kit/pack.yml door does not list; run ts-packwerk generate`. `generated` cannot be recorded in `pack_todo.yml`: run `generate`.

To adopt generated doors in a pack that has a hand-written one, run `ts-packwerk generate --adopt packages/kit/src/index.ts`. It reads the door's `export ... from` statements, aliases and `export *` included, and writes the `door:` entry into `pack.yml`, keeping the rest of the file and its comments, then rewrites the door file in the form `generate` writes, with exactly the same names, so there is nothing to delete by hand. `--dry-run` writes neither. A bare `--adopt` with no file is a usage error. A door line that is not a re-export, such as `export const`, `export default` or `export * as`, refuses with exit 2 and names the line: move it into a source file and re-export it, then adopt again.

Generated specifiers end in `.js` (`.mts` gives `.mjs`, `.cts` gives `.cjs`). Set `import_extension: ts` in `packwerk.yml` to keep the source extension, or `none` to drop it. `none` still keeps `.mjs` and `.cjs` for `.mts` and `.cts` sources, since Node cannot find those files without them.

## new

`new <path>` creates a unit from its pack's layout. Give it a unit folder, such as `packages/taste/src/blocks/show/quote`, or a file a layout entry admits, such as `packages/taste/src/blocks/show/quote/sample.ts`. It binds the placeholders from the path: a file against a whole entry, a folder against each entry's folder part (`src/blocks/<need>/<block>` gives `need=show, block=quote`; the pack's own folder binds nothing). A path that binds placeholders wins over one that binds none, so with a catch-all entry such as `**/*` a path ending in `/`, an existing folder, or a path that binds an entry's folder part is a unit folder, not an empty file; a file binds the entry whose placeholders it fills, and `new` creates that binding's required siblings too. It then creates every required entry whose placeholders that binding fills and that does not exist yet, plus the file you named. With the layout under "Every folder has a shape", `new packages/taste/src/blocks/show/quote` creates `block.ts` and `block.test.ts` there; `sample.ts` is optional, so only `new …/quote/sample.ts` creates it.

```sh
$ ts-packwerk new packages/taste/src/blocks/show/quote
created packages/taste/src/blocks/show/quote/block.test.ts
created packages/taste/src/blocks/show/quote/block.ts
write quote in packages/taste/src/blocks/show/quote/block.ts, then run ts-packwerk generate
```

A code file (`.ts .tsx .mts .cts .js .jsx .mjs .cjs`) starts as `export {}`, a `.json` file as `{}`, anything else empty. It never overwrites a file and never writes a door or list file that `generate` writes; run `generate` for those. When one of the pack's `lists` will hold the new unit, the last line names the export to write and the file to write it in. A rerun creates nothing and exits 0. A path no layout describes exits 1 with `where`'s answer. A folder on the way that is a file exits 1 with nothing written. `--dry-run` prints `would create` lines and writes nothing.

`new` exits 1 without writing when the path's pack has no layout (run `where` to see where the path fits), or when a path it would create is a link to nothing, which it names. `new pack <folder>` writes `<folder>/pack.yml` holding `dependencies: []`, creating the folder if needed. It exits 2 with no folder, and 1 when the folder already has a `pack.yml` or a link to nothing there, or when it sits in no package (no `package.json` in it or a folder above it) and in no pack. Then add the packs it uses to `dependencies`, a layer and `public` as the pack needs, and run `check`.

## shrink

`shrink <pack>` removes the names `door` reports as used by nobody. It works one interface at a time: a name leaves an interface's door file only when nobody uses that interface's name, so a name another interface still serves stays there. It never edits the `testing` interface or its `door:` entry. A name only tests use is used, and stays. `--dry-run` prints what it would remove and writes nothing. `--json` prints `{ pack, dryRun, removed, namespace: { names, files }, own, kept, unseen, budget, written }`. It exits 0 whether or not it removed anything, and 2 for a pack that does not exist. Before it writes, it parses every file it would write; if one would not parse, such as a door that already holds a syntax error, it writes nothing and exits 2 naming the file.

- When the pack declares `door:`, it removes each name from its source's list in `pack.yml`, drops a source left with no names, keeps every comment, and regenerates the door. A name behind `<source>: all` cannot be removed that way and is listed: write the names that source should export in place of `all`, then run `shrink` again.
- Otherwise it edits the hand-written door's `export { … } from` statements, keeping each statement's own `;`, and drops a statement left empty; a door file left with nothing becomes `export {}`. A name the door exports through `export *` or declares itself (`export const`) is listed for you to remove by hand.
- When the pack sets `max_public_names`, it lowers it to the new count.
- It never removes a name reached only through a whole namespace; it lists those with the files to look at. It never removes a name the pack's own files import through their door, since that would break them; import it from its source file instead. When every name of an interface looks unused, it removes none of them: something likely loads the pack in a way ts-packwerk cannot see, such as a script that imports a built file by a path in a string. Check, then remove them by hand.

```sh
$ ts-packwerk shrink packages/taste
removed 1 name from packages/taste: Format; run ts-packwerk check
kept 7 names the pack's own files read through its door: needs, Guide, …; import them from their source files, then run ts-packwerk shrink packages/taste
```

Run the repository's typecheck after a shrink: ts-packwerk reads only the files `include` matches, so a consumer outside it, or one that reaches a name in a way no tool can see, is not counted.
## health

`health` prints one line per pack, sorted by name. Each column is one measure:

| Column           | What it counts                                                                                                    |
| ---------------- | ----------------------------------------------------------------------------------------------------------------- |
| `files`          | every file the repository holds in the pack, of any kind, nested packs left out                                   |
| `lines`          | lines of the pack's own non-test files that `include` matches                                                     |
| `names`          | names its public interfaces export, `testing` left out, as `door` and `max_public_names` count them               |
| `depth`          | lines per public name, one decimal: a deep pack hides much behind a small door; `-` when it exports nothing        |
| `largest folder` | the folder of the pack, relative to it, that holds the most files directly, and that count                        |
| `todos`          | violations recorded in its `pack_todo.yml`                                                                        |
| `budgets`        | for each of `max_public_names`, `max_lines` and `max_files` the pack sets, how many are left, or how many over    |

```text
pack           files  lines  names  depth  largest folder  todos  budgets
packages/doom  355    20105  289    69.6   src 323         0      none
packages/kit   6      120    3      40.0   . 6             1      max_public_names 1 left, max_files . 0 left
```

`health --base <ref>` measures the same at that ref, in a temporary checkout (`git worktree add --detach` under the system temp folder, removed afterwards, even when it fails or is stopped with Ctrl-C or SIGTERM, which then exit 130 or 143; Windows sends only Ctrl-C, and a process ended from outside, as by Task Manager, cannot remove it), and prints, for each pack that changed, the measures that got worse, then the ones that got better. Packs with something worse come first. A pack that exists only now is `new`, one that existed only at the ref is `gone`. A pack is matched across a rename the way `check --base` matches budgets, by the files git sees renamed between the ref and now: a pack gone at the ref's side and new now, with most renamed files between them, is one pack, `lib2 (was lib)`, compared measure by measure. A new pack that took renamed files from a pack that stays, as in a split, is `big (from kit)`, and its files, lines, public names, largest folder and todos are worse when they are more than the pack it came from had. More files, lines, public names, files in the largest folder or todos is worse, and so is less depth. A budget raised or dropped is worse, and a budget lowered or added is better.

```text
since 4f2a1c0:
packages/usage  worse: public names 5 -> 6, depth 23.4 -> 19.5
apps/api/src/aira  worse: files 12 -> 13, largest folder 12 -> 13
run ts-packwerk health to see every measure; with --fail-on-worse, a measure that got worse fails
```

`--fail-on-worse` exits 1 when any measure of any pack got worse, so CI can hold every measure as a budget that only shrinks: `ts-packwerk health --base origin/main --fail-on-worse`. It needs `--base`. A ref that is not a commit, or a ref whose configuration cannot be read, exits 2 with one line. `--json` gives `{ packs }`, and with `--base` also `{ base, changes: [{ pack, status: "changed", from?, renamed?, worse, better }, { pack, status: "new" | "gone" }] }`, each change `{ measure, before, after }`.

## context

`context <pack>` is one answer for an agent about to work in a pack: what it is (layer, the rules it enforces, size and depth, its dependencies, who may use it and which packs use it), its door (each interface, the names product code uses with how many packs use each, the names only tests use, and the names nobody uses), its layout entries and `max_files`, budget headroom, open todos by rule, the loop of packs it is in, the folders its tests sit in, and the commands that act on it. A pack with nested packs gets one line per nested pack, with its files, public names and `run ts-packwerk context <nested>`, after a line with the files the pack keeps of its own. The commands include `tests` for a changed file, and `generate <pack>` when the pack declares `door:` or `lists:`, or `generate --adopt <door file>` when its door is still written by hand. The answer is at most 200 lines: a list that does not fit is cut, with a line that says how many it left out and the command that shows them. `--full` prints everything. `--json` gives every field, uncut.

```text
# packages/kit
layer: platform
enforces: dependencies, privacy, layers
size: 6 files, 120 non-test lines, 3 public names, depth 40.0
nested packs: 1; the pack keeps 6 files of its own
  packages/kit/icons: 4 files, 2 public names; run ts-packwerk context packages/kit/icons
dependencies: none
who may use it: apps/web/src/editor (visible_to); folder privacy off
used by: apps/web/src/editor (2)
door: 3 names in packages/kit/index.ts
  used by product code, with how many packs use each: button 1, Theme 1
  used only by tests: none
  used by nobody: spare
layout:
  index.ts
  parts/<part>/{part.ts, part.test.ts}
max_files: 8 in each folder
budgets: max_public_names 1 left, max_files 5 left
open todos: 2: dependency 1, layer 1
loop: none
tests: 1 file in parts/dot (1)
commands:
  ts-packwerk where <path>          where a file of this pack goes
  ...
```

## graph

`graph <pack>` reads the imports among the pack's own files, leaving out `*.test.*` and `*.spec.*` files and any nested pack. It prints the file and import counts, value imports apart from type-only ones, the most imported files, and every cycle. For each cycle it says whether value imports close it, and through which files, or only type imports do; a type-only cycle disappears at runtime. Two files count as one import however many statements join them, and it is type-only when every statement is. `--json` gives every file with its imports.

```text
187 files, 1041 imports: 637 value, 404 type only
cycles: 5, 1 through value imports
  value imports, 2 files: src/intent-copy.ts, src/intent-rebuild.ts
  type imports only, 2 files: src/media-bytes.ts, src/svg-clean.ts
```

## plan

`plan --map <file>` costs a split before any file moves. The map names the future packs and where files go:

```json
{
  "packs": ["packages/doom/src/model", "packages/doom/src/layout"],
  "files": { "packages/doom/src/color.ts": "packages/doom/src/model/color.ts" },
  "folders": { "packages/doom/src/presets": "packages/doom/src/layout/presets" }
}
```

`packs` lists the new pack folders bottom first, so it is also the order dependencies may point. `files` and `folders` take the shape `move --map` takes, so one map is planned and then moved. A file's future pack is the nearest listed folder above where it lands, otherwise the pack that holds that place today.

It prints each listed pack's files and lines, and each pack the files leave, marked `(left)`, with what is left in it. A parent may keep two kinds of file: its public files, such as `src/index.ts`, and files that only its own tests and `testing/` helpers read, such as a `sample-deck.ts` its tests share. Every other file the parent keeps is listed under `left in <parent>, to map into a nested pack`, with one file that reads it (or `read by no file`): give each a map entry, or a nested pack will have to import its parent. Then the imports that cross those packs, value apart from type-only. Then every import that points up the order, by file, with the names it reads; a nested pack's import of a file its parent still holds points up too, and an import through a re-export names the file behind each name. Then each listed pack's door: the names another pack reads from it. Tests and `testing/` folders count for none of these. Two files count as one import however many statements join them, and it is type-only when every statement is. A read through a re-export counts at each pack it passes, under the name that pack exports, so an alias in a barrel does not add a name. A re-export that crosses packs needs every name it passes on, so an `export * from` another pack puts that pack's whole door in the plan, as do a dynamic `import()` and a namespace import used whole. It ends with the `split` commands for the same map: `split --map <file> --dry-run`, then `split --map <file>`. An entry whose files have already moved counts as done, so `plan` runs after `move` too. A map that names a file that exists at neither end, or a folder with no checked file at either end, is stale: `plan` names the entry to fix and exits 2. `--json` gives every pack, the import counts between each pair of packs, each upward import, each door's names, for each listed pack the `dependencies` and `public` files its `pack.yml` needs, and `toMap`, the files the parent keeps that need a map entry, as `{ file, pack, reader }`.

```text
8 packs under packages/doom/src, bottom first; 157 files move
pack                  files  lines  value out  type out  door
model                    55  4,690          0         2   255
layout                   39  6,582         25        80    59
...
imports up the order: 9, 0 of them value
  packages/doom/src/land.ts -> packages/doom/src/start-rules.ts (history -> intents, type): StartRules
doors needed: model 255, layout 59, findings 14, history 46, intents 26, starts 6, media 12, redact 12
```

A map with no `packs` moves files into packs that exist, as `move --map` would. `plan` then costs what would cross which door, in both directions: the names the moved files, tests included, read from the pack they leave, public apart from private with the file that holds each; the files of that pack that would read a moved file, which no door passes on; the names that leave its door and which packs read them; the door names no other pack reads after the move; and the types a pack that enforces them would need written. It ends with `move --map <file> --dry-run`. `--json` gives each list.

```text
2 files move into packs that exist: packages/core -> packages/app

packages/app -> packages/core, through packages/core's doors: 3 names, 1 of them private
  public: Shape, area
  private, to make public or move too: sample from packages/core/src/testing/sample.ts, read by packages/core/src/score.test.ts
packages/core -> packages/app: 1 file would read a moved file, which no door passes on
  packages/core/src/rank.ts reads packages/core/src/score.ts
names that leave packages/core's door: pictureScore
  read from packages/app: packages/app/src/named.ts, packages/app/src/show.ts, which will import packages/app/src/score.ts
```

## compare

`compare <map> <map> [<map>]` plans each map and puts their totals side by side, one column per map: packs, files that move, the largest and smallest pack, imports across packs and up the order with the value ones apart, and door names in all and in the widest door. It ends with each map's lines per pack. Each map is named by its file name, with as many parent folders as it takes to tell two maps apart. `--json` gives the totals under the same names.

## touches

`affected` lists the packs a change reaches, through everything that imports them. `touches` lists the packs whose own files a change edits, which is the measure of how far a change spreads before anyone imports it. Each pack shows whether only private files changed or which public files did; a public file or the pack's `pack.yml` changes the pack's door, and so does deleting a default `index.ts`. A file in a package with no `pack.yml` counts toward that package, as in `affected`, and a file in neither is counted apart. It takes files as arguments, or the diff from `--base` (default `origin/main`) plus untracked files. A file moved between packs counts in both, the pack it left and the pack it joined. A base git cannot read prints one line and exits 2.

`--max <n>` exits 1 when the change edits more than n packs, so a repository can hold "one change, one pack" as a check, or leave it off to print a report. `--json` gives each pack's public and private files.

```text
apps/web/src/editor  private only, 3 files
packages/doom  public: packages/doom/src/index.ts
2 packs edited, more than --max 1
```

## tests

`tests` names exactly the test files a change can break, so an agent runs those and no others. It follows imports from the changed files up to every test that reaches them, however many steps away, across packs and workspace packages. A changed test file is in the list itself. It takes files as arguments, or the diff from `--base` (default `origin/main`) plus untracked files.

```sh
ts-packwerk tests packages/core/src/math.ts --run "pnpm vitest run" --batch 6
```

```text
3 of 1326 tests reach 1 changed file
pnpm vitest run packages/app/src/total.test.ts packages/core/src/math.test.ts tests/total-replay.test.ts
```

Without `--run` it prints one test file per line. `--batch <n>` splits the command into lines of at most n files. `--json` gives `tests`, `total`, `cannotTell` (each `{ file, owner }`, with `through` or `maybeImportedBy` when known), `deleted`, `stillImported`, `moved` (`{ from, to }`) and, with `--run`, `commands`.

- **Type-only imports do not count.** An `import type` or `export type` is erased before a test runs, so a change reached only that way cannot fail a test at run time. `--types` follows them too, for a change that should rerun type tests.
- **A file no import reaches is "cannot tell", never dropped.** A JSON file read with `fs`, a Markdown guide or a config file changes what a test sees without an import. `tests` lists it apart with the pack that owns it and exits 1. Declare what reads it under `test_inputs` in `packwerk.yml`, and the tests that reach the reader follow. `--strict` takes every test of the owning pack instead and exits 0.
- **Declare your runner's setup files.** A setup or global setup file that the test runner loads for every test is an edge no import shows. Map it to the tests it runs before under `test_inputs`, as above. A changed file that reaches no test, but reaches through its importers a file nothing imports and `test_inputs` does not name, such as an undeclared setup file, is "cannot tell" with that chain: `through src/boot.ts -> src/setup.ts, which no test reaches and no file imports`.
- **What counts as a test** is `test_files` in `packwerk.yml`, globs over the files the repository holds, with `!` globs left out. Match it to your runner's `include`, or a test the runner runs is never listed. `**` reaches dot folders such as `.agents`, as vitest's own glob does.
- **A moved file is followed to where it went.** A changed path that no longer exists but that git sees renamed, against the fork point of `--base` with the index and working tree, stands for its new path: its tests are listed and the answer says `<old> moved to <new>`.
- **A deleted file takes the tests that still import it.** An import that no longer resolves and that would have resolved to the deleted path, with the resolver's own extension rules (`./math`, `./math.js` and `./math/index` all name `math.ts`), puts its file's tests in the list. An alias or package import that may name it is "cannot tell". A deleted file nothing imports is named on its own line, since no test reaches it.
- `require("…")`, `vi.mock`, `vi.doMock`, `vi.importActual` and `vi.importMock` with a string path count as imports. An inline `import { type L }` is type-only only when every name in it is marked `type`.
- A mocked module still counts: the list may hold a test whose import a mock replaces. It errs toward running a test, never toward leaving one out.

It exits 0 when the list is complete, 1 when a file is "cannot tell" without `--strict`, and 2 for a bad flag or setting. On AirDesign, 1,326 tests, it answers in about 3 s for one changed file; it reads the whole graph each time. Against vitest's own module graph for 31 AirDesign files it never left out a test vitest picks; the few extra tests mock the changed module with `vi.mock`.

## move

`move` moves files and folders and rewrites what names them, so splitting a pack is one command:

```json
{ "files": { "src/redact-deck.ts": "src/redact/redact-deck.ts" }, "folders": { "src/kit": "src/base/kit" } }
```

Paths are relative to the repository root. A moved file takes its own tests along, `<stem>.test.*` and `<stem>.spec.*`, and nothing else: `redact.deck.test.ts` stays with `redact.deck.ts`. Inside a git repository a tracked file moves with `git mv` and an untracked one with a plain rename.

`move` checks the whole map before it writes a byte, and refuses with exit 2 and one line per problem:

- two paths that would land on one path
- a file whose destination is a folder; name the file's full new path, such as `src/a/redact.ts`, so the map reads the same before and after the move
- a destination inside a folder the same map moves away
- a source that exists at neither its old nor its new path
- a map one run cannot carry out: a file that leaves a moved folder for a path inside its new place, a file that moves onto a path another entry leaves, or two paths that trade places; the line gives each run to make, with its paths

A file that moves out of a folder the same map moves goes first, then the folder.

It rewrites, through the same resolver `check` uses:

- static and dynamic `import` and `export ... from`, `import()` types, and `require`
- relative paths and path aliases such as `@/`
- `vi.mock`, `vi.doMock`, `vi.importActual` and their kin
- `new URL("./file", import.meta.url)` and `import.meta.glob` patterns
- the moved files' own relative imports
- each exact old path in `packwerk.yml`, every `pack.yml` and `pack_todo.yml`, and the files that `cited` in `packwerk.yml` names
- the paths a `pack.yml`, `package.json` or `tsconfig*.json` holds relative to its own folder, such as `public`, `units`, `exports`, `include` and `extends`, whether the paths move or the file does

It then lists what it left behind for you to fix by hand: any text file that still holds an old path, a moved file's bare name, its built path under `dist/`, and a `pack.yml` without `public` whose default public file moves. A file with many such lines is one line with a count. A file that lists repository paths as data, such as a test timing file like `tests/unit-seconds.json`, belongs in `cited`, so `move` rewrites it instead of listing it.

How to read the list:

- An old path written out in full (`packages/doom/src/angle.ts`) in a docs, spec, rule or data file means that file names source paths as data: add its glob to `cited` (typical ones are `**/*.rule.md`, `specs/*/covers.json`, `specs/*/*.tla`, test timing files and feature notes) and run the same `move` or `split` again, which then rewrites them.
- An old path in a script or test that builds paths in code is a real reference ts-packwerk cannot rewrite: fix it by hand, then `git grep` the moved folder's old prefix, since a path joined from a folder and a name (`path.join("packages/doom/src", name)`) never shows the full path and is not listed.
- A bare file name (`angle.ts`) is listed because it may name the moved file; when it names a different file of the same name, leave it.

### Into another pack

A file that moves from one pack into another pack that already exists keeps every import through a door. `move` never writes a path into another pack's private files, and never a relative path into another package.

A pack's door is the file its `door:` entry writes, else its only public file; a `testing` interface has its own. A pack whose `public` lists several files and declares no `door:` has no door.

- What the moved file reads from the pack it left, it imports through that pack's door, written the way the new pack's files already import that door (such as the package name), else by the package's `exports` path, else as a relative path inside one package. When the door is in another package and its `exports` reach no path to it, `move` refuses and says so. Imports that end at one door become one import. A moved test may use the `testing` interface for names only it holds.
- A name the moved file needs that no door exports refuses the move, naming the import, the names, the file that holds them and the door to add them to: make them public there, or move that file too. `--expose` adds them, to the `door:` entry in `pack.yml` and its door file, or to a hand-written door, and prints each. A pack with no door has nowhere to add them, so `move` refuses even with `--expose` and names the file to make public. When that pack sets `enforce_public_types`, `move` and `plan` name the exports whose types must be written before `check` passes.
- The names the moved file gave the old pack's door leave it: the `door:` entry and the door's line go, and `move` prints the names. A reader in the new pack imports the moved file instead; `x.name` read off `import * as x` becomes `name` with its own import. A reader in any other pack needs the new pack's door to export the name: `move` refuses and names that door, and `--expose` adds it there and points the reader at it.
- A file of another pack that imports the moved file by path would reach into the new pack's private files, so `move` refuses: move that file too, leave the moved file where it is, or let `--expose` make what it reads public in the new pack's door.
- When the new pack has no door, a moved file another pack reads is made public where it lands instead: `--expose` adds it to the new pack's `public` list, keeping the list's layout, and readers import it by its new path. Nothing is re-exported from an unrelated public file.
- Into a pack nested inside the one it leaves, the parent's door keeps every name: its line now re-exports from the nested pack's door, its `door:` entry moves the names under that door, and `--expose` adds them to the nested door. Readers in other packs keep importing the parent's door. A nested pack never imports its parent, so a moved file that reads a file staying in the parent refuses the move and names that file: move it too, or leave the moved file.
- What the moved file read through the new pack's door, it now imports from the files behind it, and `move` names the door names no other pack reads after the move, for `shrink`.
- Left behind also lists each file that names a name that left the door, such as a test that lists a door's names, and every read of the door's whole namespace, `keys(ns)` or `"name" in ns` alike: it errs toward listing too much. Lines `move` itself adds, such as a new `public` entry, are not listed.
- Before it writes, `move` says what the move costs. With `--expose`, a door pushed over `max_public_names` or an import up a layer refuses the move, naming the pack and the numbers or the layers; `--allow-violations` writes it anyway, prints the same lines, and leaves `check` to report them. Without `--expose`, an import up a layer is printed and the move goes ahead. An import of a workspace package that the importing package's `package.json` does not list is printed, and the move goes ahead.
- A line `--expose` adds to a door ends its import the way that door already does, else the way most relative imports in its pack do: `.js`, `.ts` or none.

A pack with `enforce_privacy: false` is reached by path inside one package, as before: the moved file's relative imports are rewritten to keep naming the same files. A file it reads in another package it reaches through that package's door.

Whatever the packs, before it writes `move` checks every relative import it reads in a file it rewrites or moves: each must reach, after the move, the same file it reached before. One that would reach a different file, such as `./score` finding a moved `score.ts` before `score/index.ts`, refuses the move and names the import and both files. A relative path `move` writes never crosses into another package.

`move` reads the repository as it is, so it is safe to run again. Before it writes, it records every write it is about to make in `ts-packwerk-move.json` in the git folder (`.ts-packwerk-move.json` at the root outside git), and removes the record when it is done. If a write or a rename fails partway, it stops with one line and exit 2; run the same command again: it finishes the recorded writes, whichever one stopped it, and the result matches an uninterrupted run. Until then another move refuses and names the command to rerun. The record also holds what each file held when the move was planned. When one has changed since, by hand or by a checkout, the rerun writes nothing and names each changed file, since finishing would overwrite it: undo those edits and run it again, or delete the record it names to keep them and finish by hand. Of two moves started at once, only one writes; the other refuses and writes nothing. A record `move` cannot read refuses every move until it is deleted. Once the files have moved, the same map moves nothing and says so. On a branch written before the move, it repairs the imports that still name the old paths: rebase onto the move, then run the same map.

`--dry-run` prints each edit at the path its file will have after the move.

## split

`split --map <map>` does a whole split with the map `plan` and `move` take: `packs` lists the nested packs bottom first, `files` and `folders` say where each file goes. Each listed pack is one step, run in map order. With no `--step` it runs every step not yet done; `--step <n>` runs step n alone, so each step can land as its own commit, and refuses while an earlier step has not run. A step is done only when every part of it holds: its files have moved, `N/pack.yml` is written, N's door is current (as `generate` judges it), no import from outside N into a private file of N is left to reroute, and N is in its parent's `dependencies`, with the parent's `door:` sources pointing at N's door. A rerun says `already done` for such a step and writes nothing, and finishes whatever part of any other step is missing.

One step for nested pack N inside its parent P (the nearest pack above N's folder):

1. Moves the map entries that land in N, with the machinery of `move --map`: every reference is rewritten, and each file takes its tests along.
2. Writes `N/pack.yml`: `dependencies` (the packs N's files import, which must be earlier in the map or outside P), `enforce_folder_privacy: true`, `public: [index.ts]`, and a `door:` entry for `index.ts` that lists, per file of N, exactly the names files outside N read from it, tests included. Then it generates `N/index.ts` (see [generate](#generate)). When `packwerk.yml` sets no `import_extension`, the door ends its imports the way most relative imports among the moved files do: `.js`, `.ts` or none.
3. Reroutes every import and re-export from outside N into a file of N to N's door, keeping the names, aliases and `type` marks. A namespace import stays a namespace import, and the door gains every name read off it (every value name when the namespace is used whole, as `typeof import()` uses every name). `export * from` a file of N becomes `export { <its names> } from` the door, so the importer exports the same names. A dynamic `import()` and an `import("…").Name` type are rerouted too; anything else, such as `import.meta.glob`, is listed as `left` to fix by hand.
4. When P declares `door:`, its sources inside N become N's door file with the same names, and P's door is generated again. N is added to P's `dependencies`.

After the last step it runs the rules `check` runs and prints each new violation; `check passes` when there is none. Exit 0 when the split ends clean, 1 when a violation is left to fix, 2 when it refused.

Two files of N may export one name to readers outside N, such as two different `readColor` functions. The door keeps the plain name for the file more readers use and renames the other after its file, as `readColor as readColorFromPaint`; each reader of that file imports `readColorFromPaint as readColor`, so its code reads the same. A namespace import, dynamic `import()` or `import()` type that reads a renamed name cannot be rewritten that way and refuses the step: import the name by name.

A test that moves with its file but imports a file that stays in P, or a file of a pack later in the map, stays in P beside the other tests that use P's helpers, and imports N through its door. The step prints it as `keep <test> in <parent>: it reads <file>, which stays there, and imports <N> through its door; nothing needs doing`. A nested pack never imports its parent, so this is what keeps a test that needs `sample-deck.ts` or `testing/` helpers working.

`split` checks every pending step before it writes anything, and refuses with exit 2 and one line each:

- a file of N that imports a file still in P, or a file of a pack listed after N: an import up the order, as `plan` lists it. Often the fix is in code: move the type or value the import reads into a file of N or of a pack listed before it. Otherwise change the map: map the imported file into N or a pack before it, or map the importing file into the later pack. When the import reads a name through a re-export, the line names the file behind each name, as `IntentColor from packages/doom/src/intent-look-types.ts`. Importing through a re-export still counts as importing the re-exporting file, so import each name from the file behind it.

  ```text
  split  packages/doom/src/intent-inner-shadow.ts:1 imports packages/doom/src/intent-read.ts (IntentColor from packages/doom/src/intent-look-types.ts), which joins packages/doom/src/intents, listed after packages/doom/src/model; importing a name through a re-export still counts as importing packages/doom/src/intent-read.ts, so import each name from the file behind it; or fix it in code by moving what it reads into a file of packages/doom/src/model or a pack listed before it, or in the map: map packages/doom/src/intent-read.ts into packages/doom/src/model or a pack listed before it, or map packages/doom/src/intent-inner-shadow.ts into packages/doom/src/intents, then run ts-packwerk split --map split.json
  ```

- a default export of a file of N read from outside it, which a door cannot pass on: a default import, or `default` read off a namespace or a dynamic `import()` (`(await import(x)).default`, `ns["default"]`, `const { default: z } = ns`). Export it by name;
- an existing `N/index.ts` that holds code `generate` does not write, such as `export const`: move that code into a source file or delete it;
- a map entry that lands in no listed pack, and a listed pack that gets no file; the line names the entry or the pack;
- an import into N written as a path alias or a package path rather than a relative path;
- `export * as ns from` a file of N;
- anything `move --map` refuses for the same entries.

A map file that is missing or is not JSON, and a bad `--step`, are one line with exit 2 that ends with the command to run.

`--dry-run` prints, per step, every move, the test kept in the parent, the `pack.yml` and door it would write with every door name, every import it would reroute as `reroute <file>:<line> -> <door>: <names>`, and the change to the parent's `pack.yml`; it writes nothing. A step is applied in order: move, `pack.yml`, door, reroutes, parent. If a run stops partway, run the same command again: it ends in the same tree as a run that never stopped. Before anything else, the rerun points each parent `door:` source whose file has moved at the file's new place, so a stop between a move and the parent's `pack.yml` cannot leave a door that names a missing file. `--json` prints `{ dryRun, steps: [{ step, pack, done, moves, kept, written, door, rerouted, parent, left }], leftBehind, fresh }`, with `fresh` the violations left.

After every run, the dry run too, it prints what the moves left behind exactly as `move` does: text files that still hold an old path, such as `*.rule.md`, `specs/*/covers.json` and scripts, ending with the hint about `cited`. The map file itself is left out.

To split a pack: write the map, list every file the parent keeps other than its public files, tests and `testing/` helpers in it, and run `ts-packwerk plan --map split.json` until it lists no import up the order and nothing `left in` the parent to map. Then run `ts-packwerk split --map split.json --dry-run`, fix the code or the map until it refuses nothing, and run `ts-packwerk split --map split.json`. To land each nested pack as its own commit, run `ts-packwerk split --map split.json --step 1`, commit, then `--step 2`, and so on; `split` remains the way to do each step, since it writes the `pack.yml`, door and reroutes a step needs together. Then run `ts-packwerk check`; once it passes, record anything you choose to leave with `ts-packwerk update-todo --all`.

## In the editor

The `ts-packwerk/lint` export is an ESLint-style plugin. It reports a file's new violations where they are, and skips the ones in `pack_todo.yml`. With oxlint:

```json
{ "jsPlugins": ["ts-packwerk/lint"], "rules": { "ts-packwerk/boundaries": "error" } }
```

## In GitHub

```yaml
- uses: actions/checkout@v4
- uses: Rickvu309/ts-packwerk@v0 # runs check --sarif, uploads to code scanning, fails on new violations
```

## Speed

Each file is parsed once per run, and a repository of 600 files or more is read in up to 8 worker threads. Measured on Linux x64, Node 26, 48 cores: `check` on a 3,300-file monorepo with every rule on (homes, a 380-entry layout debt, a generated door) takes about 1.2 s; `context`, `shrink`, `generate` and `tests <file>` take 1.2 to 2 s, `health --base` about 2.6 s. A `split` of 172 files into 8 nested packs takes about 20 s, about 2.5 s per step.

## Limits

- `import(variable)` and `import.meta.glob(variable)` are not checked; string literals are. A glob pattern that starts with `/` or an alias is not expanded.
- `.astro`, `.vue` and `.svelte` files are not read.
- `door` finds `x.name` reads off a namespace import by scanning the text, so `x.name` written in a comment counts, and a local variable that shadows `x` and is used whole counts every value. Both err toward used.
- Yarn Plug'n'Play is untested.
- `tests` sees imports, `import()`, `import.meta.glob` and `test_inputs`. A file read by a path built at run time, or a test runner's `vi.mock` factory path, is followed only through `test_inputs`.

## Decisions

[docs/adr](docs/adr): oxc over the compiler API, named interfaces, table names from literals.
