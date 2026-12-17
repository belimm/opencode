export * as ShellSandbox from "./sandbox.js"

import path from "path"
import { Context, Effect, Option, Schema } from "effect"
import { ChildProcess, type ChildProcessSpawner } from "effect/process"
import type { Shell } from "@opencode/schema/shell"

const program = "/usr/bin/sandbox-exec"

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

// The variable names the repo's own tests treat as credentials (`test/fixture/credentials.ts`): a provider's
// prefix, or an ending that names a secret.
const credentialNames = [
  /^(?:AWS|AZURE|GOOGLE|GCP|GCLOUD|VERTEX|OPENAI|ANTHROPIC|GEMINI|XAI|CLOUDFLARE|CF_AIG|SNOWFLAKE|AICORE|GITLAB|NPM_CONFIG)_/i,
  /(?:^|_)(?:API_KEY|AUTHORIZATION|TOKEN|SECRET|PASSWORD|CREDENTIALS?)$/i,
]

// Seatbelt matches real paths: every path has its symlinks resolved and no trailing slash.
export type Policy = {
  /** Folders the command can write in. */
  readonly writable: readonly string[]
  /** Files it cannot write, even inside a writable folder. */
  readonly guarded: readonly string[]
  /** Folders it cannot write in, even inside a writable folder. */
  readonly sealed: readonly string[]
  /** Paths it can neither read nor write. */
  readonly unreadable: readonly string[]
  /** `off` leaves only connections to this machine. */
  readonly network: "on" | "off"
}

/**
 * What became of a command whose caller asked for the sandbox, kept as `sandbox` in the shell's metadata. It never
 * holds a variable's value or a file's content.
 */
export const Status = Schema.Struct({
  active: Schema.Boolean,
  network: Schema.optionalKey(Schema.Literals(["on", "off"])),
  // Set when the user approved this one command to run without the sandbox.
  escalated: Schema.optionalKey(Schema.Boolean),
  // Why the command ran without the sandbox, in words the user reads. For an approved one, the reason it gave.
  reason: Schema.optionalKey(Schema.String),
})
export type Status = typeof Status.Type

const decodeStatus = Schema.decodeUnknownOption(Status)

/** The status `Shell.create` kept for a shell, when its caller asked for the sandbox. */
export const status = (metadata: Shell.Metadata) => Option.getOrUndefined(decodeStatus(metadata.sandbox))

// What the system says when Seatbelt refuses an operation, as a shell tool prints it or as Node and Bun do
// ("EPERM: operation not permitted"). Other refusals say it too.
const refusal = /operation not permitted/i

/** What a model is told when a confined command failed and printed a refusal. */
export const blockedNotice =
  'The macOS sandbox may have blocked part of this command ("Operation not permitted"). A sandboxed command can write only inside the project, temp folders and package caches, and cannot read credential folders. If the blocked step is needed, call the tool again with unsandboxed: true and a reason; the user is asked to approve it.'

/** Whether a finished command ran confined, failed, and printed a refusal. */
export const blocked = (output: { readonly output: string; readonly exit?: number; readonly sandbox?: Status }) =>
  output.sandbox?.active === true && output.exit !== 0 && refusal.test(output.output)

// Why a command ran without the sandbox its caller asked for. The user reads these.
export const reasons = {
  platform: "the sandbox needs macOS",
  probe: "sandbox-exec could not start a sandbox on this machine",
  remote: "the command does not run on this machine",
}

/**
 * Says why this machine cannot confine a command, or nothing when it can, by starting one harmless command under
 * sandbox-exec: the tool is deprecated, and it fails when the server itself already runs inside a sandbox.
 */
export const Probe = Context.Reference<
  (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) => Effect.Effect<string | undefined>
>("@opencode/ShellSandbox/Probe", {
  defaultValue: () => (spawner) =>
    process.platform !== "darwin"
      ? Effect.succeed(reasons.platform)
      : spawner.exitCode(ChildProcess.make(program, ["-p", "(version 1)(allow default)", "/usr/bin/true"])).pipe(
          Effect.map((code) => (code === 0 ? undefined : reasons.probe)),
          Effect.timeout("10 seconds"),
          Effect.orElseSucceed(() => reasons.probe),
        ),
})

/** `env` without the variables named like credentials, except the names in `allow`. It looks at names only. */
export function scrub<Value>(env: Readonly<Record<string, Value>>, allow: readonly string[]) {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name]) => allow.includes(name) || !credentialNames.some((pattern) => pattern.test(name)),
    ),
  )
}

/** A path from the settings as an absolute one: a leading `~` is the home folder, a relative path is in the project. */
export function expand(entry: string, home: string, project: string) {
  return path.resolve(project, entry === "~" ? home : entry.startsWith("~/") ? path.join(home, entry.slice(2)) : entry)
}

/**
 * The config files of `directory` and of every folder above it, which is where the app looks for them, and each
 * `.opencode` folder itself: a folder moved into place under that name would bring a config file with it.
 */
export function configPaths(directory: string): string[] {
  const parent = path.dirname(directory)
  return [
    ...configFiles.map((name) => path.join(directory, name)),
    path.join(directory, ".opencode"),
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
  const sealed = params("SEAL", policy.sealed)
  const unreadable = params("UNREADABLE", policy.unreadable)
  // A rule without a filter would apply to every path, so an empty list writes no rule at all.
  const deny = (operations: string, filter: string, list: typeof writable) =>
    list.length === 0
      ? []
      : [`(deny ${operations}`, ...list.map((param) => `  (${filter} (param "${param.name}"))`), ")"]
  return {
    program,
    args: [
      "-p",
      [
        "(version 1)",
        "(allow default)",
        // The last rule that matches decides, so each deny below overrides the allow above it.
        // The write rules do not look at the file a hard link or a clone is made from; `file-link` and `file-clone`
        // do. A link is a second path to the same file, and a clone of a folder copies everything in it, so either
        // would carry a file past the rules below. They are allowed only from where the command can write.
        "(deny file-write* file-link file-clone)",
        "(allow file-write* file-link file-clone",
        ...writable.map((param) => `  (subpath (param "${param.name}"))`),
        '  (literal "/dev/null")',
        '  (literal "/dev/zero")',
        '  (literal "/dev/dtracehelper")',
        '  (regex #"^/dev/tty")',
        '  (regex #"^/dev/fd/"))',
        ...deny("file-write* file-link", "literal", guarded),
        ...deny("file-write* file-link", "subpath", sealed),
        ...deny("file-read* file-write* file-link file-clone", "subpath", unreadable),
        // Each address filter goes with the operation that has that address. On `network*`, a filter on the local
        // address also matched a connection going out, whatever host it was for.
        ...(policy.network === "off"
          ? [
              "(deny network*)",
              '(allow network-outbound (remote ip "localhost:*"))',
              '(allow network-bind network-inbound (local ip "localhost:*"))',
            ]
          : []),
      ].join("\n"),
      ...[...writable, ...guarded, ...sealed, ...unreadable].flatMap((param) => ["-D", `${param.name}=${param.value}`]),
      shell,
      ...args,
    ],
  }
}
