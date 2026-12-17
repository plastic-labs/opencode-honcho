import test from "node:test"
import assert from "node:assert/strict"

import tuiModule, { __testing } from "../dist/tui.js"

test("native TUI Honcho commands register slash aliases including login and import", () => {
  const commands = __testing.buildCommands({})
  assert.deepEqual(
    commands.map((command) => command.slash?.name),
    ["honcho:setup", "honcho:login", "honcho:status", "honcho:settings", "honcho:config", "honcho:import"],
  )
  assert.equal(tuiModule.id, "@honcho-ai/opencode-honcho")
})

test("tui honors OPENCODE_HONCHO_CONFIG_PATH", () => {
  const previous = process.env.OPENCODE_HONCHO_CONFIG_PATH
  process.env.OPENCODE_HONCHO_CONFIG_PATH = "/tmp/honcho-override/custom.json"
  try {
    assert.equal(__testing.sharedConfigPath(), "/tmp/honcho-override/custom.json")
    assert.match(__testing.settingsMessage(__testing.sharedConfigPath()), /hosts\.opencode in \/tmp\/honcho-override\/custom\.json/)
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_HONCHO_CONFIG_PATH
    else process.env.OPENCODE_HONCHO_CONFIG_PATH = previous
  }
})

test("upgrading a 0.2.1 config keeps the peer, workspace and key it was using", async () => {
  const { mkdtemp, readFile, writeFile } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const path = await import("node:path")
  const { __testing: core } = await import("../dist/index.js")
  const dir = await mkdtemp(path.join(tmpdir(), "honcho-migrate-"))
  const configPath = path.join(dir, "config.json")
  // 0.2.1 sent `user-<peerName>` and read workspace only from its own block, never the top level.
  const before = { apiKey: "k", peerName: "Sam", workspace: "other", hosts: { opencode: { workspace: "W", sessionStrategy: "per-directory" } } }
  await writeFile(configPath, JSON.stringify(before))

  assert.ok((await core.migrateConfig(configPath)).changed.length)
  const after = JSON.parse(await readFile(configPath, "utf-8"))
  assert.equal(after.hosts.opencode.peerName, "user-sam")
  assert.equal(after.hosts.opencode.workspace, "w") // what 0.2.1 sent, so memory stays put (#64)
  assert.equal(after.hosts.opencode.apiKey, "k")
  assert.equal(after.hosts.opencode.sessionStrategy, undefined)
  assert.equal(after.peerName, "Sam") // top level untouched
  assert.deepEqual(await core.migrateConfig(configPath), { changed: [], notices: [] }) // already migrated
})

test("a sign-in cancelled while the last token request is in flight saves nothing", async () => {
  const { mkdtemp, readFile } = await import("node:fs/promises")
  const os = await import("node:os")
  const path = await import("node:path")
  const dir = await mkdtemp(path.join(os.tmpdir(), "honcho-login-"))
  const configPath = path.join(dir, "config.json")
  const saved = { path: process.env.OPENCODE_HONCHO_CONFIG_PATH, url: process.env.HONCHO_BASE_URL, key: process.env.HONCHO_API_KEY }
  process.env.OPENCODE_HONCHO_CONFIG_PATH = configPath
  delete process.env.HONCHO_BASE_URL
  delete process.env.HONCHO_API_KEY
  const realFetch = globalThis.fetch
  let tokenRequested
  const tokenRequest = new Promise((resolve) => (tokenRequested = resolve))
  let closeDialog
  const dialogClosed = new Promise((resolve) => (closeDialog = resolve))
  globalThis.fetch = async (url) => {
    const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })
    if (String(url).endsWith("/device_authorization")) {
      return json({ device_code: "d", user_code: "ABCD-EFGH", verification_uri: "https://app.honcho.dev/device", expires_in: 600, interval: 1 })
    }
    // The user closes the dialog while this request is in flight; then the approval lands.
    tokenRequested()
    await dialogClosed
    return json({ access_token: "at", refresh_token: "rt", expires_in: 3600, token_type: "Bearer", scope: "write" })
  }
  const alerts = []
  const session = {
    dialogs: {
      alert: async ({ title }) => {
        alerts.push(title)
        if (title === "Sign in to Honcho") {
          await tokenRequest
          closeDialog()
        }
      },
    },
  }
  try {
    assert.equal(await __testing.runLogin(session), false)
    assert.deepEqual(alerts, ["Sign in to Honcho"]) // no "Signed in" dialog
    const file = await readFile(configPath, "utf-8").catch(() => "{}")
    assert.equal(JSON.parse(file).hosts?.opencode?.oauth, undefined)
  } finally {
    globalThis.fetch = realFetch
    for (const [key, env] of [["path", "OPENCODE_HONCHO_CONFIG_PATH"], ["url", "HONCHO_BASE_URL"], ["key", "HONCHO_API_KEY"]]) {
      if (saved[key] === undefined) delete process.env[env]
      else process.env[env] = saved[key]
    }
  }
})

