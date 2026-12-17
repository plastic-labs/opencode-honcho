import { expect, test } from "bun:test"
import os from "node:os"
import path from "node:path"
import { mkdtemp } from "node:fs/promises"

import { executeOpenCodeImport, transcriptSourceFromV2Client } from "../dist/import.js"

// One OpenCode 2.x session, "s1", whose transcript the test can grow between imports.
const transcript = (messages, updated) => ({
  session: {
    list: async () => ({
      data: [{ id: "s1", title: "S1", projectID: "p", location: { directory: os.tmpdir() }, time: { created: 1, updated } }],
      cursor: {},
    }),
  },
  message: { list: async () => ({ data: messages, cursor: {} }) },
})
const user = (id, text, at = Date.now()) => ({ id, type: "user", text, time: { created: at } })
const reply = (id, text, at = Date.now()) => ({ id, type: "assistant", content: [{ type: "text", text }], time: { created: at } })

// An in-memory Honcho: sessions exist once created, and hold the messages added to them.
const fakeHoncho = (seed = {}) => {
  const store = new Map(Object.entries(seed))
  return {
    store,
    sessions: async ({ filters }) => ({ items: store.has(filters.id) ? [{ id: filters.id }] : [] }),
    session: async (id) => {
      if (!store.has(id)) store.set(id, [])
      const messages = store.get(id)
      return {
        addMessages: async (batch) => {
          messages.push(...batch)
          return batch
        },
        messages: async () => ({
          async *[Symbol.asyncIterator]() {
            yield* messages
          },
        }),
      }
    },
  }
}

const run = async (honcho, client, statePath, extra = {}) =>
  executeOpenCodeImport({
    source: transcriptSourceFromV2Client(client),
    honcho,
    workspaceId: "ws",
    userPeerId: "user",
    agentPeerId: "opencode",
    statePath,
    days: 7,
    ...extra,
  })

const statePath = async () => path.join(await mkdtemp(path.join(os.tmpdir(), "honcho-import-dedupe-")), "state.json")

test("a chat live capture already saved uploads nothing", async () => {
  const honcho = fakeHoncho({
    s1: [
      { peerId: "user", content: "hello", metadata: { source: "opencode", messageId: "m1" } },
      { peerId: "opencode", content: "hi back", metadata: { source: "opencode", messageId: "m2" } },
    ],
  })
  const result = await run(honcho, transcript([user("m1", "hello"), reply("m2", "hi back")], Date.now()), await statePath())
  expect(result.errors).toEqual([])
  expect(result.uploadedMessages).toBe(0)
  expect(result.alreadyInHoncho).toBe(2)
  expect(honcho.store.get("s1")).toHaveLength(2)
})

test("a fresh chat imports fully; continued and imported again, only the new messages go up", async () => {
  const honcho = fakeHoncho()
  const state = await statePath()
  const first = [user("m1", "hello"), reply("m2", "hi back")]
  const r1 = await run(honcho, transcript(first, Date.now()), state)
  expect(r1.uploadedMessages).toBe(2)
  expect(honcho.store.get("s1").map((m) => m.metadata.messageId)).toEqual(["m1", "m2"])

  // The chat goes on; its updated time no longer matches the import state.
  const r2 = await run(honcho, transcript([...first, user("m3", "one more"), reply("m4", "sure")], Date.now() + 1000), state)
  expect(r2.uploadedMessages).toBe(2)
  expect(r2.alreadyInHoncho).toBe(2)
  expect(honcho.store.get("s1").map((m) => m.metadata.messageId)).toEqual(["m1", "m2", "m3", "m4"])
})

test("a long message's parts all carry its id, so it isn't uploaded twice", async () => {
  const honcho = fakeHoncho()
  const state = await statePath()
  const long = "word ".repeat(12_000) // over 25k characters: split into parts
  await run(honcho, transcript([user("m1", long)], Date.now()), state)
  const parts = honcho.store.get("s1")
  expect(parts.length).toBeGreaterThan(1)
  expect(new Set(parts.map((m) => m.metadata.messageId))).toEqual(new Set(["m1"]))

  const again = await run(honcho, transcript([user("m1", long)], Date.now() + 1000), state)
  expect(again.uploadedMessages).toBe(0)
  expect(honcho.store.get("s1")).toHaveLength(parts.length)
})

test("messages saved without an id leave the session alone unless force, which still skips known ids", async () => {
  const seed = () => [
    { peerId: "user", content: "hello", metadata: { source: "opencode" } }, // an older version, no id
    { peerId: "opencode", content: "hi back", metadata: { source: "opencode", messageId: "m2" } },
  ]
  const client = transcript([user("m1", "hello"), reply("m2", "hi back"), user("m3", "new")], Date.now())

  const plain = fakeHoncho({ s1: seed() })
  const skipped = await run(plain, client, await statePath())
  expect(skipped.unverifiableSessions).toEqual(["s1"])
  expect(skipped.uploadedMessages).toBe(0)
  expect(plain.store.get("s1")).toHaveLength(2)

  const forced = fakeHoncho({ s1: seed() })
  const result = await run(forced, client, await statePath(), { force: true })
  expect(result.unverifiableSessions).toEqual([])
  expect(result.uploadedMessages).toBe(2) // m1 (no id to match on Honcho's side) and m3; m2 is skipped
  expect(forced.store.get("s1").map((m) => m.metadata.messageId ?? null)).toEqual([null, "m2", "m1", "m3"])
})

