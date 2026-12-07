import YAML from "yaml";
import { git, gitBytes, GitError, renamesSince } from "./git.ts";
import {
  budgetKeys,
  configFile,
  manifestFile,
  type Budget,
  type Config,
  type Pack,
} from "./manifests.ts";
import { budgetHelp, type Finding, type RuleName } from "./rules.ts";
import { trackedFiles } from "./tracked.ts";

type Limits = number | Readonly<Record<string, number>>;

export type Budgeted = Partial<Record<Budget, number>> & {
  readonly maxFiles?: Limits;
};

export type Orphan = {
  readonly pack: string;
  readonly budgets: Budgeted;
  readonly home: string | undefined;
};

export type BaseBudgets = {
  readonly ref: string;
  readonly budgets: ReadonlyMap<string, Budgeted>;
  readonly unmatched: readonly string[];
  readonly orphans: readonly Orphan[];
  readonly maxFiles: number | undefined;
};

const manifestAt = (pack: string): string =>
  pack === "." ? manifestFile : `${pack}/${manifestFile}`;

const packOfManifest = (file: string): string | undefined =>
  file === manifestFile
    ? "."
    : file.endsWith(`/${manifestFile}`)
      ? file.slice(0, -manifestFile.length - 1)
      : undefined;

const whole = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

const limitsIn = (value: unknown): Limits | undefined => {
  if (whole(value)) return value;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const found = Object.entries(value).filter(
    (entry): entry is [string, number] => whole(entry[1]),
  );
  return Object.fromEntries(
    found.map(([folder, limit]) => [
      folder.replace(/^\.\/|\/$/g, "") || ".",
      limit,
    ]),
  );
};

const mapping = (text: string): Record<string, unknown> => {
  const parsed: unknown = YAML.parse(text);
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
};

const budgetsIn = (text: string): Budgeted => {
  const raw = mapping(text);
  const found: Partial<Record<Budget, number>> = {};
  for (const [budget, key] of Object.entries(budgetKeys) as [
    Budget,
    string,
  ][]) {
    const value = raw[key];
    if (typeof value === "number") found[budget] = value;
  }
  const maxFiles = limitsIn(raw.max_files);
  return maxFiles === undefined ? found : { ...found, maxFiles };
};

const blobsAt = (
  root: string,
  ref: string,
  files: readonly string[],
): Map<string, string> => {
  const found = new Map<string, string>();
  if (files.length === 0) return found;
  const output = gitBytes(
    root,
    ["cat-file", "--batch"],
    `${files.map((file) => `${ref}:${file}`).join("\n")}\n`,
  );
  let at = 0;
  for (const file of files) {
    const end = output.indexOf(10, at);
    const header = output.subarray(at, end).toString("utf8").split(" ");
    at = end + 1;
    if (header[1] !== "blob") continue;
    const size = Number(header[2]);
    found.set(file, output.subarray(at, at + size).toString("utf8"));
    at += size + 1;
  }
  return found;
};

const hasBudget = (budgets: Budgeted): boolean =>
  Object.keys(budgets).length > 0;

const ownerIn = (
  names: ReadonlySet<string>,
  file: string,
): string | undefined => {
  for (let folder = file; ;) {
    const cut = folder.lastIndexOf("/");
    folder = cut === -1 ? "." : folder.slice(0, cut);
    if (names.has(folder)) return folder;
    if (folder === ".") return undefined;
  }
};

const isManifest = (file: string): boolean =>
  packOfManifest(file) !== undefined;

const countBy = <T>(items: readonly T[]): [T, number][] => {
  const counts = new Map<T, number>();
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
  return [...counts].sort(([, a], [, b]) => b - a);
};

