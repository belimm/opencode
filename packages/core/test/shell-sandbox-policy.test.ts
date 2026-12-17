import { describe, expect, test } from "bun:test"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import path from "node:path"
import { Effect, Schema } from "effect"
import { ConfigDiscovery } from "@opencode/core/config/discovery"
import { ShellSandbox } from "@opencode/core/shell/sandbox"
import { Document, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { ConfigSandbox } from "@opencode/schema/config/sandbox"
import { Global } from "@opencode/util/global"
import { daemonShells } from "./fixture/shell-daemon"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const policy: ShellSandbox.Policy = {
  writable: ["/work/project", "/private/tmp"],
  guarded: ["/work/project/opencode.json"],
  sealed: ["/Users/me/.cache/opencode"],
  unreadable: ["/Users/me/.ssh"],
  network: "off",
}

describe("ShellSandbox.wrap", () => {
  test("runs the shell under sandbox-exec with one rule per part of the policy", () => {
    const wrapped = ShellSandbox.wrap(policy, "/bin/zsh", ["-c", "echo hi"])
    expect(wrapped.program).toBe("/usr/bin/sandbox-exec")
    expect(wrapped.args[0]).toBe("-p")
    expect(wrapped.args[1]).toBe(
      [
        "(version 1)",
        "(allow default)",
        "(deny file-write* file-link file-clone)",
        "(allow file-write* file-link file-clone",
        '  (subpath (param "WRITE_0"))',
        '  (subpath (param "WRITE_1"))',
        '  (literal "/dev/null")',
        '  (literal "/dev/zero")',
        '  (literal "/dev/dtracehelper")',
        '  (regex #"^/dev/tty")',
        '  (regex #"^/dev/fd/"))',
        "(deny file-write* file-link",
        '  (literal (param "GUARD_0"))',
        ")",
        "(deny file-write* file-link",
        '  (subpath (param "SEAL_0"))',
        ")",
        "(deny file-read* file-write* file-link file-clone",
        '  (subpath (param "UNREADABLE_0"))',
        ")",
        "(deny network*)",
        '(allow network-outbound (remote ip "localhost:*"))',
        '(allow network-bind network-inbound (local ip "localhost:*"))',
      ].join("\n"),
    )
    expect(wrapped.args.slice(2)).toEqual([
      "-D",
      "WRITE_0=/work/project",
      "-D",
      "WRITE_1=/private/tmp",
      "-D",
      "GUARD_0=/work/project/opencode.json",
      "-D",
      "SEAL_0=/Users/me/.cache/opencode",
      "-D",
      "UNREADABLE_0=/Users/me/.ssh",
      "/bin/zsh",
      "-c",
      "echo hi",
    ])
  })

  test("leaves the network alone unless the policy turns it off", () => {
    expect(ShellSandbox.wrap({ ...policy, network: "on" }, "/bin/sh", []).args[1]).not.toContain("network")
  })

  test("writes no rule for an empty list, which would otherwise apply to every path", () => {
    const profile = ShellSandbox.wrap({ ...policy, guarded: [], sealed: [], unreadable: [] }, "/bin/sh", []).args[1]
    expect(profile).not.toContain("GUARD")
    expect(profile).not.toContain("file-read*")
    // Every rule that denies writes to named files is gone; the blanket one before the allow list stays.
    expect(profile?.match(/\(deny file-write\*/g)).toHaveLength(1)
  })

  test("never puts a path in the profile text", () => {
    const hostile = '/work/a") (allow default) ("'
    const wrapped = ShellSandbox.wrap({ ...policy, writable: [hostile] }, "/bin/sh", [])
    expect(wrapped.args[1]).not.toContain(hostile)
    expect(wrapped.args).toContain(`WRITE_0=${hostile}`)
  })
})

describe("ShellSandbox.scrub", () => {
  test("drops the variables named like credentials and keeps the rest", () => {
    expect(
      ShellSandbox.scrub(
        {
          PATH: "/usr/bin",
          HOME: "/Users/me",
          LANG: "en_US.UTF-8",
          TOKENIZER: "fast",
          SECRETARY: "none",
          OPENAI_API_KEY: "a",
          anthropic_base_url: "b",
          AWS_PROFILE: "c",
          GITHUB_TOKEN: "d",
          npm_config_registry: "e",
          DB_PASSWORD: "f",
          TOKEN: "g",
          APP_CREDENTIALS: "h",
        },
        [],
      ),
    ).toEqual({ PATH: "/usr/bin", HOME: "/Users/me", LANG: "en_US.UTF-8", TOKENIZER: "fast", SECRETARY: "none" })
  })

  test("keeps a name the settings allow, matched exactly", () => {
    expect(ShellSandbox.scrub({ GITHUB_TOKEN: "d", GITLAB_TOKEN: "e", github_token: "f" }, ["GITHUB_TOKEN"])).toEqual({
      GITHUB_TOKEN: "d",
    })
  })
})

describe("ShellSandbox.blocked", () => {
  const refused = "touch: /etc/x: Operation not permitted\n"

  test("holds for a confined command that failed and printed a refusal", () => {
    expect(ShellSandbox.blocked({ output: refused, exit: 1, sandbox: { active: true, network: "on" } })).toBe(true)
    // A signal ended it, so there is no exit code.
    expect(ShellSandbox.blocked({ output: refused, sandbox: { active: true, network: "on" } })).toBe(true)
    // Node and Bun spell it in lower case.
    const node = "Error: EPERM: operation not permitted, open '/etc/x'\n"
    expect(ShellSandbox.blocked({ output: node, exit: 1, sandbox: { active: true, network: "on" } })).toBe(true)
  })

  test("does not hold when the command succeeded, printed no refusal, or was not confined", () => {
    expect(ShellSandbox.blocked({ output: refused, exit: 0, sandbox: { active: true, network: "on" } })).toBe(false)
    expect(ShellSandbox.blocked({ output: "no such file", exit: 1, sandbox: { active: true } })).toBe(false)
    expect(ShellSandbox.blocked({ output: refused, exit: 1, sandbox: { active: false, escalated: true } })).toBe(false)
    expect(ShellSandbox.blocked({ output: refused, exit: 1 })).toBe(false)
  })
})

describe("ShellSandbox.expand", () => {
  test("reads a leading ~ as the home folder and a relative path as inside the project", () => {
    expect(ShellSandbox.expand("~", "/Users/me", "/work/project")).toBe("/Users/me")
    expect(ShellSandbox.expand("~/.gradle", "/Users/me", "/work/project")).toBe("/Users/me/.gradle")
    expect(ShellSandbox.expand("build/out", "/Users/me", "/work/project")).toBe("/work/project/build/out")
    expect(ShellSandbox.expand("/opt/cache/", "/Users/me", "/work/project")).toBe("/opt/cache")
    // Only a leading ~ on its own names the home folder.
    expect(ShellSandbox.expand("~other/x", "/Users/me", "/work/project")).toBe("/work/project/~other/x")
  })
})

describe("ShellSandbox.configPaths", () => {
  test("lists the config files of the folder and of every folder above it", () => {
    expect(ShellSandbox.configPaths("/work/project")).toEqual([
      "/work/project/opencode.json",
      "/work/project/opencode.jsonc",
      "/work/project/.opencode/opencode.json",
      "/work/project/.opencode/opencode.jsonc",
      "/work/project/.opencode",
      "/work/opencode.json",
      "/work/opencode.jsonc",
      "/work/.opencode/opencode.json",
      "/work/.opencode/opencode.jsonc",
      "/work/.opencode",
      "/opencode.json",
      "/opencode.jsonc",
      "/.opencode/opencode.json",
      "/.opencode/opencode.jsonc",
      "/.opencode",
    ])
  })

  test("covers every config file name the loader looks for", () => {
    expect(ShellSandbox.configFiles).toEqual([
      ...ConfigDiscovery.names,
      ...ConfigDiscovery.names.map((name) => `.opencode/${name}`),
    ])
  })
})

// These run against the fake process daemon, which records what it is asked to start and starts nothing, with the
// probe replaced: no test here runs sandbox-exec, so they pass on every platform.
const usable = Effect.provideService(ShellSandbox.Probe, () => Effect.succeed(undefined))
// The arguments the daemon was given: the profile, the -D parameters, then the shell and its own arguments.
const argsOf = Schema.decodeUnknownSync(Schema.Array(Schema.String))
const param = (args: readonly string[], name: string) =>
  args.find((item) => item.startsWith(`${name}=`))?.slice(name.length + 1)

describe("Shell.create with the sandbox", () => {
  it.live("runs a command its caller wants confined under sandbox-exec and keeps the status", () =>
    Effect.gen(function* () {
      const env = yield* daemonShells()
      const temp = (yield* tmpdirScoped()).path
      const project = realpathSync(env.directory)
      const home = realpathSync(Global.Path.home)
      yield* env
        .withShell(env.directory, (shell) =>
          Effect.gen(function* () {
            const info = yield* shell.create({
              shell: "/bin/sh",
              command: "echo hi",
              metadata: { sessionID: "ses_test" },
              sandbox: { tempRoots: [temp] },
            })
            const [request] = env.created()
            const args = argsOf(request?.args)
            expect(request?.program).toBe("/usr/bin/sandbox-exec")
            expect(args.slice(-3)).toEqual(["/bin/sh", "-c", "echo hi"])
            // The project, the caller's temp root, then the package caches under the home folder.
            expect(param(args, "WRITE_0")).toBe(project)
            expect(param(args, "WRITE_1")).toBe(realpathSync(temp))
            expect(param(args, `WRITE_${1 + ShellSandbox.caches.length}`)).toBe(path.join(home, "go/pkg/mod"))
            expect(param(args, `WRITE_${2 + ShellSandbox.caches.length}`)).toBeUndefined()
            expect(param(args, "GUARD_0")).toBe(path.join(project, "opencode.json"))
            // The app's own cache, which is inside one of the package caches above.
            expect(param(args, "SEAL_0")).toBe(path.join(home, path.relative(Global.Path.home, Global.Path.cache)))
            expect(param(args, "SEAL_1")).toBeUndefined()
            expect(param(args, "UNREADABLE_0")).toBe(path.join(home, ".ssh"))
            // After the credential folders, the app's own state folder, and nothing else.
            expect(param(args, `UNREADABLE_${ShellSandbox.secrets.length}`)).toBe(path.join(realpathSync(env.data), "state"))
            expect(param(args, `UNREADABLE_${1 + ShellSandbox.secrets.length}`)).toBeUndefined()
            expect(args[1]).not.toContain("network")
            // The shell stays the one the command runs in, and the status survives a restart with the metadata.
            expect(info.shell).toBe("/bin/sh")
            expect(info.metadata).toEqual({ sessionID: "ses_test", sandbox: { active: true, network: "on" } })
            expect(request?.metadata).toMatchObject({
              shell: "/bin/sh",
              metadata: { sandbox: { active: true, network: "on" } },
            })
            expect(env.spawned()).toBe(0)
          }),
        )
        .pipe(usable)
    }),
  )

  it.live("runs the command as before where the sandbox is unavailable, says why, and asks once", () =>
    Effect.gen(function* () {
      const env = yield* daemonShells()
      const asked: number[] = []
      yield* env
        .withShell(env.directory, (shell) =>
          Effect.gen(function* () {
            const first = yield* shell.create({ shell: "/bin/sh", command: "echo one", sandbox: { tempRoots: [] } })
            const second = yield* shell.create({ shell: "/bin/sh", command: "echo two", sandbox: { tempRoots: [] } })
            expect(env.created().map((request) => [request.program, request.args])).toEqual([
              ["/bin/sh", ["-c", "echo one"]],
              ["/bin/sh", ["-c", "echo two"]],
            ])
            expect(first.metadata).toEqual({ sandbox: { active: false, reason: "no sandbox in this test" } })
            expect(second.metadata).toEqual(first.metadata)
            expect(asked).toHaveLength(1)
          }),
        )
        .pipe(
          Effect.provideService(ShellSandbox.Probe, () =>
            Effect.sync(() => {
              asked.push(1)
              return "no sandbox in this test"
            }),
          ),
        )
    }),
  )

  it.live("leaves a command alone when its caller did not ask for the sandbox", () =>
    Effect.gen(function* () {
      const env = yield* daemonShells()
      yield* env
        .withShell(env.directory, (shell) =>
          Effect.gen(function* () {
            const info = yield* shell.create({ shell: "/bin/sh", command: "echo hi" })
            expect(env.created()[0]).toMatchObject({ program: "/bin/sh", args: ["-c", "echo hi"] })
            expect(info.metadata).toEqual({})
          }),
        )
        .pipe(Effect.provideService(ShellSandbox.Probe, () => Effect.die("the probe must not run")))
    }),
  )

  it.live("keeps variables named like credentials from a confined command, but not what a hook adds", () =>
    Effect.gen(function* () {
      const env = yield* daemonShells([
        new Document({
          type: "document",
          info: new Info({
            experimental: new ConfigExperimental.Info({
              sandbox: new ConfigSandbox.Info({ env_allow: ["OPENCODE_TEST_ALLOWED_TOKEN"] }),
            }),
          }),
        }),
      ])
      process.env.OPENCODE_TEST_SANDBOX_TOKEN = "inherited"
      process.env.OPENCODE_TEST_ALLOWED_TOKEN = "allowed"
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          delete process.env.OPENCODE_TEST_SANDBOX_TOKEN
          delete process.env.OPENCODE_TEST_ALLOWED_TOKEN
        }),
      )
      yield* env
        .withShell(env.directory, (shell) =>
          Effect.gen(function* () {
            yield* shell.create({ shell: "/bin/sh", command: "echo hi", sandbox: { tempRoots: [] } }, (invocation) =>
              Effect.sync(() => {
                // The hooks see the environment already without the inherited credentials.
                expect(invocation.env).not.toHaveProperty("OPENCODE_TEST_SANDBOX_TOKEN")
                invocation.env.OPENCODE_TEST_HOOK_TOKEN = "from a hook"
              }),
            )
            const [request] = env.created()
            expect(request?.env).not.toHaveProperty("OPENCODE_TEST_SANDBOX_TOKEN")
            expect(request?.env).toMatchObject({
              OPENCODE_TEST_ALLOWED_TOKEN: "allowed",
              OPENCODE_TEST_HOOK_TOKEN: "from a hook",
              PATH: process.env.PATH,
              HOME: process.env.HOME,
              TERM: "xterm-256color",
            })
          }),
        )
        .pipe(usable)
    }),
  )

  it.live("leaves the environment alone when the command is not confined", () =>
    Effect.gen(function* () {
      const env = yield* daemonShells()
      process.env.OPENCODE_TEST_SANDBOX_TOKEN = "inherited"
      yield* Effect.addFinalizer(() => Effect.sync(() => delete process.env.OPENCODE_TEST_SANDBOX_TOKEN))
      yield* env
        .withShell(env.directory, (shell) =>
          Effect.gen(function* () {
            yield* shell.create({ shell: "/bin/sh", command: "echo one", sandbox: { tempRoots: [] } })
            yield* shell.create({ shell: "/bin/sh", command: "echo two" })
            expect(env.created().map((request) => request.env)).toEqual([
              expect.objectContaining({ OPENCODE_TEST_SANDBOX_TOKEN: "inherited" }),
              expect.objectContaining({ OPENCODE_TEST_SANDBOX_TOKEN: "inherited" }),
            ])
          }),
        )
        .pipe(Effect.provideService(ShellSandbox.Probe, () => Effect.succeed("no sandbox in this test")))
    }),
  )

  it.live("adds the settings to the built-in limits", () =>
    Effect.gen(function* () {
      const env = yield* daemonShells([
        new Document({
          type: "document",
          info: new Info({
            experimental: new ConfigExperimental.Info({
              sandbox: new ConfigSandbox.Info({ network: "off", write: ["~/.gradle", "out"], deny_read: ["~/.kube"] }),
            }),
          }),
        }),
      ])
      const project = realpathSync(env.directory)
      const home = realpathSync(Global.Path.home)
      yield* env
        .withShell(env.directory, (shell) =>
          Effect.gen(function* () {
            const info = yield* shell.create({ shell: "/bin/sh", command: "echo hi", sandbox: { tempRoots: [] } })
            const args = argsOf(env.created()[0]?.args)
            expect(param(args, `WRITE_${1 + ShellSandbox.caches.length}`)).toBe(path.join(home, ".gradle"))
            expect(param(args, `WRITE_${2 + ShellSandbox.caches.length}`)).toBe(path.join(project, "out"))
            expect(param(args, `UNREADABLE_${ShellSandbox.secrets.length}`)).toBe(path.join(home, ".kube"))
            expect(args[1]).toContain("(deny network*)")
            expect(info.metadata).toEqual({ sandbox: { active: true, network: "off" } })
          }),
        )
        .pipe(usable)
    }),
  )

  it.live("keeps the files at the top of the app's data folder unreadable, and leaves its folders to the command", () =>
    Effect.gen(function* () {
      const env = yield* daemonShells()
      const data = realpathSync(env.data)
      writeFileSync(path.join(data, "opencode.db"), "")
      writeFileSync(path.join(data, "opencode.db-wal"), "")
      mkdirSync(path.join(data, "worktree"))
      yield* env
        .withShell(env.directory, (shell) =>
          Effect.gen(function* () {
            yield* shell.create({ shell: "/bin/sh", command: "echo hi", sandbox: { tempRoots: [] } })
            const unreadable = argsOf(env.created()[0]?.args).flatMap((item) =>
              item.startsWith("UNREADABLE_") ? [item.slice(item.indexOf("=") + 1)] : [],
            )
            // After the credential folders: the two files, none of the folders beside them, then the state folder.
            expect(unreadable.slice(ShellSandbox.secrets.length).toSorted()).toEqual([
              path.join(data, "opencode.db"),
              path.join(data, "opencode.db-wal"),
              path.join(data, "state"),
            ])
          }),
        )
        .pipe(usable)
    }),
  )
})