const envFixture = async (contents) => {
  const { mkdtemp, writeFile } = await import("node:fs/promises")
  const os = await import("node:os")
  const path = await import("node:path")
  const { __testing: core } = await import("../dist/index.js")
  const dir = await mkdtemp(path.join(os.tmpdir(), "honcho-env-"))
  const configPath = path.join(dir, "config.json")
  if (contents !== undefined) await writeFile(configPath, JSON.stringify(contents))
  return { core, configPath }
}

const withEnv = async (vars, fn) => {
  const names = ["HONCHO_WORKSPACE", "HONCHO_WORKSPACE_ID"]
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]))
  for (const n of names) delete process.env[n]
  Object.assign(process.env, vars)
  try {
    return await fn()
  } finally {
    for (const n of names) {
      if (saved[n] === undefined) delete process.env[n]
      else process.env[n] = saved[n]
    }
  }
}

const FILE = { hosts: { opencode: { apiKey: "k", workspace: "from-file", schemaVersion: 2 } } }

// [name, file, env, workspace] — 0.2.1's precedence: HONCHO_WORKSPACE > HONCHO_WORKSPACE_ID > file > default.
const WORKSPACE_CASES = [
  ["the new name wins", FILE, { HONCHO_WORKSPACE: "new-ws", HONCHO_WORKSPACE_ID: "old-ws" }, "new-ws"],
  ["the old name beats the file", FILE, { HONCHO_WORKSPACE_ID: "old-ws" }, "old-ws"],
  ["then the file", FILE, {}, "from-file"],
  ["then the default", { hosts: { opencode: { apiKey: "k", schemaVersion: 2 } } }, {}, "opencode"],
]

test("HONCHO_WORKSPACE_ID is a runtime alias with 0.2.1's precedence, and nothing is written to the file", async () => {
  const { readFile } = await import("node:fs/promises")
  for (const [name, file, env, workspace] of WORKSPACE_CASES) {
    const { core, configPath } = await envFixture(file)
    const before = await readFile(configPath, "utf-8")
    await withEnv(env, async () => {
      await core.migrateConfig(configPath)
      assert.equal((await core.loadSettings(configPath, { refresh: false })).workspace, workspace, name)
    })
    assert.equal(await readFile(configPath, "utf-8"), before, `${name}: file unchanged`)
  }
})

// #64: 0.2.1 lowercased the workspace; this version keeps it as written.
test("the workspace keeps its case from the file and from HONCHO_WORKSPACE", async () => {
  const { core, configPath } = await envFixture({ hosts: { opencode: { apiKey: "k", workspace: "HomeOpencode", schemaVersion: 2 } } })
  await withEnv({}, async () => {
    await core.migrateConfig(configPath)
    assert.equal((await core.loadSettings(configPath, { refresh: false })).workspace, "HomeOpencode")
  })
  await withEnv({ HONCHO_WORKSPACE: "TeamMemory" }, async () => {
    assert.equal((await core.loadSettings(configPath, { refresh: false })).workspace, "TeamMemory")
  })
})

