export * as ShellSandbox from "./sandbox.js"

import path from "path"

// Under the home folder. Package managers fill these while they install, so they stay writable.
export const caches = [
  ".npm",
  ".bun/install/cache",
  ".cache",
  "Library/Caches",
  ".cargo/registry",
  ".cargo/git",
  "go/pkg/mod",
]

// Under the home folder. Credentials no command the agent starts needs to read.
export const secrets = [".ssh", ".aws", ".gnupg", ".config/gh", ".netrc", "Library/Keychains"]

// The config files the app loads from a folder: `ConfigDiscovery.names`, also inside `.opencode`. A command that
// could write one could change its own limits.
export const configFiles = ["opencode.json", "opencode.jsonc", ".opencode/opencode.json", ".opencode/opencode.jsonc"]

// Seatbelt matches real paths: every path has its symlinks resolved and no trailing slash.
export type Policy = {
  /** Folders the command can write in. */
  readonly writable: readonly string[]
  /** Files it cannot write, even inside a writable folder. */
  readonly guarded: readonly string[]
  /** Paths it can neither read nor write. */
  readonly unreadable: readonly string[]
  /** `off` leaves only connections to this machine. */
  readonly network: "on" | "off"
}

/** A path from the settings as an absolute one: a leading `~` is the home folder, a relative path is in the project. */
export function expand(entry: string, home: string, project: string) {
  return path.resolve(project, entry === "~" ? home : entry.startsWith("~/") ? path.join(home, entry.slice(2)) : entry)
}

/** The config files of `directory` and of every folder above it, which is where the app looks for them. */
export function configPaths(directory: string): string[] {
  const parent = path.dirname(directory)
  return [
    ...configFiles.map((name) => path.join(directory, name)),
    ...(parent === directory ? [] : configPaths(parent)),
  ]
}

/** The macOS command that runs `shell` with `args` under Seatbelt, limited to what the policy allows. */
export function wrap(policy: Policy, shell: string, args: readonly string[]) {
  // Paths are passed as -D parameters, never pasted into the profile text, so none needs escaping.
  const params = (prefix: string, paths: readonly string[]) =>
    paths.map((value, index) => ({ name: `${prefix}_${index}`, value }))
  const writable = params("WRITE", policy.writable)
  const guarded = params("GUARD", policy.guarded)
  const unreadable = params("UNREADABLE", policy.unreadable)
  // A rule without a filter would apply to every path, so an empty list writes no rule at all.
  const deny = (operations: string, filter: string, list: typeof writable) =>
    list.length === 0
      ? []
      : [`(deny ${operations}`, ...list.map((param) => `  (${filter} (param "${param.name}"))`), ")"]
  return {
    program: "/usr/bin/sandbox-exec",
    args: [
      "-p",
      [
        "(version 1)",
        "(allow default)",
        // The last rule that matches decides, so each deny below overrides the allow above it.
        "(deny file-write*)",
        "(allow file-write*",
        ...writable.map((param) => `  (subpath (param "${param.name}"))`),
        '  (literal "/dev/null")',
        '  (literal "/dev/zero")',
        '  (literal "/dev/dtracehelper")',
        '  (regex #"^/dev/tty")',
        '  (regex #"^/dev/fd/"))',
        ...deny("file-write*", "literal", guarded),
        ...deny("file-read* file-write*", "subpath", unreadable),
        ...(policy.network === "off"
          ? ["(deny network*)", '(allow network* (local ip "localhost:*") (remote ip "localhost:*"))']
          : []),
      ].join("\n"),
      ...[...writable, ...guarded, ...unreadable].flatMap((param) => ["-D", `${param.name}=${param.value}`]),
      shell,
      ...args,
    ],
  }
}