export const budgetsAt = (
  root: string,
  ref: string,
  packs: readonly Pack[],
): BaseBudgets => {
  try {
    git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  } catch {
    throw new GitError(
      `--base ${ref} is not a commit in ${root}; name a branch, tag or commit, as in ts-packwerk check --base origin/main`,
    );
  }
  const baseFiles = git(root, ["ls-tree", "-r", "--name-only", "-z", ref])
    .split("\0")
    .filter((file) => file !== "");
  const basePacks = baseFiles.flatMap((file) => packOfManifest(file) ?? []);
  const blobs = blobsAt(root, ref, [...basePacks.map(manifestAt), configFile]);
  const config = blobs.get(configFile);
  const configLimit =
    config === undefined ? undefined : mapping(config).max_files;
  const maxFiles = whole(configLimit) ? configLimit : undefined;
  const old = new Map(
    basePacks.map((pack) => [
      pack,
      budgetsIn(blobs.get(manifestAt(pack)) ?? ""),
    ]),
  );
  const current = new Map(packs.map((pack) => [pack.name, pack]));
  const budgets = new Map([...old].filter(([pack]) => current.has(pack)));
  const gone = basePacks.filter((pack) => !current.has(pack));
  const budgeted = (pack: Pack) =>
    pack.maxPublicNames !== undefined ||
    pack.maxLines !== undefined ||
    pack.maxFiles !== undefined;
  const fresh = packs.filter((pack) => !old.has(pack.name));
  if (gone.length === 0 && !fresh.some(budgeted))
    return { ref, budgets, unmatched: [], orphans: [], maxFiles };

  const now = new Set(trackedFiles(root));
  const moved = new Map(renamesSince(root, ref));
  const baseNames = new Set(basePacks);
  const currentNames = new Set(current.keys());
  const origin = new Map<string, string>();
  const homes = new Map<string, (string | undefined)[]>();
  for (const file of baseFiles) {
    if (isManifest(file)) continue;
    const pack = ownerIn(baseNames, file);
    const place = moved.get(file) ?? (now.has(file) ? file : undefined);
    if (pack === undefined || place === undefined) continue;
    origin.set(place, pack);
    homes.set(pack, [...(homes.get(pack) ?? []), ownerIn(currentNames, place)]);
  }
  const sizes = new Map<string, number>();
  const fromOld = new Map<string, Map<string, number>>();
  for (const file of now) {
    if (isManifest(file)) continue;
    const pack = ownerIn(currentNames, file);
    if (pack === undefined) continue;
    sizes.set(pack, (sizes.get(pack) ?? 0) + 1);
    const source = origin.get(file);
    if (source === undefined) continue;
    const counts = fromOld.get(pack) ?? new Map<string, number>();
    counts.set(source, (counts.get(source) ?? 0) + 1);
    fromOld.set(pack, counts);
  }
  const orphans: Orphan[] = [];
  let vanished = false;
  for (const pack of gone) {
    const was = old.get(pack) ?? {};
    const [home] = countBy(homes.get(pack) ?? [])[0] ?? [];
    if (!homes.has(pack)) {
      vanished ||= hasBudget(was);
      continue;
    }
    const taken = home === undefined ? 0 : (fromOld.get(home)?.get(pack) ?? 0);
    const same =
      home !== undefined &&
      !old.has(home) &&
      !budgets.has(home) &&
      taken * 2 > (sizes.get(home) ?? 0);
    if (same) budgets.set(home, was);
    else if (hasBudget(was)) orphans.push({ pack, budgets: was, home });
  }
  const unmatched = fresh
    .filter(
      (pack) =>
        budgeted(pack) &&
        !budgets.has(pack.name) &&
        vanished &&
        !fromOld.has(pack.name),
    )
    .map((pack) => pack.name);
  return { ref, budgets, unmatched, orphans, maxFiles };
};

const shrinkRule: Record<Budget | "maxFiles", RuleName> = {
  maxPublicNames: "door_budget",
  maxLines: "size_budget",
  maxFiles: "folder_size",
};

const keyOf: Record<Budget | "maxFiles", string> = {
  ...budgetKeys,
  maxFiles: "max_files",
};

const finding = (
  file: string,
  pack: string,
  budget: Budget | "maxFiles",
  message: string,
): Finding => ({
  rule: shrinkRule[budget],
  file,
  line: 1,
  column: 1,
  fromPack: pack,
  toPack: pack,
  target: keyOf[budget],
  message,
});

type Change = {
  readonly key: string;
  readonly was: number;
  readonly now: number | undefined;
};

