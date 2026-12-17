import { expect, test } from "bun:test"
import { mkdtemp, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { createHonchoRuntimePlugin } from "../dist/index.js"

const userTurn = (sessionID, text, id) => ({
  input: { sessionID, model: { providerID: "anthropic", modelID: "claude" } },
  output: { parts: [{ type: "text", text }], message: { id, time: { created: Date.now() }, role: "user" } },
})

test("OpenCode 1.x learns missed sessions on its own and skips subagent capture", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "honcho-v1-"))
  const configPath = path.join(root, "config.json")
  const directory = await mkdtemp(path.join(root, "work-"))
  await writeFile(configPath, JSON.stringify({ hosts: { opencode: { apiKey: "test-key", peerName: "wire", skipSubagents: true } } }))

  const sessions = new Map([
    ["child", { id: "child", directory, parentID: "parent" }],
    ["late_child", { id: "late_child", directory, parentID: "parent" }],
    ["parent", { id: "parent", directory }],
  ])
  const pluginInput = {
    directory,
    worktree: directory,
    project: { worktree: directory },
    client: {
      app: { log: async () => ({}) },
      session: {
        get: async ({ path: { id } }) => {
          const info = sessions.get(id)
          if (!info) throw new Error("not found")
          return { data: info }
        },
      },
    },
  }

  const requests = []
  const realFetch = globalThis.fetch
  const realError = console.error
  const saved = { key: process.env.HONCHO_API_KEY, url: process.env.HONCHO_BASE_URL }
  delete process.env.HONCHO_API_KEY
  delete process.env.HONCHO_BASE_URL
  globalThis.fetch = async (url, init = {}) => {
    const { pathname } = new URL(String(url))
    const body = typeof init.body === "string" ? JSON.parse(init.body) : {}
    requests.push({ pathname, body })
    const payload = pathname.endsWith("/list")
      ? { items: [], total: 0, page: 1, size: 1, pages: 0 }
      : pathname.endsWith("/messages")
        ? body.messages.map((m, i) => ({ id: `m${i}`, content: m.content, peer_id: m.peer_id, session_id: "s", workspace_id: "w", metadata: {}, created_at: new Date(0).toISOString(), token_count: 1 }))
        : { id: body.id, metadata: {}, configuration: {}, created_at: new Date(0).toISOString(), is_active: true }
    return new Response(JSON.stringify(payload), { headers: { "content-type": "application/json" } })
  }
  console.error = () => {}
  try {
    const hooks = await createHonchoRuntimePlugin({ configPath })(pluginInput)

    // session.created was missed for this resumed child; chat.message looks up parentID before saving.
    const child = userTurn("child", "child prompt", "m_child_u")
    await hooks["chat.message"](child.input, child.output)
    expect(requests).toEqual([])
    expect(await hooks.tool.honcho_status.execute({}, { sessionID: "child" })).toBe("Honcho memory is disabled in subagent sessions.")
    expect(requests).toEqual([])

    // Assistant events on a child never seen by a hook also look the session up before capturing.
    await hooks.event({
      event: {
        type: "message.part.updated",
        properties: { part: { id: "p_late", messageID: "m_late", sessionID: "late_child", type: "text", text: "late child reply" } },
      },
    })
    await hooks.event({
      event: {
        type: "message.updated",
        properties: {
          info: {
            id: "m_late",
            sessionID: "late_child",
            role: "assistant",
            providerID: "anthropic",
            modelID: "claude",
            time: { created: Date.now(), completed: Date.now() },
          },
        },
      },
    })
    expect(requests).toEqual([])

    const parent = userTurn("parent", "parent prompt", "m_parent_u")
    await hooks["chat.message"](parent.input, parent.output)
    const messages = requests.filter((r) => r.pathname.endsWith("/messages")).flatMap((r) => r.body.messages)
    expect(messages.map((m) => m.content)).toEqual(["parent prompt"])
    expect(messages.map((m) => m.metadata)).toMatchObject([{ source: "opencode" }])
  } finally {
    globalThis.fetch = realFetch
    console.error = realError
    if (saved.key !== undefined) process.env.HONCHO_API_KEY = saved.key
    if (saved.url !== undefined) process.env.HONCHO_BASE_URL = saved.url
  }
})
