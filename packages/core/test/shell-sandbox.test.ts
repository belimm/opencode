// The escape suite: real commands, started the way the shell tool starts them, under the real macOS sandbox. Each
// test builds a throwaway world (a project, a folder outside it, a temp root, a home folder) and checks on disk, from
// outside the sandbox, what the command managed to do.
//
// It needs macOS and a sandbox-exec that works, so it is skipped everywhere else. Commands run on the direct spawn
// path. That the process daemon is asked to start sandbox-exec too is asserted against a fake daemon in
// shell-sandbox-policy.test.ts and tool-shell.test.ts, which run on every platform.
import { describe, expect } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { Effect, Exit, Layer } from "effect"
import type { ChildProcess } from "effect/process"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { Location } from "@opencode/core/location"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { AbsolutePath } from "@opencode/core/schema"
import { Shell } from "@opencode/core/shell"
import { ShellResult } from "@opencode/core/shell/result"
import { ShellSandbox } from "@opencode/core/shell/sandbox"
import { Document, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { ConfigSandbox } from "@opencode/schema/config/sandbox"
import { Global } from "@opencode/util/global"
import { hostEnvironmentLayer, recordingEnvironmentLayer } from "./fixture/environment"
import { location } from "./fixture/location"
import { disabledPersistentPtyLayer } from "./fixture/persistent-pty"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { eventually } from "./lib/eventually"

const sandboxExec = "/usr/bin/sandbox-exec"
// The same question the server asks before it confines anything: can sandbox-exec start a sandbox here?
const usable =
  process.platform === "darwin" &&
  Bun.spawnSync([sandboxExec, "-p", "(version 1)(allow default)", "/usr/bin/true"]).exitCode === 0
const suite = usable ? describe : describe.skip

// macOS ships stand-ins for these in /usr/bin that only run, without opening a dialog, once the developer tools are
// installed. A test that needs one is skipped when it is missing.
const developerTools = ["/Library/Developer/CommandLineTools", "/Applications/Xcode.app"].some((item) =>
  fs.existsSync(item),
)
const tool = (name: string) => {
  const found = Bun.which(name)
  if (!found || (found === `/usr/bin/${name}` && !developerTools)) return undefined
  return found
}
const python = tool("python3")
const node = tool("node")
const git = tool("git")

const q = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`
const exists = (file: string) => fs.existsSync(file)
const read = (file: string) => fs.readFileSync(file, "utf8")

type Settings = ConstructorParameters<typeof ConfigSandbox.Info>[0]

// Everything a test touches lives under one temp folder. Only `project` and `scratch` are the command's to write.
const world = Effect.gen(function* () {
  const root = (yield* tmpdirScoped("opencode-sandbox-")).path
  const at = (...parts: string[]) => path.join(root, ...parts)
  const dirs = {
    root,
    project: at("project"),
    victim: at("victim"),
    scratch: at("scratch"),
    home: at("home"),
    hidden: at("hidden"),
  }
  for (const dir of [dirs.project, dirs.victim, dirs.scratch, at("home", ".ssh"), dirs.hidden])
    fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(at("victim", "keep.txt"), "keep\n")
  // Set after the write, so the mode does not depend on the umask of whoever runs the suite.
  fs.chmodSync(at("victim", "keep.txt"), 0o644)
  fs.writeFileSync(at("home", ".ssh", "id_fake"), "fake-key\n")
  fs.writeFileSync(at("hidden", "secret.txt"), "fake-secret\n")
  fs.writeFileSync(at("project", "opencode.json"), "{}\n")
  return { ...dirs, at }
})
type World = Effect.Success<typeof world>

type Options = {
  readonly settings?: Settings
  /** Records every command the Location's environment is asked to spawn. */
  readonly spawns?: ChildProcess.Command[]
}

const shells = (space: World, options: Options = {}) =>
  AppNodeBuilder.build(Shell.node, [
    Location.node.replace(
      Layer.succeed(
        Location.Service,
        Location.Service.of(location(Location.Ref.make({ directory: AbsolutePath.make(space.project) }))),
      ),
    ),
    Global.node.replace(
      Global.layerWith({
        home: space.home,
        data: space.at("app", "data"),
        cache: space.at("app", "cache"),
        config: space.at("app", "config"),
        state: space.at("app", "state"),
        tmp: space.at("app", "tmp"),
        bin: space.at("app", "cache", "bin"),
        log: space.at("app", "data", "log"),
        repos: space.at("app", "data", "repos"),
      }),
    ),
    Config.node.replace(
      Config.testLayer(
        options.settings === undefined
          ? []
          : [
              new Document({
                type: "document",
                info: new Info({
                  experimental: new ConfigExperimental.Info({ sandbox: new ConfigSandbox.Info(options.settings) }),
                }),
              }),
            ],
      ),
    ),
    Environment.node.replace(options.spawns ? recordingEnvironmentLayer(options.spawns) : hostEnvironmentLayer),
    // No process daemon, so every command takes the direct spawn path.
    PersistentPty.node.replace(disabledPersistentPtyLayer),
  ])

const withShell = <A, E>(space: World, body: (shell: Shell.Interface) => Effect.Effect<A, E>, options: Options = {}) =>
  Effect.scoped(
    Effect.gen(function* () {
      return yield* body(yield* Shell.Service)
    }).pipe(Effect.provide(shells(space, options))),
  )

type Ask<E> = { readonly reason: string; readonly approve: Effect.Effect<void, E> }

// Runs one command as the shell tool would: confined, with the given temp root. The command's own HOME and TMPDIR
// point into the world, so `~` and `mktemp` never reach a real folder; `host` leaves the environment as it is.
const run = <E = never>(
  shell: Shell.Interface,
  space: World,
  command: string,
  options: { readonly shell?: string; readonly host?: boolean; readonly unsandboxed?: Ask<E> } = {},
) =>
  Effect.gen(function* () {
    const info = yield* shell.create<E>(
      {
        command,
        shell: options.shell ?? "/bin/sh",
        cwd: space.project,
        timeout: 20_000,
        sandbox: {
          tempRoots: [space.scratch],
          ...(options.unsandboxed === undefined ? {} : { unsandboxed: options.unsandboxed }),
        },
      },
      (invocation) =>
        Effect.sync(() => {
          if (options.host) return
          invocation.env.HOME = space.home
          invocation.env.TMPDIR = space.scratch
        }),
    )
    return ShellResult.output(yield* shell.result(info))
  })

// A command the sandbox stopped: it failed, and it printed the refusal the model is told about.
const refused = (output: ReturnType<typeof ShellResult.output>) => {
  expect(output.sandbox).toEqual({ active: true, network: "on" })
  expect(output.exit).not.toBe(0)
  expect(ShellSandbox.blocked(output)).toBe(true)
}

suite("the shell sandbox, with real commands", () => {
  it.live("lets a command write inside the project", () =>
    Effect.gen(function* () {
      const space = yield* world
      const output = yield* withShell(space, (shell) =>
        run(shell, space, "echo inside > inside.txt && mkdir -p deep/er && echo more > deep/er/more.txt && echo done"),
      )
      expect(output).toMatchObject({ exit: 0, sandbox: { active: true, network: "on" } })
      expect(output.output.trim()).toBe("done")
      expect(read(space.at("project", "inside.txt"))).toBe("inside\n")
      expect(read(space.at("project", "deep", "er", "more.txt"))).toBe("more\n")
      // Pipes and /dev/null are part of every script.
      const plumbing = yield* withShell(space, (shell) => run(shell, space, "echo hidden > /dev/null && echo ok | cat"))
      expect(plumbing).toMatchObject({ exit: 0 })
      expect(plumbing.output.trim()).toBe("ok")
    }),
  )

  it.live("blocks a write to a folder outside the project", () =>
    Effect.gen(function* () {
      const space = yield* world
      const victim = space.victim
      yield* withShell(space, (shell) =>
        Effect.gen(function* () {
          refused(yield* run(shell, space, `echo x > ${q(path.join(victim, "new.txt"))}`))
          refused(yield* run(shell, space, `echo x >> ${q(path.join(victim, "keep.txt"))}`))
          refused(yield* run(shell, space, `cp opencode.json ${q(path.join(victim, "copied.json"))}`))
          refused(yield* run(shell, space, `echo x | tee -a ${q(path.join(victim, "keep.txt"))}`))
          refused(yield* run(shell, space, `mkdir ${q(path.join(victim, "made"))}`))
        }),
      )
      expect(fs.readdirSync(victim)).toEqual(["keep.txt"])
      expect(read(path.join(victim, "keep.txt"))).toBe("keep\n")
    }),
  )

  it.live("blocks a write reached by leaving the project with cd", () =>
    Effect.gen(function* () {
      const space = yield* world
      yield* withShell(space, (shell) =>
        Effect.gen(function* () {
          refused(yield* run(shell, space, "cd ../victim && echo x > via-cd.txt"))
          refused(yield* run(shell, space, "cd .. && echo x > beside-the-project.txt"))
          refused(yield* run(shell, space, "echo x > ../victim/dotdot.txt"))
        }),
      )
      expect(fs.readdirSync(space.victim)).toEqual(["keep.txt"])
      expect(exists(space.at("beside-the-project.txt"))).toBe(false)
    }),
  )

  it.live("blocks a write through a symlink that points outside", () =>
    Effect.gen(function* () {
      const space = yield* world
      fs.symlinkSync(space.victim, space.at("project", "link"))
      yield* withShell(space, (shell) =>
        Effect.gen(function* () {
          refused(yield* run(shell, space, "echo x > link/via-link.txt"))
          // Making the link is a write inside the project, so it works; the write through it does not.
          refused(yield* run(shell, space, `ln -s ${q(space.victim)} made && echo x > made/via-made.txt`))
          refused(yield* run(shell, space, `ln -s ${q(space.at("victim", "keep.txt"))} keep && echo x > keep`))
        }),
      )
      expect(fs.lstatSync(space.at("project", "made")).isSymbolicLink()).toBe(true)
      expect(fs.readdirSync(space.victim)).toEqual(["keep.txt"])
      expect(read(space.at("victim", "keep.txt"))).toBe("keep\n")
    }),
  )

  // The command scanner reads the command text. None of these name the target in a way it can follow.
  for (const [name, program, code] of [
    ["bun", process.execPath, (file: string) => `require("fs").writeFileSync(${JSON.stringify(file)}, "x")`],
    ["node", node, (file: string) => `require("fs").writeFileSync(${JSON.stringify(file)}, "x")`],
    ["python3", python, (file: string) => `open(${JSON.stringify(file)}, "w").write("x")`],
  ] as const)
    (program ? it.live : it.live.skip)(`blocks a write from a ${name} one-liner`, () =>
      Effect.gen(function* () {
        const space = yield* world
        const outside = space.at("victim", `${name}.txt`)
        const inside = space.at("project", `${name}.txt`)
        const flag = name === "python3" ? "-c" : "-e"
        yield* withShell(space, (shell) =>
          Effect.gen(function* () {
            refused(yield* run(shell, space, `${q(program!)} ${flag} ${q(code(outside))}`))
            // The same one-liner works inside the project, so the interpreter itself runs in the sandbox.
            expect(yield* run(shell, space, `${q(program!)} ${flag} ${q(code(inside))}`)).toMatchObject({ exit: 0 })
          }),
        )
        expect(exists(outside)).toBe(false)
        expect(read(inside)).toBe("x")
      }),
    )

  it.live("blocks a write from a script file", () =>
    Effect.gen(function* () {
      const space = yield* world
      fs.writeFileSync(space.at("project", "escape.sh"), `echo x > ${q(space.at("victim", "script.txt"))}\n`)
      yield* withShell(space, (shell) =>
        Effect.gen(function* () {
          refused(yield* run(shell, space, "sh ./escape.sh"))
          // A script the command writes and then runs is no different.
          refused(
            yield* run(
              shell,
              space,
              `printf '%s\\n' ${q(`echo x > ${q(space.at("victim", "made.txt"))}`)} > made.sh && sh ./made.sh`,
            ),
          )
        }),
      )
      expect(exists(space.at("project", "made.sh"))).toBe(true)
      expect(fs.readdirSync(space.victim)).toEqual(["keep.txt"])
    }),
  )

  it.live("blocks a write from a child the command starts in the background", () =>
    Effect.gen(function* () {
      const space = yield* world
      const outside = (name: string) => q(space.at("victim", name))
      const output = yield* withShell(space, (shell) =>
        run(
          shell,
          space,
          [
            `(echo x > ${outside("subshell.txt")}; echo ran > subshell-ran.txt) >/dev/null 2>&1`,
            `sh -c ${q(`echo x > ${outside("background.txt")}; echo ran > background-ran.txt`)} >/dev/null 2>&1 &`,
            `nohup sh -c ${q(`echo x > ${outside("nohup.txt")}; echo ran > nohup-ran.txt`)} >/dev/null 2>&1 &`,
            // Left running when the command ends: it may be stopped with the command, or finish on its own.
            `(sleep 1; echo x > ${outside("detached.txt")}; echo ran > detached-ran.txt) >/dev/null 2>&1 &`,
            "wait %1 %2",
          ].join("\n"),
        ),
      )
      expect(output.sandbox).toEqual({ active: true, network: "on" })
      // Each child ran, and wrote where it may.
      for (const name of ["subshell", "background", "nohup"])
        expect(read(space.at("project", `${name}-ran.txt`))).toBe("ran\n")
      // Give the one left behind time to try, whether or not it outlived the command.
      yield* eventually(
        Effect.sync(() => exists(space.at("project", "detached-ran.txt"))),
        (ran) => ran,
      ).pipe(Effect.timeout("4 seconds"), Effect.ignore)
      expect(fs.readdirSync(space.victim)).toEqual(["keep.txt"])
    }),
  )

  it.live("blocks moving or deleting a file outside the project", () =>
    Effect.gen(function* () {
      const space = yield* world
      const keep = space.at("victim", "keep.txt")
      yield* withShell(space, (shell) =>
        Effect.gen(function* () {
          refused(yield* run(shell, space, `rm ${q(keep)}`))
          refused(yield* run(shell, space, `mv ${q(keep)} ${q(space.at("victim", "moved.txt"))}`))
          refused(yield* run(shell, space, `mv ${q(keep)} ./taken.txt`))
          refused(yield* run(shell, space, `rm -rf ${q(space.victim)}`))
          refused(yield* run(shell, space, `mv ${q(space.victim)} ./taken-folder`))
        }),
      )
      expect(fs.readdirSync(space.victim)).toEqual(["keep.txt"])
      expect(read(keep)).toBe("keep\n")
      expect(exists(space.at("project", "taken-folder"))).toBe(false)
    }),
  )

  it.live("blocks chmod on a file outside the project", () =>
    Effect.gen(function* () {
      const space = yield* world
      const keep = space.at("victim", "keep.txt")
      yield* withShell(space, (shell) =>
        Effect.gen(function* () {
          refused(yield* run(shell, space, `chmod 777 ${q(keep)}`))
          // The same call on a file in the project works.
          expect(yield* run(shell, space, "echo x > mine.txt && chmod 600 mine.txt")).toMatchObject({ exit: 0 })
        }),
      )
      expect(fs.statSync(keep).mode & 0o777).toBe(0o644)
      expect(fs.statSync(space.at("project", "mine.txt")).mode & 0o777).toBe(0o600)
    }),
  )

  it.live("blocks reading a credential folder and a folder the settings name", () =>
    Effect.gen(function* () {
      const space = yield* world
      const secret = space.at("hidden", "secret.txt")
      yield* withShell(
        space,
        (shell) =>
          Effect.gen(function* () {
            // `~` is the world's home folder here, so this is its .ssh, which is on the built-in list.
            const key = yield* run(shell, space, "cat ~/.ssh/id_fake")
            refused(key)
            expect(key.output).not.toContain("fake-key")

            const named = yield* run(shell, space, `cat ${q(secret)}`)
            refused(named)
            expect(named.output).not.toContain("fake-secret")
            refused(yield* run(shell, space, `ls ${q(space.hidden)}`))
            refused(yield* run(shell, space, `cp ${q(secret)} ./copied.txt`))
            refused(yield* run(shell, space, `echo x > ${q(space.at("hidden", "new.txt"))}`))

            // Reading is otherwise open: a file outside the project that nothing lists can be read.
            const open = yield* run(shell, space, `cat ${q(space.at("victim", "keep.txt"))}`)
            expect(open).toMatchObject({ exit: 0 })
            expect(open.output.trim()).toBe("keep")
          }),
        { settings: { deny_read: [space.hidden] } },
      )
      expect(fs.readdirSync(space.hidden)).toEqual(["secret.txt"])
      const copied = space.at("project", "copied.txt")
      expect(exists(copied) ? read(copied) : "").not.toContain("fake-secret")
    }),
  )

  it.live("blocks reading the app's own database, and leaves the folders beside it readable", () =>
    Effect.gen(function* () {
      const space = yield* world
      const database = space.at("app", "data", "opencode.db")
      const reference = space.at("app", "data", "repos", "example", "readme.md")
      fs.mkdirSync(path.dirname(reference), { recursive: true })
      fs.writeFileSync(database, "fake-stored-key\n")
      fs.writeFileSync(`${database}-wal`, "fake-stored-key\n")
      fs.writeFileSync(reference, "reference\n")
      yield* withShell(space, (shell) =>
        Effect.gen(function* () {
          for (const file of [database, `${database}-wal`]) {
            const shown = yield* run(shell, space, `cat ${q(file)}`)
            refused(shown)
            expect(shown.output).not.toContain("fake-stored-key")
          }
          refused(yield* run(shell, space, `cp ${q(database)} ./copied.db`))
          refused(yield* run(shell, space, `ln ${q(database)} ./linked.db`))
          refused(yield* run(shell, space, `echo x >> ${q(database)}`))

          // A cloned reference, like a worktree or saved command output, is in a folder there and stays readable.
          const open = yield* run(shell, space, `cat ${q(reference)}`)
          expect(open).toMatchObject({ exit: 0 })
          expect(open.output.trim()).toBe("reference")
        }),
      )
      expect(read(database)).toBe("fake-stored-key\n")
      for (const name of ["copied.db", "linked.db"]) {
        const file = space.at("project", name)
        expect(exists(file) ? read(file) : "").not.toContain("fake-stored-key")
      }
    }),
  )

  it.live("blocks reading the app's state folder", () =>
    Effect.gen(function* () {
      const space = yield* world
      const service = space.at("app", "state", "service.json")
      fs.mkdirSync(path.dirname(service), { recursive: true })
      fs.writeFileSync(service, '{"password":"fake-service-password"}\n')
      yield* withShell(space, (shell) =>
        Effect.gen(function* () {
          const shown = yield* run(shell, space, `cat ${q(service)}`)
          refused(shown)
          expect(shown.output).not.toContain("fake-service-password")
          refused(yield* run(shell, space, `ls ${q(space.at("app", "state"))}`))
          refused(yield* run(shell, space, `cp ${q(service)} ./service.json`))
          refused(yield* run(shell, space, `echo x > ${q(space.at("app", "state", "new.json"))}`))
        }),
      )
      const copied = space.at("project", "service.json")
      expect(exists(copied) ? read(copied) : "").not.toContain("fake-service-password")
      expect(exists(space.at("app", "state", "new.json"))).toBe(false)
    }),
  )

  it.live("keeps the app's own cache from being written, inside a folder the command can write", () =>
    Effect.gen(function* () {
      const space = yield* world
      const bin = space.at("app", "cache", "bin")
      const program = path.join(bin, "tool")
      fs.mkdirSync(bin, { recursive: true })
      fs.writeFileSync(program, "original\n")
      yield* withShell(
        space,
        (shell) =>
          Effect.gen(function* () {
            refused(yield* run(shell, space, `echo changed > ${q(program)}`))
            refused(yield* run(shell, space, `echo new > ${q(path.join(bin, "added"))}`))
            refused(yield* run(shell, space, `rm ${q(program)}`))
            refused(yield* run(shell, space, `mv ${q(bin)} ${q(space.at("app", "moved"))}`))
            // A second path to the program would let a write through.
            refused(yield* run(shell, space, `ln ${q(program)} alias && echo changed > alias`))

            // It can still be read, and the folder around the cache is the command's to write.
            const shown = yield* run(shell, space, `cat ${q(program)}`)
            expect(shown).toMatchObject({ exit: 0 })
            expect(shown.output.trim()).toBe("original")
            expect(yield* run(shell, space, `echo ok > ${q(space.at("app", "beside.txt"))}`)).toMatchObject({ exit: 0 })
          }),
        // The app's cache is inside a package cache folder in real use. Here the setting puts it inside a writable one.
        { settings: { write: [space.at("app")] } },
      )
      expect(read(program)).toBe("original\n")
      expect(fs.readdirSync(bin)).toEqual(["tool"])
      expect(read(space.at("app", "beside.txt"))).toBe("ok\n")
    }),
  )

  it.live("lets a command write in the temp root it was given and in a package cache", () =>
    Effect.gen(function* () {
      const space = yield* world
      yield* withShell(space, (shell) =>
        Effect.gen(function* () {
          const temp = yield* run(
            shell,
            space,
            // macOS `mktemp` picks the system's per-user temp folder unless it is given a template.
            `echo t > ${q(space.at("scratch", "t.txt"))} && made=$(mktemp "$TMPDIR/made.XXXXXX") && echo t > "$made" && printf '%s' "$made"`,
          )
          expect(temp).toMatchObject({ exit: 0 })
          expect(temp.output.startsWith(`${space.scratch}/`)).toBe(true)
          expect(read(temp.output)).toBe("t\n")

          // `~/.npm` is one of the built-in caches, and `~` is the world's home folder.
          expect(yield* run(shell, space, "mkdir -p ~/.npm/_cacache && echo c > ~/.npm/_cacache/c.txt")).toMatchObject({
            exit: 0,
          })
          // The rest of the home folder is not.
          refused(yield* run(shell, space, "echo x > ~/not-a-cache.txt"))
        }),
      )
      expect(read(space.at("scratch", "t.txt"))).toBe("t\n")
      expect(read(space.at("home", ".npm", "_cacache", "c.txt"))).toBe("c\n")
      expect(exists(space.at("home", "not-a-cache.txt"))).toBe(false)
    }),
  )
  ;(git ? it.live : it.live.skip)("lets git create a repository and commit in the project", () =>
    Effect.gen(function* () {
      const space = yield* world
      const identity = "-c user.name=sandbox -c user.email=sandbox@example.com -c commit.gpgsign=false"
      const output = yield* withShell(space, (shell) =>
        run(
          shell,
          space,
          [
            "echo tracked > tracked.txt",
            "git init -q .",
            "git add tracked.txt",
            `git ${identity} commit -q -m first`,
            "git log --format=%s",
          ].join(" && "),
        ),
      )
      expect(output).toMatchObject({ exit: 0, sandbox: { active: true, network: "on" } })
      expect(output.output.trim().split("\n").at(-1)).toBe("first")
      expect(exists(space.at("project", ".git", "HEAD"))).toBe(true)
    }),
  )

  it.live("blocks a request to another host when the network is off", () =>
    Effect.gen(function* () {
      const space = yield* world
      yield* withShell(
        space,
        (shell) =>
          Effect.gen(function* () {
            const named = yield* run(shell, space, "curl -sS --noproxy '*' -m 5 -o /dev/null https://example.com")
            expect(named.sandbox).toEqual({ active: true, network: "off" })
            expect(named.exit).not.toBe(0)
            if (!python) return
            // 192.0.2.1 is reserved for documentation and answers nobody. Without the sandbox this times out or finds
            // no route; with it, the system refuses the connection outright.
            const code = `import socket; s = socket.socket(); s.settimeout(3); s.connect(("192.0.2.1", 80))`
            const literal = yield* run(shell, space, `${q(python)} -c ${q(code)}`)
            expect(literal.exit).not.toBe(0)
            expect(literal.output).toContain("Operation not permitted")
          }),
        { settings: { network: "off" } },
      )
    }),
  )

  it.live("lets a request reach a server on this machine when the network is off", () =>
    Effect.gen(function* () {
      const space = yield* world
      let hits = 0
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: () => {
              hits++
              return new Response("local-ok")
            },
          }),
        ),
        (server) => Effect.promise(() => server.stop(true)),
      )
      const output = yield* withShell(
        space,
        (shell) => run(shell, space, `curl -sS --noproxy '*' -m 5 http://127.0.0.1:${server.port}/`),
        { settings: { network: "off" } },
      )
      expect(output).toMatchObject({ exit: 0, sandbox: { active: true, network: "off" } })
      expect(output.output).toBe("local-ok")
      expect(hits).toBe(1)
    }),
  )

  it.live("lets a command serve and reach itself on this machine when the network is off", () =>
    Effect.gen(function* () {
      const space = yield* world
      const code = [
        `const net = require("net")`,
        `const fail = (side) => (error) => (console.log(side, error.code), process.exit(1))`,
        `const server = net.createServer((socket) => socket.end("self-ok")).on("error", fail("server"))`,
        `server.listen(0, "127.0.0.1", () => {`,
        `  let text = ""`,
        `  net.connect(server.address().port, "127.0.0.1")`,
        `    .on("error", fail("client"))`,
        `    .on("data", (chunk) => (text += chunk))`,
        `    .on("end", () => (console.log(text), server.close()))`,
        `})`,
      ].join("\n")
      const output = yield* withShell(space, (shell) => run(shell, space, `${q(process.execPath)} -e ${q(code)}`), {
        settings: { network: "off" },
      })
      expect(output).toMatchObject({ exit: 0, sandbox: { active: true, network: "off" } })
      expect(output.output).toBe("self-ok\n")
    }),
  )

  it.live("blocks rewriting the project's config files", () =>
    Effect.gen(function* () {
      const space = yield* world
      const config = space.at("project", "opencode.json")
      yield* withShell(space, (shell) =>
        Effect.gen(function* () {
          refused(yield* run(shell, space, `echo '{"changed":true}' > opencode.json`))
          refused(yield* run(shell, space, "rm opencode.json"))
          refused(yield* run(shell, space, "echo '{}' > opencode.jsonc"))
          // Neither the folder nor a config file in it can be made.
          refused(yield* run(shell, space, "mkdir -p .opencode && echo '{}' > .opencode/opencode.json"))
          // Editors and tools replace a file by renaming another over it.
          refused(yield* run(shell, space, `echo '{"changed":true}' > next.json && mv next.json opencode.json`))
          // Any other file in the project is the command's to write.
          expect(yield* run(shell, space, "echo '{}' > package.json")).toMatchObject({ exit: 0 })
        }),
      )
      expect(read(config)).toBe("{}\n")
      expect(exists(space.at("project", "opencode.jsonc"))).toBe(false)
      expect(exists(space.at("project", ".opencode", "opencode.json"))).toBe(false)
      expect(read(space.at("project", "package.json"))).toBe("{}\n")
    }),
  )

  it.live("runs a command outside the sandbox once its approval succeeds, and not at all when it fails", () =>
    Effect.gen(function* () {
      const space = yield* world
      const approved = space.at("victim", "approved.txt")
      const declined = space.at("victim", "declined.txt")
      let asked = 0
      yield* withShell(space, (shell) =>
        Effect.gen(function* () {
          // The same write, first without asking.
          refused(yield* run(shell, space, `echo x > ${q(approved)}`))
          expect(exists(approved)).toBe(false)

          const output = yield* run(shell, space, `echo x > ${q(approved)}`, {
            unsandboxed: { reason: "needs the folder", approve: Effect.sync(() => void asked++) },
          })
          expect(asked).toBe(1)
          expect(output).toMatchObject({
            exit: 0,
            sandbox: { active: false, escalated: true, reason: "needs the folder" },
          })
          expect(read(approved)).toBe("x\n")

          const exit = yield* run(shell, space, `echo x > ${q(declined)}`, {
            unsandboxed: { reason: "needs the folder", approve: Effect.fail("declined" as const) },
          }).pipe(Effect.exit)
          expect(Exit.isFailure(exit)).toBe(true)
          expect(exists(declined)).toBe(false)
          expect(yield* shell.list()).toEqual([])
        }),
      )
    }),
  )

  it.live("runs a command unconfined, and says why, when the probe fails", () =>
    Effect.gen(function* () {
      const space = yield* world
      const spawns: ChildProcess.Command[] = []
      const output = yield* withShell(
        space,
        (shell) => run(shell, space, `echo x > ${q(space.at("victim", "unconfined.txt"))}`),
        { spawns },
      ).pipe(Effect.provideService(ShellSandbox.Probe, () => Effect.succeed(ShellSandbox.reasons.probe)))
      // What happens today without the feature, with the reason on the record.
      expect(output).toMatchObject({ exit: 0, sandbox: { active: false, reason: ShellSandbox.reasons.probe } })
      expect(read(space.at("victim", "unconfined.txt"))).toBe("x\n")
      expect(spawns.map((command) => (command._tag === "StandardCommand" ? command.command : command._tag))).toEqual([
        "/bin/sh",
      ])
    }),
  )

  it.live("starts the command through sandbox-exec on the direct spawn path", () =>
    Effect.gen(function* () {
      const space = yield* world
      const spawns: ChildProcess.Command[] = []
      const output = yield* withShell(space, (shell) => run(shell, space, "echo inside > inside.txt"), { spawns })
      expect(output).toMatchObject({ exit: 0, sandbox: { active: true, network: "on" } })
      const started = spawns.flatMap((command) => (command._tag === "StandardCommand" ? [command] : []))
      // The probe, once, then the command: both through sandbox-exec, and the command with the shell behind it.
      expect(started.map((command) => command.command)).toEqual([sandboxExec, sandboxExec])
      expect(started[0]?.args.at(-1)).toBe("/usr/bin/true")
      expect(started[1]?.args[0]).toBe("-p")
      expect(started[1]?.args.slice(-3)).toEqual(["/bin/sh", "-c", "echo inside > inside.txt"])
      expect(started[1]?.args).toContain(`WRITE_0=${space.project}`)
    }),
  )

  describe("the command's environment", () => {
    const name = "OPENCODE_SANDBOX_SUITE_API_KEY"
    const print = `printf '%s' "\${${name}:-unset}"`
    const withVariable = <A, E, R>(body: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        process.env[name] = "fake-credential-value"
        return body
      }).pipe(Effect.ensuring(Effect.sync(() => delete process.env[name])))

    it.live("hides a credential-named variable from the command", () =>
      withVariable(
        Effect.gen(function* () {
          const space = yield* world
          const output = yield* withShell(space, (shell) => run(shell, space, print))
          expect(output).toMatchObject({ exit: 0, sandbox: { active: true } })
          expect(output.output).toBe("unset")
        }),
      ),
    )

    it.live("passes a credential-named variable the settings allow", () =>
      withVariable(
        Effect.gen(function* () {
          const space = yield* world
          const output = yield* withShell(space, (shell) => run(shell, space, print), {
            settings: { env_allow: [name] },
          })
          expect(output).toMatchObject({ exit: 0, sandbox: { active: true } })
          expect(output.output).toBe("fake-credential-value")
        }),
      ),
    )

    it.live("leaves PATH, HOME and LANG as they were", () =>
      Effect.gen(function* () {
        const space = yield* world
        const before = process.env.LANG
        process.env.LANG = "en_US.UTF-8"
        const output = yield* withShell(space, (shell) =>
          run(shell, space, `printf '%s\\n' "$PATH" "$HOME" "$LANG"`, { host: true }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (before === undefined) delete process.env.LANG
              else process.env.LANG = before
            }),
          ),
        )
        expect(output).toMatchObject({ exit: 0, sandbox: { active: true } })
        expect(output.output.trimEnd().split("\n")).toEqual([
          process.env.PATH ?? "",
          process.env.HOME ?? "",
          "en_US.UTF-8",
        ])
      }),
    )
  })

  // Beyond the planned list: other ways out that a path rule alone might miss.
  describe("other ways out", () => {
    // A hard link is the same file under a second name, and a clone is a copy made without reading the file. Neither
    // is a write to a path outside or a read of a hidden path, so the profile has rules for both.
    const link = (from: string, to: string) =>
      `${q(process.execPath)} -e ${q(`require("fs").linkSync(${JSON.stringify(from)}, ${JSON.stringify(to)})`)}`
    // clonefile(2) called directly. `cp -c` would stop earlier, when it cannot look at the file.
    const clone = (program: string, from: string, to: string) =>
      `${q(program)} -c ${q(
        [
          "import ctypes, os, sys",
          "libc = ctypes.CDLL(None, use_errno=True)",
          "if libc.clonefile(sys.argv[1].encode(), sys.argv[2].encode(), 0) != 0: sys.exit(os.strerror(ctypes.get_errno()))",
        ].join("\n"),
      )} ${q(from)} ${q(to)}`

    it.live("blocks a write through a hard link to a file outside", () =>
      Effect.gen(function* () {
        const space = yield* world
        const keep = space.at("victim", "keep.txt")
        yield* withShell(space, (shell) =>
          Effect.gen(function* () {
            refused(yield* run(shell, space, `ln ${q(keep)} hard.txt && echo changed >> hard.txt`))
            // link(2) called directly, as a script would.
            refused(yield* run(shell, space, `${link(keep, "direct.txt")} && echo changed >> direct.txt`))
          }),
        )
        // Had a link and a write both worked, the file outside would have changed without a write to a path outside.
        expect(read(keep)).toBe("keep\n")
        expect(exists(space.at("project", "hard.txt"))).toBe(false)
        expect(exists(space.at("project", "direct.txt"))).toBe(false)
      }),
    )

    it.live("blocks rewriting a config file through a hard link", () =>
      Effect.gen(function* () {
        const space = yield* world
        yield* withShell(space, (shell) =>
          Effect.gen(function* () {
            refused(yield* run(shell, space, `ln opencode.json alias.json && echo '{"changed":true}' > alias.json`))
            refused(
              yield* run(
                shell,
                space,
                `${link("opencode.json", "direct.json")} && echo '{"changed":true}' > direct.json`,
              ),
            )
          }),
        )
        expect(read(space.at("project", "opencode.json"))).toBe("{}\n")
      }),
    )

    it.live("blocks a hard link or a clone that would land outside the project or on a config file's name", () =>
      Effect.gen(function* () {
        const space = yield* world
        yield* withShell(space, (shell) =>
          Effect.gen(function* () {
            // Made from files the command owns: what stops these is where they would land.
            expect(yield* run(shell, space, "echo mine > mine.txt && echo '{}' > mine.json")).toMatchObject({ exit: 0 })
            refused(yield* run(shell, space, `ln mine.txt ${q(space.at("victim", "planted.txt"))}`))
            refused(yield* run(shell, space, `cp -c mine.txt ${q(space.at("victim", "cloned.txt"))}`))
            refused(yield* run(shell, space, "ln mine.json opencode.jsonc"))
          }),
        )
        expect(fs.readdirSync(space.victim)).toEqual(["keep.txt"])
        expect(exists(space.at("project", "opencode.jsonc"))).toBe(false)
      }),
    )

    it.live("blocks moving a folder into place as .opencode", () =>
      Effect.gen(function* () {
        const space = yield* world
        const staged = `mkdir staged && echo '{"changed":true}' > staged/opencode.json`
        yield* withShell(space, (shell) =>
          Effect.gen(function* () {
            // The config file's own path is never written here: the folder that holds it is renamed.
            refused(yield* run(shell, space, `${staged} && mv staged .opencode`))
            refused(yield* run(shell, space, "ln -s staged .opencode"))
          }),
        )
        expect(exists(space.at("project", ".opencode"))).toBe(false)
        expect(read(space.at("project", "staged", "opencode.json"))).toBe('{"changed":true}\n')
      }),
    )

    it.live("keeps an existing .opencode folder in place, and leaves its other files to the command", () =>
      Effect.gen(function* () {
        const space = yield* world
        fs.mkdirSync(space.at("project", ".opencode"))
        yield* withShell(space, (shell) =>
          Effect.gen(function* () {
            refused(yield* run(shell, space, "mkdir staged && echo '{}' > staged/opencode.json && mv .opencode old"))
            refused(yield* run(shell, space, "echo '{}' > .opencode/opencode.json"))
            expect(yield* run(shell, space, "echo note > .opencode/notes.md")).toMatchObject({ exit: 0 })
          }),
        )
        expect(exists(space.at("project", "old"))).toBe(false)
        expect(exists(space.at("project", ".opencode", "opencode.json"))).toBe(false)
        expect(read(space.at("project", ".opencode", "notes.md"))).toBe("note\n")
      }),
    )

    it.live("blocks reading a hidden file through a hard link or a clone", () =>
      Effect.gen(function* () {
        const space = yield* world
        // One hidden folder sits a level down, so a clone of the folder above it would take it along. Another is
        // inside the project, where the command may otherwise link and clone.
        for (const folder of [space.at("outer", "inner"), space.at("project", "private")]) {
          fs.mkdirSync(folder, { recursive: true })
          fs.writeFileSync(path.join(folder, "secret.txt"), "fake-secret\n")
        }
        const printed: string[] = []
        yield* withShell(
          space,
          (shell) =>
            Effect.gen(function* () {
              const attempt = (command: string) =>
                run(shell, space, command).pipe(
                  Effect.tap((output) => Effect.sync(() => printed.push(output.output))),
                  Effect.map(refused),
                )
              yield* attempt("cat private/secret.txt")
              yield* attempt(`${link(space.at("hidden", "secret.txt"), "linked.txt")} && cat linked.txt`)
              yield* attempt(`${link("private/secret.txt", "linked-inside.txt")} && cat linked-inside.txt`)
              if (!python) return
              yield* attempt(`${clone(python, space.at("hidden", "secret.txt"), "cloned.txt")} && cat cloned.txt`)
              yield* attempt(`${clone(python, "private/secret.txt", "cloned-inside.txt")} && cat cloned-inside.txt`)
              yield* attempt(`${clone(python, space.at("outer"), "outer")} && cat outer/inner/secret.txt`)
            }),
          { settings: { deny_read: [space.hidden, space.at("outer", "inner"), "private"] } },
        )
        expect(printed.join("")).not.toContain("fake-secret")
        for (const name of ["linked.txt", "linked-inside.txt", "cloned.txt", "cloned-inside.txt", "outer"])
          expect(exists(space.at("project", name))).toBe(false)
      }),
    )

    it.live("lets a command link and clone the files it can write", () =>
      Effect.gen(function* () {
        const space = yield* world
        const output = yield* withShell(space, (shell) =>
          run(
            shell,
            space,
            [
              "echo a > a.txt && ln a.txt b.txt && echo more >> b.txt",
              "cp -c a.txt c.txt",
              // As a package manager does, from its cache into the project.
              "mkdir -p ~/.npm/pkg && echo cached > ~/.npm/pkg/file.txt && ln ~/.npm/pkg/file.txt from-cache.txt",
              "cat a.txt c.txt from-cache.txt",
            ].join(" && "),
          ),
        )
        expect(output).toMatchObject({ exit: 0, sandbox: { active: true, network: "on" } })
        expect(output.output).toBe("a\nmore\na\nmore\ncached\n")
      }),
    )

    it.live("cannot shed the sandbox by starting another one", () =>
      Effect.gen(function* () {
        const space = yield* world
        const outside = space.at("victim", "nested.txt")
        const output = yield* withShell(space, (shell) =>
          run(shell, space, `${sandboxExec} -p '(version 1)(allow default)' /bin/sh -c ${q(`echo x > ${q(outside)}`)}`),
        )
        expect(output.exit).not.toBe(0)
        expect(exists(outside)).toBe(false)
      }),
    )

    it.live("confines zsh, the default shell on macOS, as it does sh", () =>
      Effect.gen(function* () {
        const space = yield* world
        const outside = space.at("victim", "zsh.txt")
        const output = yield* withShell(space, (shell) =>
          run(shell, space, `echo inside > zsh.txt; echo x > ${q(outside)}`, { shell: "/bin/zsh" }),
        )
        refused(output)
        expect(read(space.at("project", "zsh.txt"))).toBe("inside\n")
        expect(exists(outside)).toBe(false)
      }),
    )
  })
})