const limitChanges = (
  was: Limits | undefined,
  now: Limits | undefined,
): Change[] => {
  if (was === undefined) return [];
  if (typeof was === "number")
    return typeof now === "number" && now <= was
      ? []
      : [
          {
            key: "max_files",
            was,
            now: typeof now === "number" ? now : undefined,
          },
        ];
  return Object.entries(was).flatMap(([folder, limit]) => {
    const found = typeof now === "number" ? now : now?.[folder];
    return found !== undefined && found <= limit
      ? []
      : [{ key: `max_files ${folder}`, was: limit, now: found }];
  });
};

const currentLimits = (pack: Pack): Limits | undefined =>
  pack.maxFiles instanceof Map
    ? Object.fromEntries(pack.maxFiles)
    : (pack.maxFiles as number | undefined);

const changeText = (who: string, change: Change, put: string): string =>
  change.now === undefined
    ? `${who} dropped its ${change.key} of ${String(change.was)}; budgets only shrink, so put it back in ${put}`
    : `${who} raised its ${change.key} from ${String(change.was)} to ${String(change.now)}; budgets only shrink, so put it back to ${String(change.was)} or lower in ${put}`;

export const sinceBase = (
  packs: readonly Pack[],
  config: Config,
  before: BaseBudgets,
): Finding[] => {
  const again = `; then run ts-packwerk check --base ${before.ref}`;
  const unmatched = packs.flatMap((pack) => {
    if (!before.unmatched.includes(pack.name)) return [];
    const budget: Budget | "maxFiles" =
      pack.maxPublicNames !== undefined
        ? "maxPublicNames"
        : pack.maxLines !== undefined
          ? "maxLines"
          : "maxFiles";
    return [
      finding(
        manifestAt(pack.name),
        pack.name,
        budget,
        `${pack.name} has a budget but matches no pack at ${before.ref}, so ts-packwerk cannot tell whether a moved pack raised it; move the pack with its budgets unchanged in one commit and change budgets in another${again}`,
      ),
    ];
  });
  const changed = packs.flatMap((pack) => {
    const old = before.budgets.get(pack.name);
    if (old === undefined) return [];
    const named = (Object.keys(budgetKeys) as Budget[]).flatMap(
      (budget): Finding[] => {
        const was = old[budget];
        const now = pack[budget];
        if (was === undefined || (now !== undefined && now <= was)) return [];
        const key = budgetKeys[budget];
        const message =
          now === undefined
            ? changeText(
                pack.name,
                { key, was, now },
                `${manifestAt(pack.name)}${again}`,
              )
            : `${pack.name} raised its ${key} from ${String(was)} to ${String(now)}; budgets only shrink, so ${budgetHelp[budget](pack.name)}`;
        return [finding(manifestAt(pack.name), pack.name, budget, message)];
      },
    );
    const files = limitChanges(old.maxFiles, currentLimits(pack)).map(
      (change) =>
        finding(
          manifestAt(pack.name),
          pack.name,
          "maxFiles",
          changeText(pack.name, change, `${manifestAt(pack.name)}${again}`),
        ),
    );
    return [...named, ...files];
  });
  const orphans = before.orphans.flatMap((orphan) => {
    const where = orphan.home === undefined ? "no pack" : orphan.home;
    const said = (key: string, was: number) =>
      `${orphan.pack} had ${key} ${String(was)} at ${before.ref}, but its pack.yml is gone and its files now sit in ${where}; budgets only shrink, so put ${manifestAt(orphan.pack)} back with its budgets${again}`;
    const named = (Object.keys(budgetKeys) as Budget[]).flatMap((budget) => {
      const was = orphan.budgets[budget];
      return was === undefined
        ? []
        : [
            finding(
              manifestAt(orphan.pack),
              orphan.pack,
              budget,
              said(budgetKeys[budget], was),
            ),
          ];
    });
    const files = limitChanges(orphan.budgets.maxFiles, undefined).map(
      (change) =>
        finding(
          manifestAt(orphan.pack),
          orphan.pack,
          "maxFiles",
          said(change.key, change.was),
        ),
    );
    return [...named, ...files];
  });
  const root = limitChanges(before.maxFiles, config.maxFiles).map((change) =>
    finding(
      configFile,
      "",
      "maxFiles",
      changeText(configFile, change, `${configFile}${again}`),
    ),
  );
  return [...unmatched, ...changed, ...orphans, ...root];
};
