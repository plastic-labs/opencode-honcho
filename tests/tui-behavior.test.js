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

  assert.ok((await core.migrateConfig(configPath)).length)
  const after = JSON.parse(await readFile(configPath, "utf-8"))
  assert.equal(after.hosts.opencode.peerName, "user-sam")
  assert.equal(after.hosts.opencode.workspace, "w")
  assert.equal(after.hosts.opencode.apiKey, "k")
  assert.equal(after.hosts.opencode.sessionStrategy, undefined)
  assert.equal(after.peerName, "Sam") // top level untouched
  assert.deepEqual(await core.migrateConfig(configPath), []) // already migrated
})

test("sign-in falls back to the honcho-cli OAuth client while opencode-honcho is unknown", async () => {
  const sent = []
  const fetch = async (_url, init) => {
    const clientId = new URLSearchParams(init.body).get("client_id")
    sent.push(clientId)
    const body = clientId === "opencode-honcho"
      ? { error: "invalid_client" }
      : { device_code: "d", user_code: "ABCD-EFGH", verification_uri: "https://honcho.dev/device", expires_in: 600, interval: 5 }
    return new Response(JSON.stringify(body), { status: clientId === "opencode-honcho" ? 401 : 200, headers: { "content-type": "application/json" } })
  }
  const { clientId, device } = await __testing.startDeviceSignIn({ fetch })
  assert.deepEqual(sent, ["opencode-honcho", "honcho-cli"])
  assert.equal(clientId, "honcho-cli")
  assert.equal(device.userCode, "ABCD-EFGH")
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

const envTransferFixture = async (contents) => {
  const { mkdtemp, writeFile } = await import("node:fs/promises")
  const os = await import("node:os")
  const path = await import("node:path")
  const { __testing: core } = await import("../dist/index.js")
  const dir = await mkdtemp(path.join(os.tmpdir(), "honcho-env-"))
  const configPath = path.join(dir, "config.json")
  if (contents !== undefined) await writeFile(configPath, typeof contents === "string" ? contents : JSON.stringify(contents))
  return { core, dir, configPath }
}
const readJson = async (file) => JSON.parse(await (await import("node:fs/promises")).readFile(file, "utf-8"))

test("upgrading copies HONCHO_WORKSPACE_ID into hosts.opencode once, over the file's value as 0.2.1 did", async () => {
  // 0.2.1: HONCHO_WORKSPACE || HONCHO_WORKSPACE_ID || the file, so the env var is the workspace it used.
  const before = { peerName: "Sam", other: { keep: true }, hosts: { opencode: { workspace: "from-file" }, claude_code: { peerName: "sam" } } }
  const { core, dir, configPath } = await envTransferFixture(before)
  const env = { HONCHO_WORKSPACE_ID: "legacy-ws" }

  const changed = await core.migrateConfig(configPath, env)
  assert.ok(changed.includes(`${core.ENV_CHANGE}HONCHO_WORKSPACE_ID`))
  const after = await readJson(configPath)
  assert.equal(after.hosts.opencode.workspace, "legacy-ws")
  assert.deepEqual(after.hosts.claude_code, before.hosts.claude_code) // other hosts untouched
  assert.equal(after.peerName, "Sam") // top level untouched
  assert.deepEqual(after.other, before.other)
  assert.match(core.envTransferNotice(changed, configPath, dir, env), /HONCHO_WORKSPACE_ID=legacy-ws → hosts\.opencode\.workspace/)
  assert.match(core.envTransferNotice(changed, configPath, dir, env), /no longer read; you can delete them/)

  // Once: the next start changes nothing, and with the value now in the file there is nothing to say.
  assert.deepEqual(await core.migrateConfig(configPath, env), [])
  assert.deepEqual(core.staleEnvNotices(configPath, env), [])
})

test("the old workspace var is no longer read after the transfer", async () => {
  const { core, configPath } = await envTransferFixture({ hosts: { opencode: { apiKey: "k", workspace: "from-file", schemaVersion: 2 } } })
  const saved = { a: process.env.HONCHO_WORKSPACE_ID, b: process.env.HONCHO_WORKSPACE }
  delete process.env.HONCHO_WORKSPACE
  process.env.HONCHO_WORKSPACE_ID = "legacy-ws"
  try {
    assert.equal((await core.loadSettings(configPath, { refresh: false })).workspace, "from-file")
    process.env.HONCHO_WORKSPACE = "new-ws" // the new name still overrides the file
    assert.equal((await core.loadSettings(configPath, { refresh: false })).workspace, "new-ws")
  } finally {
    for (const [k, v] of [["HONCHO_WORKSPACE_ID", saved.a], ["HONCHO_WORKSPACE", saved.b]]) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test("after the upgrade start, an old var fills only an empty field, and a different value gets a rename notice", async () => {
  const migrated = { hosts: { opencode: { apiKey: "k", workspace: "from-file", schemaVersion: 2 } } }
  const { core, configPath } = await envTransferFixture(migrated)
  const env = { HONCHO_WORKSPACE_ID: "project-ws" }
  assert.deepEqual(await core.migrateConfig(configPath, env), []) // not overwritten
  assert.equal((await readJson(configPath)).hosts.opencode.workspace, "from-file")
  const [notice, ...rest] = core.staleEnvNotices(configPath, env)
  assert.equal(rest.length, 0)
  assert.match(notice, /HONCHO_WORKSPACE_ID=project-ws is no longer read \(hosts\.opencode\.workspace is "from-file"\)/)
  assert.match(notice, /rename it to HONCHO_WORKSPACE/)

  const empty = await envTransferFixture({ hosts: { opencode: { apiKey: "k", schemaVersion: 2 } } })
  assert.deepEqual(await empty.core.migrateConfig(empty.configPath, env), [`${core.ENV_CHANGE}HONCHO_WORKSPACE_ID`])
  assert.equal((await readJson(empty.configPath)).hosts.opencode.workspace, "project-ws")
})

test("the transfer is skipped while HONCHO_WORKSPACE is set", async () => {
  const { core, configPath } = await envTransferFixture({ hosts: { opencode: { apiKey: "k", workspace: "from-file" } } })
  const env = { HONCHO_WORKSPACE_ID: "legacy-ws", HONCHO_WORKSPACE: "new-ws" }
  const changed = await core.migrateConfig(configPath, env)
  assert.ok(!changed.some((c) => c.startsWith(core.ENV_CHANGE)))
  assert.equal((await readJson(configPath)).hosts.opencode.workspace, "from-file")
  assert.deepEqual(core.staleEnvNotices(configPath, env), [])
})

test("the transfer creates the config file when there is none, and notes a .envrc", async () => {
  const { core, dir, configPath } = await envTransferFixture(undefined)
  const { mkdir, writeFile } = await import("node:fs/promises")
  const path = await import("node:path")
  const project = path.join(dir, "repo", "src")
  await mkdir(project, { recursive: true })
  await writeFile(path.join(dir, "repo", ".envrc"), "export HONCHO_WORKSPACE_ID=legacy-ws\n")
  const env = { HONCHO_WORKSPACE_ID: "legacy-ws" }

  const changed = await core.migrateConfig(configPath, env)
  assert.ok(changed.includes(`${core.ENV_CHANGE}HONCHO_WORKSPACE_ID`))
  const after = await readJson(configPath)
  assert.deepEqual(Object.keys(after), ["hosts"])
  assert.equal(after.hosts.opencode.workspace, "legacy-ws")
  assert.match(core.envTransferNotice(changed, configPath, project, env), /repo\/\.envrc may set them for this project only/)
  assert.equal(core.envTransferNotice(changed.filter((c) => !c.startsWith(core.ENV_CHANGE)), configPath, project, env), null)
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
