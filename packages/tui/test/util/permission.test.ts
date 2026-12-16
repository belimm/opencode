import { expect, test } from "bun:test"
import { permissionPresentation } from "../../src/util/permission"

test("preserves permission roots and self-contained metadata", () => {
  expect(permissionPresentation({ action: "external_directory", resources: ["/*"] }).title).toBe(
    "Access external directory /",
  )
  expect(permissionPresentation({ action: "external_directory", resources: ["C:/*"] }).title).toBe(
    "Access external directory C:/",
  )
  expect(
    permissionPresentation({ action: "webfetch", resources: [], metadata: { url: "https://example.com" } }),
  ).toMatchObject({
    title: "WebFetch https://example.com",
    lines: ["URL: https://example.com"],
  })
  expect(permissionPresentation({ action: "websearch", resources: [], metadata: { query: "releases" } })).toMatchObject(
    {
      title: 'Web Search "releases"',
      lines: ["Query: releases"],
    },
  )
  expect(
    permissionPresentation({
      action: "artifact_publish",
      resources: ["console:opencode.ai:org_1:private"],
      metadata: {
        title: "Report",
        provider: "console",
        destination: "console:opencode.ai:org_1",
        visibility: "private",
      },
    }),
  ).toMatchObject({ title: 'Publish "Report" to console:opencode.ai:org_1 (private)', lines: [] })
})

test("shows the command and the reason for a run outside the sandbox", () => {
  expect(
    permissionPresentation({
      action: "shell_unsandboxed",
      resources: ["brew install jq"],
      metadata: { required: true, command: "brew install jq", reason: "Homebrew writes outside the project" },
      // The call's own input is not what is being approved: a Code Mode script has no command of its own.
      input: { code: "await tools.shell({ command: 'brew install jq', unsandboxed: true })" },
    }),
  ).toEqual({
    icon: "#",
    title: "Run outside the sandbox",
    lines: ["$ brew install jq", "Reason: Homebrew writes outside the project"],
  })
  expect(permissionPresentation({ action: "shell_unsandboxed", resources: ["make install"] }).lines).toEqual([
    "$ make install",
  ])
})