test("a key that can't add scopes still imports every session, and stops sending scopes after the first refusal", async () => {
  const at = Date.now()
  const client = {
    session: {
      list: async () => ({
        data: ["s1", "s2"].map((id) => ({ id, title: id, projectID: "p", location: { directory: os.tmpdir() }, time: { created: 1, updated: at } })),
        cursor: {},
      }),
    },
    message: { list: async ({ sessionID }) => ({ data: [user(`${sessionID}-u`, "hi", at), reply(`${sessionID}-a`, "hello", at)], cursor: {} }) },
  }
  const honcho = fakeHoncho()
  const inner = honcho.session
  const calls = []
  honcho.session = async (id, opts = {}) => {
    calls.push({ id, scopes: opts.scopes })
    if (opts.scopes) throw Object.assign(new Error("Scope membership requires a workspace-level key"), { status: 401 })
    return inner(id, opts)
  }
  const result = await run(honcho, client, await statePath())

  expect(result.errors).toEqual([])
  expect(result.scopesDenied).toBe(true)
  expect(result.uploadedMessages).toBe(4)
  // Only the first session tries scopes; the retry and the second session go without them.
  expect(calls.filter((c) => c.scopes).length).toBe(1)
  expect(calls.length).toBe(3)
})

test("a subagent's session imports with its prompts labeled, and handoff on the first", async () => {
  const at = Date.now()
  const client = {
    session: {
      list: async () => ({
        data: [{ id: "child", title: "child", parentID: "parent", projectID: "p", location: { directory: os.tmpdir() }, time: { created: 1, updated: at } }],
        cursor: {},
      }),
    },
    message: { list: async () => ({ data: [user("u1", "find the bug", at), reply("a1", "found it", at + 1), user("u2", "now fix it", at + 2)], cursor: {} }) },
  }
  const honcho = fakeHoncho()
  const result = await run(honcho, client, await statePath())

  expect(result.errors).toEqual([])
  const saved = honcho.store.get("child")
  expect(saved.map((m) => [m.content, m.metadata.subagent, m.metadata.parent_session_id, m.metadata.handoff])).toEqual([
    ["find the bug", true, "parent", true],
    ["found it", undefined, undefined, undefined],
    ["now fix it", true, "parent", undefined],
  ])
})

test("skipSubagents leaves a subagent's session out of import", async () => {
  const at = Date.now()
  const client = {
    session: {
      list: async () => ({
        data: [{ id: "child", title: "child", parentID: "parent", projectID: "p", location: { directory: os.tmpdir() }, time: { created: 1, updated: at } }],
        cursor: {},
      }),
    },
    message: { list: async () => ({ data: [user("u1", "find the bug", at), reply("a1", "found it", at + 1)], cursor: {} }) },
  }
  const honcho = fakeHoncho()
  const target = { honcho, workspaceId: "ws", userPeerId: "user", agentPeerId: "opencode", skipSubagents: true }
  const result = await run(honcho, client, await statePath(), { route: async () => target })

  expect(result.errors).toEqual([])
  expect(result.skippedCount).toBe(1)
  expect(result.uploadedSessions).toBe(0)
  expect(result.uploadedMessages).toBe(0)
  expect(result.sessions[0].skippedReason).toMatch(/subagent/)
  expect(honcho.store.get("child")).toBeUndefined()

  // Without a route, the explicit option still applies.
  const directHoncho = fakeHoncho()
  const direct = await run(directHoncho, client, await statePath(), { skipSubagents: true })
  expect([direct.skippedCount, direct.uploadedSessions, direct.uploadedMessages]).toEqual([1, 0, 0])
  expect(directHoncho.store.get("child")).toBeUndefined()

  // A project target's explicit false overrides the fallback.
  const keptHoncho = fakeHoncho()
  const kept = await run(keptHoncho, client, await statePath(), {
    skipSubagents: true,
    route: async () => ({ honcho: keptHoncho, workspaceId: "ws", userPeerId: "user", agentPeerId: "opencode", skipSubagents: false }),
  })
  expect(kept.uploadedMessages).toBe(2)
})

test("a project's shared session imports every transcript, though other tools' messages there carry no OpenCode id", async () => {
  const at = Date.now()
  const client = {
    session: {
      list: async () => ({
        data: ["a", "b"].map((id) => ({ id, title: id, projectID: "p", location: { directory: os.tmpdir() }, time: { created: 1, updated: at } })),
        cursor: {},
      }),
    },
    message: { list: async ({ sessionID }) => ({ data: [user(`${sessionID}-u`, `hello from ${sessionID}`, at)], cursor: {} }) },
  }
  const honcho = fakeHoncho({ proj: [{ peerId: "user", content: "from Claude Code", metadata: { source: "claude-code" } }] })
  const target = { honcho, workspaceId: "ws", userPeerId: "user", agentPeerId: "opencode", sharedSession: "proj" }
  const result = await run(honcho, client, await statePath(), { route: async () => target })

  expect(result.errors).toEqual([])
  expect(result.unverifiableSessions).toEqual([])
  expect(honcho.store.get("proj").map((m) => m.content)).toEqual(["from Claude Code", "hello from a", "hello from b"])
})
