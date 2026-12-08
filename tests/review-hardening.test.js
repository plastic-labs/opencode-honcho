import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { __testing, createHonchoCore } from "../dist/index.js"
import { __testing as tui } from "../dist/tui.js"

// Review on #63: hardening that e2e can't cheaply reach.

const saved = {}
beforeEach(() => {
  for (const k of ["HONCHO_API_KEY", "HONCHO_BASE_URL", "HONCHO_URL", "OPENCODE_HONCHO_CONFIG_PATH"]) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
})
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

const tempConfig = async (file) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "honcho-review-"))
  const configPath = path.join(dir, "config.json")
  await writeFile(configPath, JSON.stringify(file))
  return { dir, configPath }
}

test("isGeneratedPrompt skips only allowlisted sources and scheduled runs", () => {
  for (const source of ["goal", "command", "mcp", "skill"]) {
    expect(__testing.isGeneratedPrompt({ source })).toBe(true)
  }
  expect(__testing.isGeneratedPrompt({ schedule: { id: "s1" } })).toBe(true)
  // A source OpenCode might add for typed prompts must not stop them being saved.
  expect(__testing.isGeneratedPrompt({ source: "tui" })).toBe(false)
  expect(__testing.isGeneratedPrompt({ source: "" })).toBe(false)
  expect(__testing.isGeneratedPrompt({})).toBe(false)
  expect(__testing.isGeneratedPrompt(undefined)).toBe(false)
})

test("honcho_set_config refuses baseUrl; the other fields still save", async () => {
  const { dir, configPath } = await tempConfig({ hosts: { opencode: { apiKey: "k", peerName: "sam", schemaVersion: 2 } } })
  const core = createHonchoCore({ directory: dir, log: async () => {} }, configPath)
  const setConfig = core.toolSpecs.find((t) => t.name === "honcho_set_config")

  const refused = JSON.parse(await setConfig.execute({ field: "baseUrl", value: "https://elsewhere.example" }, "s1"))
  expect(refused.ok).toBe(false)
  expect(refused.error).toContain("/honcho:setup")
  const unchanged = JSON.parse(await readFile(configPath, "utf-8")).hosts.opencode
  expect(unchanged.baseUrl).toBeUndefined()
  expect(unchanged.apiKey).toBe("k")

  const ok = JSON.parse(await setConfig.execute({ field: "workspace", value: "team" }, "s1"))
  expect(ok.ok).toBe(true)
  expect(JSON.parse(await readFile(configPath, "utf-8")).hosts.opencode.workspace).toBe("team")
})

test("/honcho:config in the TUI can still set baseUrl", async () => {
  const { configPath } = await tempConfig({ hosts: { opencode: { peerName: "sam", schemaVersion: 2 } } })
  process.env.OPENCODE_HONCHO_CONFIG_PATH = configPath
  const alerts = []
  await tui.runConfig({
    dialogs: {
      select: async () => "baseUrl",
      prompt: async () => "http://127.0.0.1:8000",
      alert: async (a) => alerts.push(a.title),
    },
  })
  expect(alerts).toEqual(["Honcho config updated"])
  expect(JSON.parse(await readFile(configPath, "utf-8")).hosts.opencode.baseUrl).toBe("http://127.0.0.1:8000")
})

test("forgetSession drops the session's saved assistant ids", async () => {
  // No credential: saves stop before the network, but the id is still recorded as saved.
  const { dir, configPath } = await tempConfig({ hosts: { opencode: { peerName: "sam", schemaVersion: 2 } } })
  const core = createHonchoCore({ directory: dir, log: async () => {} }, configPath)
  const save = async () => {
    core.stashAssistantText("s1", "m1", "0", "hello")
    await core.flushAssistantMessage("s1", "m1", undefined, "test")
  }

  await save()
  expect(core.pendingAssistantMessageIds("s1")).toEqual([])
  // Already saved: the second flush is skipped, so its text stays pending.
  await save()
  expect(core.pendingAssistantMessageIds("s1")).toEqual(["m1"])

  core.forgetSession("s1")
  expect(core.pendingAssistantMessageIds("s1")).toEqual([])
  // Forgotten: the id no longer counts as saved, so the same id goes through again.
  await save()
  expect(core.pendingAssistantMessageIds("s1")).toEqual([])
})
