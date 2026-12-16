import { describe, expect, test } from "bun:test"
import { ConfigDiscovery } from "@opencode/core/config/discovery"
import { ShellSandbox } from "@opencode/core/shell/sandbox"

const policy: ShellSandbox.Policy = {
  writable: ["/work/project", "/private/tmp"],
  guarded: ["/work/project/opencode.json"],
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
        "(deny file-write*)",
        "(allow file-write*",
        '  (subpath (param "WRITE_0"))',
        '  (subpath (param "WRITE_1"))',
        '  (literal "/dev/null")',
        '  (literal "/dev/zero")',
        '  (literal "/dev/dtracehelper")',
        '  (regex #"^/dev/tty")',
        '  (regex #"^/dev/fd/"))',
        "(deny file-write*",
        '  (literal (param "GUARD_0"))',
        ")",
        "(deny file-read* file-write*",
        '  (subpath (param "UNREADABLE_0"))',
        ")",
        "(deny network*)",
        '(allow network* (local ip "localhost:*") (remote ip "localhost:*"))',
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
    const profile = ShellSandbox.wrap({ ...policy, guarded: [], unreadable: [] }, "/bin/sh", []).args[1]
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
      "/work/opencode.json",
      "/work/opencode.jsonc",
      "/work/.opencode/opencode.json",
      "/work/.opencode/opencode.jsonc",
      "/opencode.json",
      "/opencode.jsonc",
      "/.opencode/opencode.json",
      "/.opencode/opencode.jsonc",
    ])
  })

  test("covers every config file name the loader looks for", () => {
    expect(ShellSandbox.configFiles).toEqual([
      ...ConfigDiscovery.names,
      ...ConfigDiscovery.names.map((name) => `.opencode/${name}`),
    ])
  })
})
