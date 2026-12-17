import { describe, expect, test } from "bun:test"
import { stringWidth } from "../../src/util/string-width"
import {
  canonicalToolName,
  executeCalls,
  finiteNumber,
  fitExecuteCallSummary,
  primitiveInputSummary,
  sandboxMarker,
  toolDisplayMetadata,
  webSearchProviderLabel,
} from "../../src/util/tool-display"

test("normalizes shared tool primitives", () => {
  expect(["bash", "task", "apply_patch", "plugin_tool"].map(canonicalToolName)).toEqual([
    "shell",
    "subagent",
    "patch",
    "plugin_tool",
  ])
  expect([finiteNumber(-1.5), finiteNumber(Number.NaN), finiteNumber("1")]).toEqual([-1.5, undefined, undefined])
  expect(primitiveInputSummary({ command: "pwd", count: 2, nested: {} })).toBe("[command=pwd, count=2]")
  expect(primitiveInputSummary({ path: "src/a.ts", line: 2 }, ["path"])).toBe("[line=2]")
})

describe("sandboxMarker", () => {
  test("says how a command was confined, or why it was not", () => {
    expect(sandboxMarker({ active: true, network: "on" })).toEqual({ label: "Sandboxed", warn: false })
    expect(sandboxMarker({ active: true, network: "off" })).toEqual({ label: "Sandboxed · no network", warn: false })
    expect(sandboxMarker({ active: false, escalated: true, reason: "needs the keychain" })).toEqual({
      label: "Outside sandbox · approved",
      warn: true,
    })
    expect(sandboxMarker({ active: false, reason: "the sandbox needs macOS" })).toEqual({
      label: "Not sandboxed · the sandbox needs macOS",
      warn: true,
    })
    expect(sandboxMarker({ active: false })).toEqual({ label: "Not sandboxed", warn: true })
  })

  test("marks nothing for a call without a record", () => {
    for (const value of [undefined, null, "on", {}, { active: "yes" }, [true]])
      expect(sandboxMarker(value)).toBeUndefined()
  })

  test("reaches a Code Mode row through the call's own metadata", () => {
    expect(
      executeCalls([
        { tool: "shell", status: "completed", input: { command: "ls" }, metadata: { sandbox: { active: true } } },
        { tool: "shell", status: "completed", input: { command: "ls" }, metadata: { exit: 0 } },
        { tool: "read", status: "completed", input: { path: "a.ts" } },
      ]),
    ).toEqual([
      { tool: "shell", status: "completed", input: { command: "ls" }, sandbox: { label: "Sandboxed", warn: false } },
      { tool: "shell", status: "completed", input: { command: "ls" } },
      { tool: "read", status: "completed", input: { path: "a.ts" } },
    ])
  })
})

describe("webSearchProviderLabel", () => {
  test("labels known providers", () => {
    expect(webSearchProviderLabel("parallel")).toBe("Web Search via Parallel")
    expect(webSearchProviderLabel("exa")).toBe("Web Search via Exa")
    expect(webSearchProviderLabel("firecrawl")).toBe("Web Search via Firecrawl")
    expect(webSearchProviderLabel("tavily")).toBe("Web Search via Tavily")
    expect(webSearchProviderLabel("opencode")).toBe("Web Search via OpenCode")
  })

  test("labels providers dynamically", () => {
    expect(webSearchProviderLabel("other")).toBe("Web Search via Other")
  })

  for (const [name, provider] of [
    ["undefined", undefined],
    ["null", null],
    ["an object", {}],
    ["an array", []],
    ["a number", 1],
    ["an empty string", ""],
  ] as const) {
    test(`uses the generic label for ${name}`, () => {
      expect(webSearchProviderLabel(provider)).toBe("Web Search")
    })
  }
})

describe("toolDisplayMetadata", () => {
  test("returns tool metadata for non-pending states", () => {
    const metadata = { provider: "parallel", numResults: 3 }

    expect(toolDisplayMetadata({ status: "running", metadata })).toBe(metadata)
    expect(toolDisplayMetadata({ status: "completed", metadata })).toBe(metadata)
    expect(toolDisplayMetadata({ status: "error", metadata })).toBe(metadata)
  })

  test("does not expose pending or malformed metadata", () => {
    expect(toolDisplayMetadata({ status: "streaming", metadata: { provider: "exa" } })).toEqual({})
    expect(toolDisplayMetadata({ status: "completed" })).toEqual({})
    expect(toolDisplayMetadata({ status: "completed", metadata: null })).toEqual({})
    expect(toolDisplayMetadata({ status: "completed", metadata: [] })).toEqual({})
    expect(toolDisplayMetadata(undefined)).toEqual({})
  })
})

describe("fitExecuteCallSummary", () => {
  const host = "https://raw.githubusercontent.com"
  const raw = `${host}/opencode-ai/opencode/v1.0.0/code/lib/cli/src/generate.ts`

  test.each([
    ["fits unchanged", { method: "GET", url: raw }, 120, `fetch [method=GET, url=${raw}]`],
    ["keeps host and final segment", { method: "GET", url: raw }, 71, `fetch [method=GET, url=${host}/…/generate.ts]`],
    ["keeps host when path segment does not fit", { method: "GET", url: raw }, 59, `fetch [method=GET, url=${host}/…]`],
    [
      "leaves non-HTTP schemes unchanged",
      { url: "ftp://files.example.com/a/b/c.tgz" },
      30,
      "fetch [url=ftp://files.example.com/a/b/c.tgz]",
    ],
    [
      "elides userinfo to keep the hostname",
      { url: "https://very-long-username:very-long-password@example.com/v1/items/report.json" },
      48,
      "fetch [url=https://…@example.com/…/report.json]",
    ],
    [
      "truncates competing sibling args before the hostname",
      { method: "POST", body: "x".repeat(80), url: raw },
      71,
      `fetch [method=POST, body=xxx…, url=${host}/…]`,
    ],
  ] as const)("%s", (_name, input, width, expected) => {
    expect(fitExecuteCallSummary({ tool: "fetch", status: "completed", input }, width)).toBe(expected)
  })

  test("respects terminal cell width for wide characters", () => {
    const actual = fitExecuteCallSummary(
      { tool: "fetch", status: "completed", input: { url: "https://例え.jp/ディレクトリ/サブ/ファイル.txt" } },
      34,
    )
    expect(actual).toBe("fetch [url=https://例え.jp/ディ…]")
    expect(stringWidth(actual)).toBeLessThanOrEqual(34)
  })
})
