import { expect, test } from "bun:test"
import { mkdtemp, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { createHonchoCore } from "../dist/index.js"
import { __testing as tui } from "../dist/tui.js"

test("running out of credits, and the return, reach the TUI once each", async () => {
  let refused = true
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url)
      if (pathname.endsWith("/messages") && refused) {
        return Response.json({ detail: "Payment required: Insufficient credits. LINK" }, { status: 402 })
      }
      if (pathname.endsWith("/messages")) return Response.json([])
      if (pathname.endsWith("/list")) return Response.json({ items: [], total: 0, page: 1, size: 1, pages: 0 })
      return Response.json({ id: "x", is_active: true, workspace_id: "w", metadata: {}, configuration: {}, created_at: new Date().toISOString() })
    },
  })
  const dir = await mkdtemp(path.join(os.tmpdir(), "honcho-pause-"))
  const configPath = path.join(dir, "config.json")
  const baseUrl = `http://127.0.0.1:${server.port}`
  await writeFile(configPath, JSON.stringify({ hosts: { opencode: { schemaVersion: 2, apiKey: "k", peerName: "sam", baseUrl } } }))
  const settings = { configPath, peerName: "sam", aiPeer: "opencode", baseUrl, configured: true, auth: { source: "apiKey" }, warnings: [], legacyEnv: [] }

  const toasts = []
  const stop = tui.watchPause(configPath, (message) => toasts.push(message))
  const shown = async (count) => {
    for (let i = 0; i < 40 && toasts.length < count; i++) await Bun.sleep(100)
    return toasts
  }
  try {
    const core = createHonchoCore({ directory: dir, log: async () => {} }, configPath)
    const save = () => core.captureUserPrompt("s1", "hello", undefined, "chat.message")

    expect(await save()).toBe(false)
    expect(await save()).toBe(false)
    expect(await shown(1)).toEqual([expect.stringMatching(/Memory is paused.*Insufficient credits\. LINK/)])
    expect(tui.launchNotice(settings)).toBe(toasts[0])
    expect(tui.statusMessage(settings)).toContain(toasts[0])

    refused = false
    expect(await save()).toBe(true)
    expect((await shown(2))[1]).toContain("saving again")
    expect(tui.launchNotice(settings)).toBeUndefined()
  } finally {
    stop()
    server.stop(true)
  }
})
