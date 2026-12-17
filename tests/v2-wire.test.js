import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

// Loads dist/server.js and dist/tui.js the way each OpenCode generation does and drives the
// v2 `setup()` against a recording context. No Honcho traffic: config has no API key, so the
// core skips network work but still registers every hook and tool.

// A shared `subscribe` models one server-wide stream feeding several instances.
const fakeContext = ({ directory = process.cwd(), subscribe } = {}) => {
  const hooks = { session: [], tool: [], shell: [] }
  const tools = []
  const sessionInfo = new Map()
  const subscribers = []
  const hook = (bucket) => async (name, callback) => {
    bucket.push({ name, callback })
    return { dispose: async () => {} }
  }
  const ctx = {
    app: { name: "opencode", version: "2.0.16", channel: "latest" },
    location: { directory, project: { id: "prj", directory, canonical: directory } },
    options: {},
    event: {
      subscribe:
        subscribe ??
        (({ signal } = {}) => ({
          [Symbol.asyncIterator]() {
            return {
              next: () =>
                new Promise((resolve) => {
                  subscribers.push(resolve)
                  signal?.addEventListener("abort", () => resolve({ done: true }), { once: true })
                }),
            }
          },
        })),
    },
    session: {
      hook: hook(hooks.session),
      // OpenCode's session lookup: a top-level session in this location unless `sessionInfo`
      // says otherwise; an Error entry makes the lookup fail.
      get: async ({ sessionID }) => {
        const info = sessionInfo.get(sessionID) ?? { location: { directory }, parentID: null }
        if (info instanceof Error) throw info
        return info
      },
    },
    shell: { hook: hook(hooks.shell) },
    tool: {
      hook: hook(hooks.tool),
      transform: async (callback) => {
        callback({ add: (definition) => tools.push(definition), remove: () => {} })
        return { dispose: async () => {} }
      },
    },
  }
  const find = (bucket, name) => bucket.find((entry) => entry.name === name)?.callback
  const emit = async (type, data, location) => {
    while (subscribers.length === 0) await new Promise((resolve) => setTimeout(resolve, 5))
    const event = { type, data, created: Date.now(), ...(location ? { location: { directory: location } } : {}) }
    subscribers.shift()({ value: event, done: false })
  }
  return { ctx, hooks, tools, find, emit, sessionInfo }
}

describe("OpenCode 2 entrypoints", () => {
  test("server default export satisfies both loaders", async () => {
    const mod = await import("../dist/server.js")
    expect(mod.default.id).toBe("@honcho-ai/opencode-honcho")
    expect(typeof mod.default.setup).toBe("function") // v2 reads id + setup
    expect(typeof mod.default.server).toBe("function") // v1 calls server()
    expect(mod.server).toBe(mod.default.server)
  })

  test("tui default export satisfies both loaders", async () => {
    const mod = await import("../dist/tui.js")
    expect(mod.default.id).toBe("@honcho-ai/opencode-honcho")
    expect(typeof mod.default.tui).toBe("function")
    expect(typeof mod.default.setup).toBe("function")
    expect(mod.__testing.buildCommandsV2({}).map((c) => c.slash.name)).toEqual([
      "honcho:setup",
      "honcho:login",
      "honcho:status",
      "honcho:settings",
      "honcho:config",
      "honcho:import",
    ])
  })

  test("setup registers the session hooks and tools, and no tool or shell hooks", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "honcho-v2-"))
    const configPath = path.join(home, "config.json")
    // No API key: the core skips network work but registers everything.
    await writeFile(configPath, JSON.stringify({ hosts: { opencode: { peerName: "wire" } } }))
    const saved = process.env.HONCHO_API_KEY
    delete process.env.HONCHO_API_KEY
    try {
      const { ctx, hooks, tools } = fakeContext()
      ctx.options = { configPath }
      const cleanup = await (await import("../dist/server.js")).default.setup(ctx)
      expect(hooks.session.map((h) => h.name).sort()).toEqual(["context", "prompt"])
      expect(hooks.tool).toEqual([]) // tool calls aren't captured (#58)
      expect(hooks.shell).toEqual([]) // no HONCHO_* variables in shell tools
      expect(tools.map((t) => t.name).sort()).toEqual([
        "honcho_chat",
        "honcho_create_conclusion",
        "honcho_get_config",
        "honcho_search",
        "honcho_set_config",
        "honcho_setup",
        "honcho_status",
      ])
      // zod 4 objects implement Standard Schema, which v2 accepts as a tool input schema.
      expect(typeof tools[0].input["~standard"]).toBe("object")
      await cleanup()
    } finally {
      if (saved !== undefined) process.env.HONCHO_API_KEY = saved
    }
  })
})

