import { execFileSync } from "node:child_process"

export class GitError extends Error {}

const stderrOf = (error: unknown): string => {
  const stderr = (error as { stderr?: unknown }).stderr
  const text = Buffer.isBuffer(stderr) ? stderr.toString("utf8") : typeof stderr === "string" ? stderr : ""
  return text.split("\n").find((line) => line.trim() !== "") ?? (error instanceof Error ? error.message : String(error))
}

export const gitBytes = (root: string, args: readonly string[], input?: string): Buffer => {
  try {
    return execFileSync("git", ["-C", root, ...args], {
      stdio: "pipe",
      maxBuffer: 1 << 30,
      ...(input === undefined ? {} : { input }),
    })
  } catch (error) {
    throw new GitError(`git ${args.join(" ")} failed: ${stderrOf(error).trim()}`)
  }
}

export const git = (root: string, args: readonly string[], input?: string): string =>
  gitBytes(root, args, input).toString("utf8")

export const renamesSince = (root: string, ref: string): [string, string][] => {
  const fields = git(root, ["diff", "-M", "--name-status", "-z", ref, "--"]).split("\0")
  const renames: [string, string][] = []
  for (let at = 0; (fields[at] ?? "") !== ""; ) {
    const code = fields[at] ?? ""
    if (code.startsWith("R")) renames.push([fields[at + 1] ?? "", fields[at + 2] ?? ""])
    at += code.startsWith("R") || code.startsWith("C") ? 3 : 2
  }
  return renames
}