test("upgrading a 0.2.1 config with a capitalised workspace and aiPeer keeps the memory where it is, and says so", async () => {
  const { readFile } = await import("node:fs/promises")
  const { core, configPath } = await envFixture({ apiKey: "k", hosts: { opencode: { workspace: "HomeOpencode", aiPeer: "Open Code" } } })
  await withEnv({}, async () => {
    const { notices } = await core.migrateConfig(configPath)
    const block = JSON.parse(await readFile(configPath, "utf-8")).hosts.opencode
    assert.equal(block.workspace, "homeopencode")
    assert.equal(block.aiPeer, "open-code")
    assert.deepEqual(notices, [
      'opencode-honcho 0.2.1 used workspace "HomeOpencode" as "homeopencode", so hosts.opencode now says "homeopencode" and your memory stays where it is. To use "HomeOpencode" instead, set workspace to it; it won\'t have what was saved under "homeopencode".',
      'opencode-honcho 0.2.1 used aiPeer "Open-Code" as "open-code", so hosts.opencode now says "open-code" and your memory stays where it is. To use "Open-Code" instead, set aiPeer to it; it won\'t have what was saved under "open-code".',
    ])
    assert.deepEqual(await core.migrateConfig(configPath), { changed: [], notices: [] }) // said once
  })

  // Nothing to say for a lowercase name (sent as written all along) or a block written for this version,
  // which keeps its capitals.
  const cases = [
    [{ apiKey: "k", workspace: "home-opencode" }, "home-opencode"],
    [{ apiKey: "k", peerName: "sam", workspace: "HomeOpencode" }, "HomeOpencode"],
  ]
  for (const [block, workspace] of cases) {
    const other = await envFixture({ hosts: { opencode: block } })
    await withEnv({}, async () => {
      assert.deepEqual((await other.core.migrateConfig(other.configPath)).notices, [], workspace)
      assert.equal((await other.core.loadSettings(other.configPath, { refresh: false })).workspace, workspace)
    })
  }
})

test("status and log name the old variable while it supplies the workspace", async () => {
  const { core, configPath } = await envFixture(FILE)
  await withEnv({ HONCHO_WORKSPACE_ID: "client-acme" }, async () => {
    const s = await core.loadSettings(configPath, { refresh: false })
    assert.deepEqual(s.legacyEnv, [
      "HONCHO_WORKSPACE_ID=client-acme is in effect; rename it to HONCHO_WORKSPACE, or unset it and set workspace in hosts.opencode to use one workspace everywhere.",
    ])
    const status = __testing.statusMessage(s)
    assert.match(status, /Workspace: client-acme \(from HONCHO_WORKSPACE_ID; the new name is HONCHO_WORKSPACE\)/)
    assert.match(status, /HONCHO_WORKSPACE_ID=client-acme is in effect/)
  })
  await withEnv({ HONCHO_WORKSPACE_ID: "client-acme", HONCHO_WORKSPACE: "new-ws" }, async () => {
    assert.deepEqual(core.legacyEnvNotices(process.env), [])
  })
  await withEnv({}, async () => {
    const s = await core.loadSettings(configPath, { refresh: false })
    assert.deepEqual(s.legacyEnv, [])
    assert.doesNotMatch(__testing.statusMessage(s), /HONCHO_WORKSPACE_ID/)
  })
})

test("status and settings show skipSubagents", async () => {
  const on = await envFixture({ hosts: { opencode: { schemaVersion: 2, apiKey: "key", peerName: "sam", skipSubagents: true } } })
  const s = await on.core.loadSettings(on.configPath, { refresh: false })
  assert.match(__testing.statusMessage(s), /Subagents: skipped/)
  assert.match(__testing.settingsMessage(on.configPath), /skipSubagents: true/)

  const off = await envFixture({ hosts: { opencode: { schemaVersion: 2, apiKey: "key", peerName: "sam" } } })
  const o = await off.core.loadSettings(off.configPath, { refresh: false })
  assert.match(__testing.statusMessage(o), /Subagents: saved with labels/)
  assert.match(__testing.settingsMessage(off.configPath), /skipSubagents: \(default false\)/)
})

test("a hosts.opencode block written as the README shows, with no schemaVersion, is taken as written", async () => {
  const { mkdtemp, readFile, writeFile } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const path = await import("node:path")
  const { __testing: core } = await import("../dist/index.js")
  const dir = await mkdtemp(path.join(tmpdir(), "honcho-migrate-"))
  const configPath = path.join(dir, "config.json")
  const block = { apiKey: "k", peerName: "sam", workspace: "w", aiPeer: "opencode", baseUrl: "http://127.0.0.1:8000" }
  await writeFile(configPath, JSON.stringify({ hosts: { opencode: block, claude_code: { peerName: "sam" } } }))

  await core.migrateConfig(configPath)
  const after = JSON.parse(await readFile(configPath, "utf-8"))
  assert.deepEqual(after.hosts.opencode, { ...block, schemaVersion: 2 }) // not user-user, baseUrl kept
  assert.deepEqual(after.hosts.claude_code, { peerName: "sam" })
  const s = await core.loadSettings(configPath, { refresh: false })
  assert.equal(s.peerName, "sam")
  assert.equal(s.baseUrl, "http://127.0.0.1:8000")
})

