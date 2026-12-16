export * as ShellSandbox from "./sandbox.js"

// Seatbelt matches real paths: every path has its symlinks resolved and no trailing slash.
export type Policy = {
  readonly project: string
  readonly tempRoots: readonly string[]
}

/** The macOS command that runs `shell` with `args` under Seatbelt, where only the policy's paths can be written. */
export function wrap(policy: Policy, shell: string, args: readonly string[]) {
  // Paths are passed as -D parameters, never pasted into the profile text, so none needs escaping.
  const params = [
    { name: "PROJECT_DIR", path: policy.project },
    ...policy.tempRoots.map((root, index) => ({ name: `TEMP_ROOT_${index}`, path: root })),
  ]
  return {
    program: "/usr/bin/sandbox-exec",
    args: [
      "-p",
      [
        "(version 1)",
        "(allow default)",
        "(deny file-write*)",
        "(allow file-write*",
        ...params.map((param) => `  (subpath (param "${param.name}"))`),
        '  (literal "/dev/null")',
        '  (literal "/dev/zero")',
        '  (literal "/dev/dtracehelper")',
        '  (regex #"^/dev/tty")',
        '  (regex #"^/dev/fd/"))',
      ].join("\n"),
      ...params.flatMap((param) => ["-D", `${param.name}=${param.path}`]),
      shell,
      ...args,
    ],
  }
}
