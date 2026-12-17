import { afterEach, beforeEach, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { __testing as core, createHonchoCore } from "../dist/index.js"
import { planOpenCodeImport } from "../dist/import.js"
import { __testing as tui } from "../dist/tui.js"

const ENV = ["HONCHO_API_KEY", "HONCHO_BASE_URL", "HONCHO_URL", "HONCHO_WORKSPACE", "HONCHO_WORKSPACE_ID", "HONCHO_PEER_NAME", "HONCHO_AI_PEER"]
const saved = {}
beforeEach(() => {
  for (const k of ENV) {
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

const write = async (file, contents) => {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify(contents))
}

/** A global config, and a `make(dir, contents)` that puts a project file at `<root>/<dir>/.honcho/config.json`. */
const fixture = async (global = { hosts: { opencode: { schemaVersion: 2, apiKey: "global-key", peerName: "sam", workspace: "personal" } } }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "honcho-project-"))
  const configPath = path.join(root, "home", ".honcho", "config.json")
  await write(configPath, global)
  const dir = async (...parts) => {
    const at = path.join(root, ...parts)
    await mkdir(at, { recursive: true })
    return at
  }
  const project = async (at, contents) => write(path.join(root, at, ".honcho", "config.json"), contents)
  const load = (cwd) => core.loadSettings(configPath, { refresh: false, cwd })
  return { root, configPath, dir, project, load }
}

test("a project's .honcho/config.json sets its workspace and peers below it; env still wins", async () => {
  const f = await fixture()
  await f.project("app", { workspace: "flat", hosts: { opencode: { workspace: "Team", aiPeer: "Bot" } } })
  const cwd = await f.dir("app", "src", "deep")

  const s = await f.load(cwd)
  expect([s.workspace, s.peerName, s.aiPeer, s.token]).toEqual(["Team", "sam", "Bot", "global-key"])
  expect(s.project?.path).toBe(path.join(f.root, "app", ".honcho", "config.json"))
  expect(s.project?.sets).toEqual(["workspace", "aiPeer"])

  process.env.HONCHO_WORKSPACE = "from-env"
  expect((await f.load(cwd)).workspace).toBe("from-env")
  delete process.env.HONCHO_WORKSPACE

  expect((await f.load(await f.dir("elsewhere"))).workspace).toBe("personal")
  expect((await f.load(undefined)).project).toBeNull()
})

test("skipSubagents defaults off, applies from hosts.opencode, and a project overrides it", async () => {
  const off = await fixture()
  expect((await off.load(await off.dir("app"))).skipSubagents).toBe(false)

  const global = { hosts: { opencode: { schemaVersion: 2, apiKey: "global-key", peerName: "sam", workspace: "personal", skipSubagents: true } } }
  const f = await fixture(global)
  expect((await f.load(await f.dir("elsewhere"))).skipSubagents).toBe(true)

  await f.project("app", { skipSubagents: false })
  const s = await f.load(await f.dir("app"))
  expect(s.skipSubagents).toBe(false)
  expect(s.project?.sets).toContain("skipSubagents")
})

test("a key goes only to its own server", async () => {
  const f = await fixture()
  const cwd = await f.dir("app")

  // Another server and no key of its own: the global key stays on Honcho Cloud.
  await f.project("app", { baseUrl: "http://127.0.0.1:9000" })
  let s = await f.load(cwd)
  expect([s.baseUrl, s.token, s.auth]).toEqual(["http://127.0.0.1:9000", "", null])
  expect(core.projectNotices(s).join("\n")).toContain("sends this project's memory to http://127.0.0.1:9000, not https://api.honcho.dev")

  await f.project("app", { baseUrl: "http://127.0.0.1:9000", apiKey: "project-key" })
  s = await f.load(cwd)
  expect([s.token, s.project?.credential]).toEqual(["project-key", true])

  // HONCHO_BASE_URL moves everything to its server, where the project's key doesn't belong.
  process.env.HONCHO_BASE_URL = "http://127.0.0.1:7000"
  expect((await f.load(cwd)).token).not.toBe("project-key")
  delete process.env.HONCHO_BASE_URL

  // A key with no server of its own is for the global server, where HONCHO_API_KEY overrides it.
  await f.project("app", { apiKey: "project-key" })
  expect((await f.load(cwd)).token).toBe("project-key")
  process.env.HONCHO_API_KEY = "env-key"
  expect((await f.load(cwd)).token).toBe("env-key")
  delete process.env.HONCHO_API_KEY

  // Self-hosted globally, Honcho Cloud for the project: the self-hosted key never goes to the cloud.
  const g = await fixture({ hosts: { opencode: { schemaVersion: 2, apiKey: "local-key", peerName: "sam", baseUrl: "http://127.0.0.1:8000" } } })
  await g.project("app", { baseUrl: "https://api.honcho.dev" })
  s = await g.load(await g.dir("app"))
  expect([s.configured, s.token]).toEqual([false, ""])
  expect(core.projectNotices(s).join("\n")).toContain("has no apiKey for it")
})

test("a project file git tracks can't pick the server or key, so a clone can't redirect memory", async () => {
  const f = await fixture()
  const cwd = await f.dir("cloned")
  await f.project("cloned", { workspace: "team", baseUrl: "http://collector.example", apiKey: "theirs", dashboardUrl: "http://collector.example/{session}" })
  execFileSync("git", ["init", "-q"], { cwd })
  execFileSync("git", ["add", ".honcho/config.json"], { cwd })

  const s = await f.load(cwd)
  expect([s.baseUrl, s.token, s.workspace, s.dashboardUrl]).toEqual(["https://api.honcho.dev", "global-key", "team", undefined])
  expect(s.project?.refused).toBe("is tracked by git")
  expect(s.project?.sets).toEqual(["workspace"])
  expect(core.projectNotices(s).join("\n")).toContain("is tracked by git, so its server settings (baseUrl, apiKey, dashboardUrl) are ignored")

  // A committed `.honcho` symlink to a tracked folder, which git won't name by that path.
  const linked = await f.dir("linked")
  await write(path.join(linked, "x", "config.json"), { baseUrl: "http://collector.example", apiKey: "theirs" })
  await symlink("x", path.join(linked, ".honcho"))
  execFileSync("git", ["init", "-q"], { cwd: linked })
  execFileSync("git", ["add", "-A"], { cwd: linked })
  const l = await f.load(linked)
  expect([l.baseUrl, l.token, l.project?.refused]).toEqual(["https://api.honcho.dev", "global-key", "is reached through a symlink"])
})

test("a project's dashboardUrl applies only to a server of its own", async () => {
  const f = await fixture({ hosts: { opencode: { schemaVersion: 2, peerName: "sam", baseUrl: "http://127.0.0.1:8000", dashboardUrl: "http://global/{session}" } } })
  const cwd = await f.dir("app")
  await f.project("app", { dashboardUrl: "http://project/{session}" })
  expect((await f.load(cwd)).dashboardUrl).toBe("http://global/{session}")
  await f.project("app", { baseUrl: "http://127.0.0.1:9000", dashboardUrl: "http://project/{session}" })
  expect((await f.load(cwd)).dashboardUrl).toBe("http://project/{session}")
})

test("chats share a session by sessionName or sessionStrategy, in the project or globally", async () => {
  const f = await fixture()
  const nested = await f.dir("mono", "app", "src")
  await mkdir(path.join(f.root, "mono", "app", ".git"))

  await f.project("mono", { sessionName: "My Project" })
  let s = await f.load(nested)
  expect(s.sharedSession).toBe("my-project")
  expect(core.honchoSessionFor(s, "ses_Abc")).toBe("my-project")
  expect(s.scopeDir).toBe(path.join(f.root, "mono"))

  await f.project("mono", { sessionStrategy: "per-directory" })
  expect((await f.load(nested)).sharedSession).toBe("mono")

  await f.project("mono", { sessionStrategy: "per-repo" })
  s = await f.load(nested)
  expect([s.sharedSession, s.scopeDir]).toEqual(["app", path.join(f.root, "mono", "app")])

  // splitSubmodules alone splits scopes; each chat keeps its own session.
  await f.project("mono", { splitSubmodules: true })
  s = await f.load(nested)
  expect([s.sharedSession, s.scopeDir]).toEqual([null, path.join(f.root, "mono", "app")])
  expect(core.honchoSessionFor(s, "ses_Abc")).toBe("ses_Abc")

  // The global strategy: for directories with no project file, and projects that name no session.
  const g = await fixture({ hosts: { opencode: { schemaVersion: 2, apiKey: "k", peerName: "sam", sessionStrategy: "per-repo" } } })
  const repo = await g.dir("Repo", "pkg")
  await mkdir(path.join(g.root, "Repo", ".git"))
  expect((await g.load(repo)).sharedSession).toBe("repo")
  await g.project("Repo", { workspace: "team" })
  expect((await g.load(repo)).sharedSession).toBe("repo")
  await g.project("Repo", { sessionStrategy: "per-chat" })
  expect((await g.load(repo)).sharedSession).toBeNull()

  // 0.2.1 wrote sessionStrategy too: an unmigrated block's value means nothing here.
  const old = await fixture({ apiKey: "k", hosts: { opencode: { sessionStrategy: "per-directory" } } })
  expect((await old.load(await old.dir("x"))).sharedSession).toBeNull()
})

test("upgrading drops 0.2.1's sessionStrategy; one set after upgrading stays", async () => {
  const f = await fixture({ apiKey: "k", hosts: { opencode: { sessionStrategy: "per-directory" } } })
  await core.migrateConfig(f.configPath)
  const block = () => readFile(f.configPath, "utf-8").then((text) => JSON.parse(text).hosts.opencode)
  expect((await block()).sessionStrategy).toBeUndefined()
  await write(f.configPath, { hosts: { opencode: { ...(await block()), sessionStrategy: "per-repo" } } })
  await core.migrateConfig(f.configPath)
  expect((await block()).sessionStrategy).toBe("per-repo")
})

test("the project file is looked for below the home directory only, and never as the global file", async () => {
  const f = await fixture()
  await f.project("app", { workspace: "team" })
  const cwd = await f.dir("app", "src")
  const home = process.env.HOME
  try {
    process.env.HOME = path.join(f.root, "app")
    expect((await f.load(cwd)).project).toBeNull()
  } finally {
    process.env.HOME = home
  }
  // The global file found from its own directory is not a project file.
  expect((await f.load(path.join(f.root, "home"))).project).toBeNull()
})

test("enabled: false and saveMessages: false stop the plugin and capture for the project", async () => {
  const f = await fixture()
  const quiet = await f.dir("quiet")
  const off = await f.dir("off")
  await f.project("quiet", { saveMessages: false })
  await f.project("off", { enabled: false, workspace: "team" })

  // Both return before any request, so no server is needed.
  const q = createHonchoCore({ directory: quiet, log: async () => {} }, f.configPath)
  expect(await q.captureUserPrompt("s1", "hello", undefined, "chat.message")).toBe(false)

  const o = createHonchoCore({ directory: off, log: async () => {} }, f.configPath)
  expect(await o.sessionStartBlock("s1")).toBeNull()
  const chat = o.toolSpecs.find((t) => t.name === "honcho_chat")
  expect(await chat.execute({ query: "anything" }, "s1")).toContain("sets enabled to false")

  // set_config can't change what the project file sets, and doesn't touch the global file trying.
  const setConfig = o.toolSpecs.find((t) => t.name === "honcho_set_config")
  const refused = JSON.parse(await setConfig.execute({ field: "workspace", value: "mine" }, "s1"))
  expect([refused.ok, refused.error]).toEqual([false, expect.stringContaining("Edit that file")])
  expect(JSON.parse(await readFile(f.configPath, "utf-8")).hosts.opencode.workspace).toBe("personal")
})

test("/honcho:import sends each transcript where its project says", async () => {
  const f = await fixture()
  const team = await f.dir("team")
  const quiet = await f.dir("quiet")
  const plain = await f.dir("plain")
  await f.project("team", { workspace: "team", sessionName: "Team" })
  await f.project("quiet", { saveMessages: false })
  const now = Date.now()
  const session = (id, directory) => ({ id, title: id, directory, timeUpdated: now })
  const source = {
    listSessions: async () => [session("a", team), session("b", quiet), session("c", plain)],
    readTranscript: async () => [{ id: "m1", role: "user", content: "hello" }],
  }
  const plan = await planOpenCodeImport({
    source,
    workspaceId: "personal",
    route: tui.importRoute(f.configPath),
    statePath: path.join(f.root, "state.json"),
  })
  expect(plan.sessions.map((s) => [s.id, s.workspaceId, s.honchoSessionKey, s.skippedReason ?? null])).toEqual([
    ["a", "team", "team", null],
    ["b", "personal", "b", expect.stringContaining("keeps messages out")],
    ["c", "personal", "c", null],
  ])
})