test("the launch toast says why memory is off, and nothing when it is on", async () => {
  const { mkdtemp, writeFile } = await import("node:fs/promises")
  const os = await import("node:os")
  const path = await import("node:path")
  const dir = await mkdtemp(path.join(os.tmpdir(), "honcho-launch-"))
  const empty = path.join(dir, "empty.json")
  const cli = path.join(dir, "cli.json")
  await writeFile(empty, "{}")
  await writeFile(cli, JSON.stringify({ hosts: { "honcho-cli": { oauth: { accessToken: "t" } } } }))
  const base = { configPath: empty, peerName: "sam", aiPeer: "opencode", baseUrl: "https://api.honcho.dev", configured: true, auth: { source: "apiKey" } }
  const cases = [
    ["signed in", base, undefined],
    ["sign-in refreshes later", { ...base, auth: { source: "oauth", expired: true, error: "network" } }, undefined],
    ["sign-in rejected", { ...base, auth: { source: "oauth", reauthRequired: true } }, /sign-in has expired/],
    ["sign-in expired, no refresh", { ...base, auth: { source: "oauth", expired: true } }, /sign-in has expired/],
    ["no credential", { ...base, configured: false, auth: null }, /memory is off for OpenCode/],
    ["only the CLI signed in", { ...base, configPath: cli, configured: false, auth: null }, /OpenCode needs its own sign-in/],
    ["same peer twice", { ...base, configured: false, aiPeer: "sam" }, /peerName and aiPeer are both "sam"/],
  ]
  for (const [name, s, expected] of cases) {
    const notice = __testing.launchNotice(s)
    if (expected) assert.match(notice ?? "", expected, name)
    else assert.equal(notice, undefined, name)
  }
})

test("session links: app.honcho.dev on Honcho Cloud, the dashboardUrl template when self-hosted", async () => {
  const { __testing: core } = await import("../dist/index.js")
  const local = { baseUrl: "http://127.0.0.1:8000", workspace: "my ws" }
  assert.equal(
    core.sessionUrl({ baseUrl: "https://api.honcho.dev", workspace: "my ws" }, "s 1"),
    "https://app.honcho.dev/explore?workspace=my%20ws&view=sessions&session=s%201",
  )
  assert.equal(core.sessionUrl(local, "s1"), null)
  assert.equal(
    core.sessionUrl({ ...local, dashboardUrl: "http://localhost:3000/#/messages?ws={workspace}&session={session}" }, "s1"),
    "http://localhost:3000/#/messages?ws=my%20ws&session=s1",
  )
  for (const bad of ["file:///etc/passwd?{session}", "http://user:pw@host/{session}", "http://host/\n{session}", "not a url"]) {
    assert.equal(core.sessionUrl({ ...local, dashboardUrl: bad }, "s1"), null, bad)
  }
  // Moving to another server drops the link to the old one; re-saving the same server keeps it.
  assert.deepEqual(core.hostFieldPatch("baseUrl", "http://other:8000", { baseUrl: "http://127.0.0.1:8000" }), { baseUrl: "http://other:8000", dashboardUrl: undefined })
  assert.deepEqual(core.hostFieldPatch("baseUrl", "http://127.0.0.1:8000/", { baseUrl: "http://127.0.0.1:8000" }), { baseUrl: "http://127.0.0.1:8000" })
})

test("dashboardUrl applies only to the server it was saved with", async () => {
  const dashboardUrl = "http://localhost:3000/?session={session}"
  const { core, configPath } = await envFixture({ hosts: { opencode: { schemaVersion: 2, baseUrl: "http://127.0.0.1:8000", dashboardUrl } } })
  const saved = process.env.HONCHO_BASE_URL
  try {
    delete process.env.HONCHO_BASE_URL
    assert.equal((await core.loadSettings(configPath, { refresh: false })).dashboardUrl, dashboardUrl)
    process.env.HONCHO_BASE_URL = "http://elsewhere:8000"
    assert.equal((await core.loadSettings(configPath, { refresh: false })).dashboardUrl, undefined)
  } finally {
    if (saved === undefined) delete process.env.HONCHO_BASE_URL
    else process.env.HONCHO_BASE_URL = saved
  }
})