describe("OpenCode 2 cleanup", () => {
  test("cleanup waits for an in-flight Honcho write", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "honcho-v2-"))
    const configPath = path.join(dir, "config.json")
    await writeFile(configPath, JSON.stringify({ apiKey: "test-key", peerName: "wire" }))

    // Every Honcho request waits on the gate, then fails; the plugin logs and moves on.
    let release
    const gate = new Promise((resolve) => (release = resolve))
    let requests = 0
    const realFetch = globalThis.fetch
    const realError = console.error
    globalThis.fetch = async () => {
      requests += 1
      await gate
      throw new Error("stubbed")
    }
    console.error = () => {}
    try {
      const { ctx, emit } = fakeContext()
      ctx.options = { configPath }
      const cleanup = await (await import("../dist/server.js")).default.setup(ctx)
      await emit("session.text.ended", { sessionID: "ses_a", assistantMessageID: "msg_a", text: "reply" }, ctx.location.directory)
      await emit("session.step.ended", { sessionID: "ses_a", assistantMessageID: "msg_a" }, ctx.location.directory)
      while (requests === 0) await new Promise((resolve) => setTimeout(resolve, 5))

      let settled = false
      const closing = cleanup().then(() => (settled = true))
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(settled).toBe(false)
      release()
      await closing
    } finally {
      release()
      globalThis.fetch = realFetch
      console.error = realError
    }
  })
})

describe("OpenCode 2 event scoping", () => {
  test("an instance only acts on events from its own location", async () => {
    const keys = ["HONCHO_API_KEY", "HONCHO_URL", "HONCHO_BASE_URL", "OPENCODE_CONFIG_DIR", "OPENCODE_HONCHO_TRACE_EVENTS"]
    const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
    const root = await mkdtemp(path.join(os.tmpdir(), "honcho-v2-scope-"))
    const configPath = path.join(root, "config.json")
    await writeFile(configPath, JSON.stringify({ peerName: "wire" }))
    for (const key of keys) delete process.env[key]
    process.env.OPENCODE_CONFIG_DIR = path.join(root, "opencode")
    process.env.OPENCODE_HONCHO_TRACE_EVENTS = "1"
    const savedError = console.error
    const lines = []
    console.error = (...args) => lines.push(args.map(String).join(" "))
    const waiting = []
    const stream = { [Symbol.asyncIterator]: () => ({ next: () => new Promise((resolve) => waiting.push(resolve)) }) }
    const a = fakeContext({ directory: "/work/a", subscribe: () => stream })
    const b = fakeContext({ directory: "/work/b", subscribe: () => stream })
    a.ctx.options = { configPath }
    b.ctx.options = { configPath }
    const mod = await import("../dist/server.js")
    const cleanups = []
    const emit = async (type, sessionID, location) => {
      while (waiting.length < 2) await new Promise((resolve) => setTimeout(resolve, 5))
      const event = { id: type, created: Date.now(), type, ...(location ? { location: { directory: location } } : {}), data: { sessionID } }
      for (const resolve of waiting.splice(0)) resolve({ value: event, done: false })
      while (waiting.length < 2) await new Promise((resolve) => setTimeout(resolve, 5))
    }
    const ownedBy = () =>
      lines
        .map((line) => /event (\{.*\})$/.exec(line))
        .filter(Boolean)
        .map((match) => JSON.parse(match[1]))
        .filter((e) => e.owned)
        .map((e) => `${e.directory}:${e.type}:${e.sessionId}`)
    try {
      cleanups.push(await mod.default.setup(a.ctx))
      cleanups.push(await mod.default.setup(b.ctx))
      await emit("session.created", "ses_a", "/work/a")
      await emit("session.execution.succeeded", "ses_a") // carries no location: follows the session
      await emit("session.created", "ses_b", "/work/b")
      await emit("session.execution.succeeded", "ses_unknown")
      expect(ownedBy()).toEqual([
        "/work/a:session.created:ses_a",
        "/work/a:session.execution.succeeded:ses_a",
        "/work/b:session.created:ses_b",
      ])
    } finally {
      for (const cleanup of cleanups) cleanup()
      console.error = savedError
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key]
        else process.env[key] = saved[key]
      }
    }
  })
})

describe("OpenCode 2 session classification", () => {
  test("a subagent's session gets no peer card and its prompts are labeled; a failed lookup waits for a retry", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "honcho-v2-"))
    const configPath = path.join(home, "config.json")
    await writeFile(configPath, JSON.stringify({ hosts: { opencode: { apiKey: "test-key", peerName: "wire" } } }))
    const saved = { key: process.env.HONCHO_API_KEY, url: process.env.HONCHO_BASE_URL }
    delete process.env.HONCHO_API_KEY
    delete process.env.HONCHO_BASE_URL
    const realFetch = globalThis.fetch
    const realError = console.error
    const requests = []
    globalThis.fetch = async (url, init = {}) => {
      const { pathname } = new URL(String(url))
      const body = typeof init.body === "string" ? JSON.parse(init.body) : {}
      requests.push({ pathname, body })
      const payload = pathname.endsWith("/card")
        ? { peer_card: ["Likes tea"] }
        : pathname.endsWith("/list")
          ? { items: [], total: 0, page: 1, size: 1, pages: 0 }
          : pathname.endsWith("/messages")
            ? body.messages.map((m, i) => ({ id: `m${i}`, content: m.content, peer_id: m.peer_id, session_id: "s", workspace_id: "w", metadata: {}, created_at: new Date(0).toISOString(), token_count: 1 }))
            : { id: body.id, metadata: {}, configuration: {}, created_at: new Date(0).toISOString(), is_active: true }
      return new Response(JSON.stringify(payload), { headers: { "content-type": "application/json" } })
    }
    console.error = () => {}
    try {
      const { ctx, hooks, find, sessionInfo } = fakeContext()
      ctx.options = { configPath }
      const cleanup = await (await import("../dist/server.js")).default.setup(ctx)
      const context = find(hooks.session, "context")
      const prompt = find(hooks.session, "prompt")
      const request = (sessionID) => ({ sessionID, agent: "build", model: { providerID: "anthropic", id: "claude" }, system: [], messages: [], options: {}, tools: {} })
      const typed = (sessionID, text) => ({ sessionID, prompt: { text }, metadata: undefined })

      // A subagent's session: no peer card, and its prompts are saved labeled.
      sessionInfo.set("ses_child", { location: { directory: ctx.location.directory }, parentID: "ses_parent" })
      const child = request("ses_child")
      await context(child)
      expect(child.system).toEqual([])
      await prompt(typed("ses_child", "Search the repo for TODOs and report back."))
      await prompt(typed("ses_child", "Also check the tests."))

      // A failed lookup: nothing injected or saved, and the next hook asks again.
      sessionInfo.set("ses_flaky", new Error("server busy"))
      const flaky = request("ses_flaky")
      await context(flaky)
      expect(flaky.system).toEqual([])
      await prompt(typed("ses_flaky", "This turn's type is unknown."))
      sessionInfo.delete("ses_flaky")
      const retried = request("ses_flaky")
      await context(retried)
      expect(retried.system).toHaveLength(1)
      expect(retried.system[0].text).toContain("Profile: Likes tea")
      await prompt(typed("ses_flaky", "Now it is a top-level session."))

      await cleanup()
      const messages = requests.filter((r) => r.pathname.endsWith("/messages")).flatMap((r) => r.body.messages)
      expect(messages.map((m) => m.content)).toEqual([
        "Search the repo for TODOs and report back.",
        "Also check the tests.",
        "Now it is a top-level session.",
      ])
      expect(messages.map((m) => m.metadata)).toMatchObject([
        { subagent: true, parent_session_id: "ses_parent", handoff: true },
        { subagent: true, parent_session_id: "ses_parent" },
        { source: "opencode" },
      ])
      expect(messages[1].metadata.handoff).toBeUndefined()
      expect(messages[2].metadata.subagent).toBeUndefined()
    } finally {
      globalThis.fetch = realFetch
      console.error = realError
      if (saved.key !== undefined) process.env.HONCHO_API_KEY = saved.key
      if (saved.url !== undefined) process.env.HONCHO_BASE_URL = saved.url
    }
  })

  test("skipSubagents ignores a subagent's session and disables its tools while the parent still saves", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "honcho-v2-"))
    const configPath = path.join(home, "config.json")
    await writeFile(configPath, JSON.stringify({ hosts: { opencode: { apiKey: "test-key", peerName: "wire", skipSubagents: true } } }))
    const saved = { key: process.env.HONCHO_API_KEY, url: process.env.HONCHO_BASE_URL }
    delete process.env.HONCHO_API_KEY
    delete process.env.HONCHO_BASE_URL
    const realFetch = globalThis.fetch
    const realError = console.error
    const requests = []
    globalThis.fetch = async (url, init = {}) => {
      const { pathname } = new URL(String(url))
      const body = typeof init.body === "string" ? JSON.parse(init.body) : {}
      requests.push({ pathname, body })
      const payload = pathname.endsWith("/card")
        ? { peer_card: ["Likes tea"] }
        : pathname.endsWith("/list")
          ? { items: [], total: 0, page: 1, size: 1, pages: 0 }
          : pathname.endsWith("/messages")
            ? body.messages.map((m, i) => ({ id: `m${i}`, content: m.content, peer_id: m.peer_id, session_id: "s", workspace_id: "w", metadata: {}, created_at: new Date(0).toISOString(), token_count: 1 }))
            : { id: body.id, metadata: {}, configuration: {}, created_at: new Date(0).toISOString(), is_active: true }
      return new Response(JSON.stringify(payload), { headers: { "content-type": "application/json" } })
    }
    console.error = () => {}
    try {
      const { ctx, hooks, find, sessionInfo, tools, emit } = fakeContext()
      ctx.options = { configPath }
      const cleanup = await (await import("../dist/server.js")).default.setup(ctx)
      const context = find(hooks.session, "context")
      const prompt = find(hooks.session, "prompt")
      const request = (sessionID) => ({ sessionID, agent: "build", model: { providerID: "anthropic", id: "claude" }, system: [], messages: [], options: {}, tools: {} })
      const typed = (sessionID, text) => ({ sessionID, prompt: { text }, metadata: undefined })

      sessionInfo.set("ses_child", { location: { directory: ctx.location.directory }, parentID: "ses_parent" })
      const child = request("ses_child")
      await context(child)
      expect(child.system).toEqual([])
      await prompt(typed("ses_child", "Search the repo for TODOs and report back."))
      const statusTool = tools.find((tool) => tool.name === "honcho_status")
      expect((await statusTool.execute({}, { sessionID: "ses_child" })).content).toBe("Honcho memory is disabled in subagent sessions.")
      await emit("session.text.ended", { sessionID: "ses_child", assistantMessageID: "msg_child", text: "Child reply." }, ctx.location.directory)
      await emit("session.step.ended", { sessionID: "ses_child", assistantMessageID: "msg_child" }, ctx.location.directory)

      // A child created through session.created stays skipped too.
      await emit(
        "session.created",
        { sessionID: "ses_event_child", parentID: "ses_parent", location: { directory: ctx.location.directory } },
        ctx.location.directory,
      )
      await prompt(typed("ses_event_child", "Created child prompt."))

      // An assistant event seen before any prompt/context still learns the parent and saves nothing.
      sessionInfo.set("ses_late_child", { location: { directory: ctx.location.directory }, parentID: "ses_parent" })
      await emit("session.text.ended", { sessionID: "ses_late_child", assistantMessageID: "msg_late", text: "Late child reply." }, ctx.location.directory)
      await emit("session.step.ended", { sessionID: "ses_late_child", assistantMessageID: "msg_late" }, ctx.location.directory)

      const parent = request("ses_parent")
      await context(parent)
      expect(parent.system).toHaveLength(1)
      expect(parent.system[0].text).toContain("Profile: Likes tea")
      await prompt(typed("ses_parent", "Check this yourself."))

      await cleanup()
      const messages = requests.filter((r) => r.pathname.endsWith("/messages")).flatMap((r) => r.body.messages)
      expect(messages.map((m) => m.content)).toEqual(["Check this yourself."])
      expect(messages.map((m) => m.metadata)).toMatchObject([{ source: "opencode" }])
    } finally {
      globalThis.fetch = realFetch
      console.error = realError
      if (saved.key !== undefined) process.env.HONCHO_API_KEY = saved.key
      if (saved.url !== undefined) process.env.HONCHO_BASE_URL = saved.url
    }
  })
})
