import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { homedir, hostname } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import {
  CONFIG_SCHEMA_VERSION,
  DEFAULT_BASE_URL,
  configPath as sharedConfigPath,
  effectiveBlock,
  ensureFreshCredential,
  normalizeBaseUrl,
  isCloud,
  migrateHost,
  opencodeHonchoReader,
  pickCredential,
  readConfigFile,
  resolveConfig,
  type Credential,
  type HostConfig,
  type LegacyReader,
} from "@honcho-ai/harness-plugin-core"
import { ROUTING_FIELDS, asStrategy, isTrackedByGit, projectConfigFor, routingRefused, scopeDir, sharedSessionName, type ProjectSettings } from "./project.js"

/** This plugin's block in `~/.honcho/config.json`: `hosts.opencode`. */
export const HOST = "opencode"

/**
 * How opencode-honcho 0.2.1 and earlier read the file. Until `hosts.opencode` is migrated,
 * every read and write goes through it, so the plugin keeps the key, server, workspace and
 * peer (`user-<peerName>` unless `removeUserPrefix` was set) that the old version used.
 *
 * 0.2.1 kept `peerName` and `baseUrl` only at the top level and never read or wrote them under
 * `hosts.opencode`. A block that has either was written for this version (by hand from the
 * README, which shows no `schemaVersion`, or by another tool), so it is taken as it stands.
 * Re-reading it the 0.2.1 way would turn `peerName` into `user-user` and drop `baseUrl`,
 * sending a self-hosted user's key to Honcho Cloud.
 */
export const LEGACY: LegacyReader = (file, host) => {
  const hosts = isRecord(file?.hosts) ? file.hosts : {}
  const block = isRecord(hosts[host]) ? hosts[host] : null
  if (block && (typeof block.peerName === "string" || typeof block.baseUrl === "string")) {
    const own = (key: string) => (typeof block[key] === "string" && block[key] !== "" ? (block[key] as string) : undefined)
    return { apiKey: own("apiKey"), peerName: own("peerName"), workspace: own("workspace"), aiPeer: own("aiPeer"), baseUrl: own("baseUrl") }
  }
  return opencodeHonchoReader(file, host)
}

export const DEFAULTS = { workspace: "opencode", aiPeer: "opencode" } as const

/** Keys earlier versions kept in `hosts.opencode` that this one no longer reads. */
export const DEAD_HOST_KEYS = [
  "recallMode",
  "observationMode",
  "removeUserPrefix",
  "agentObserveMe",
  "linkedHosts",
  "globalOverride",
  "observation",
] as const

/** Both peers join every session with Honcho's defaults: each models itself, neither models the other. */
export const PEER_CONFIG = { observeMe: true, observeOthers: false } as const

/** Shown once when the key can't add sessions to scopes. */
export const SCOPES_DENIED_NOTICE =
  "This Honcho key can't add sessions to scopes (that needs a workspace-level key), so sessions are saved without their repo and host scopes."

/** Honcho refuses `scopes` from a key that isn't workspace-level (401 "Scope membership requires a workspace-level key"). */
export const isScopeDenied = (error: unknown): boolean => {
  const status = (error as { status?: unknown } | null)?.status
  const message = error instanceof Error ? error.message : String(error)
  return (status === 401 || status === 403) && /scope membership/i.test(message)
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export const timestampToIso = (value: unknown) => {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  return new Date(value).toISOString()
}

export const userHomeDir = () => process.env.HOME || process.env.USERPROFILE || homedir()

/** `OPENCODE_HONCHO_CONFIG_PATH` (or a plugin option), else the shared `~/.honcho/config.json`. */
export const resolveConfigPath = (override?: string) => {
  const explicit = override || process.env.OPENCODE_HONCHO_CONFIG_PATH
  return explicit ? path.resolve(explicit) : sharedConfigPath()
}

export const readConfig = (configPath: string) => readConfigFile({ HONCHO_CONFIG_PATH: configPath })

// Strips leading and trailing `-` without `/^-+|-+$/`, which CodeQL flags as a polynomial regex.
const trimDashes = (value: string) => {
  let start = 0
  let end = value.length
  while (start < end && value[start] === "-") start++
  while (end > start && value[end - 1] === "-") end--
  return value.slice(start, end)
}

/** Honcho ids allow letters, digits, `_` and `-`; anything else becomes `-`. */
export const toHonchoId = (value: string, fallback: string) =>
  trimDashes(value.trim().replace(/[^A-Za-z0-9_-]+/g, "-")) || fallback

/** The Honcho session for an OpenCode session: its own id, sanitized. */
export const honchoSessionId = (openCodeSessionId: string) => toHonchoId(openCodeSessionId, "session")

type Env = Record<string, string | undefined>

const envValue = (env: Env, name: string) => env[name]?.trim() || ""

/**
 * Env names 0.2.1 read, still honoured with 0.2.1's precedence: [old name, new name, hosts.opencode field].
 * The old name applies only while the new one is unset, and beats the file, as it did in 0.2.1. It is
 * read on every start and never written to the file, so a value set per project stays per project.
 */
export const OLD_ENV = [["HONCHO_WORKSPACE_ID", "HONCHO_WORKSPACE", "workspace"]] as const

// HONCHO_URL is the Honcho SDK's own name for the server, so it stays a synonym of HONCHO_BASE_URL.
const configEnv = (env: Env = process.env): Env => {
  const out: Env = { ...env, HONCHO_BASE_URL: env.HONCHO_BASE_URL || env.HONCHO_URL }
  for (const [oldName, newName] of OLD_ENV) {
    if (!envValue(env, newName) && envValue(env, oldName)) out[newName] = envValue(env, oldName)
  }
  return out
}

/** One line per old env name supplying a setting this start (its new name unset), else empty. */
export const legacyEnvNotices = (env: Env = process.env) =>
  OLD_ENV.flatMap(([oldName, newName, field]) => {
    const value = envValue(env, oldName)
    if (!value || envValue(env, newName)) return []
    return [
      `${oldName}=${value} is in effect; rename it to ${newName}, or unset it and set ${field} in hosts.${HOST} to use one ${field} everywhere.`,
    ]
  })

export type Settings = {
  configPath: string
  peerName: string
  workspace: string
  aiPeer: string
  /** Honcho API origin; the SDK appends `/v3`. */
  baseUrl: string
  /** Bearer to send. Empty only for a self-hosted Honcho without auth. */
  token: string
  auth: Omit<Credential, "token"> | null
  /** A credential, or a self-hosted baseUrl (which may run without auth). */
  configured: boolean
  /** Problems in the config file; `honcho doctor` fixes them. */
  warnings: string[]
  /** Old env names supplying a setting this start, each with its new name (`legacyEnvNotices`). */
  legacyEnv: string[]
  /** Session link for a self-hosted server, with `{workspace}` and `{session}` (see `sessionUrl`). */
  dashboardUrl?: string
  /** The project's `.honcho/config.json`, when one applies, and the settings it sets. */
  project: { path: string; root: string; sets: (keyof ProjectSettings)[]; credential: boolean; refused?: string } | null
  /** False when the project file turns the plugin off. */
  enabled: boolean
  /** False when the project file keeps messages out of Honcho (or turns the plugin off). */
  saveMessages: boolean
  /** True when subagent sessions should not be saved or imported and their Honcho tools are off. */
  skipSubagents: boolean
  /** The Honcho session every chat here shares, or null for one per chat. */
  sharedSession: string | null
  /** The directory whose repository names the repo scope. */
  scopeDir?: string
  /** The global server, for notices about a project that sends memory elsewhere. */
  globalBaseUrl: string
}

/** Session names as claude-honcho and codex-honcho write them, so a project's shared session is the same one in each. */
export const sessionSlug = (value: string) => value.toLowerCase().replace(/[^a-z0-9_-]/g, "-")

/** The Honcho session for an OpenCode session: the project's shared one, else its own id. */
export const honchoSessionFor = (s: Pick<Settings, "sharedSession">, openCodeSessionId: string) =>
  s.sharedSession ?? honchoSessionId(openCodeSessionId)

/** `sessionStrategy` from hosts.opencode once migrated (0.2.1's value is dropped on upgrade). */
const globalStrategy = (file: Record<string, unknown>) => {
  const block = isRecord(file.hosts) && isRecord(file.hosts[HOST]) ? file.hosts[HOST] : {}
  return typeof block.schemaVersion === "number" && block.schemaVersion >= CONFIG_SCHEMA_VERSION ? asStrategy(block.sessionStrategy) : undefined
}

/**
 * Settings for this plugin, highest wins: `HONCHO_*` env → the project's `.honcho/config.json` (for `cwd`)
 * → `hosts.opencode` → defaults. With `refresh`, an OAuth grant near expiry is refreshed first.
 */
export const loadSettings = async (configPath: string, { refresh = true, cwd }: { refresh?: boolean; cwd?: string } = {}): Promise<Settings> => {
  const env = configEnv()
  const file = readConfig(configPath)
  const resolved = resolveConfig(file, { host: HOST, env, defaults: DEFAULTS, legacy: LEGACY })
  const strategy = globalStrategy(file)
  const home = userHomeDir()
  const project = cwd ? projectConfigFor(cwd, HOST, home, configPath) : null
  // A file the user can't be shown to own alone (a clone ships tracked ones) can't pick the server or its key.
  const refused = project && ROUTING_FIELDS.some((key) => project.settings[key] !== undefined) ? routingRefused(project.path, home) : null
  const own: ProjectSettings = { ...project?.settings }
  if (refused) for (const key of ROUTING_FIELDS) delete own[key]
  const pick = (key: "peerName" | "workspace" | "aiPeer", envName: string) => (envValue(env, envName) ? resolved[key] : (own[key] ?? resolved[key]))
  const globalUrl = resolved.baseUrl
  const baseUrl = envValue(env, "HONCHO_BASE_URL") ? globalUrl : (own.baseUrl ?? globalUrl)
  const same = baseUrl === globalUrl
  // A key goes only to its own server: the project's to the one its file names, HONCHO_API_KEY and the global file's to the global one.
  const projectKey = own.apiKey && baseUrl === (own.baseUrl ?? globalUrl) && !(same && envValue(env, "HONCHO_API_KEY")) ? own.apiKey : undefined
  const credentialEnv = same ? env : { ...env, HONCHO_API_KEY: undefined }
  let credential: Credential | null = projectKey
    ? { token: projectKey, source: "apiKey" }
    : refresh
      ? await ensureFreshCredential({ path: configPath, host: HOST, baseUrl, env: credentialEnv, legacy: LEGACY })
      : pickCredential(file, { host: HOST, baseUrl, env: credentialEnv, legacy: LEGACY })
  if (!projectKey && credential?.source === "apiKey" && !same) credential = null
  const peerName = toHonchoId(pick("peerName", "HONCHO_PEER_NAME"), "user")
  const aiPeer = toHonchoId(pick("aiPeer", "HONCHO_AI_PEER"), DEFAULTS.aiPeer)
  const warnings = [...resolved.warnings]
  if (peerName === aiPeer) {
    warnings.push(`peerName and aiPeer are both "${peerName}"; set different values in hosts.${HOST} so the user and the assistant stay separate peers.`)
  }
  const { token, ...auth } = credential ?? { token: "" }
  // A link stays with its server, like a key; the project's applies only to a server of its own.
  const block = effectiveBlock(file, HOST, LEGACY)
  const globalLink =
    typeof block.dashboardUrl === "string" && block.dashboardUrl.trim() && typeof block.baseUrl === "string" && normalizeBaseUrl(block.baseUrl) === globalUrl
      ? block.dashboardUrl.trim()
      : undefined
  const dashboardUrl = isCloud(baseUrl) ? undefined : same ? globalLink : own.baseUrl === baseUrl ? own.dashboardUrl : undefined
  const shared = cwd ? sharedSessionName(project, cwd, strategy) : null
  const enabled = own.enabled !== false
  const skipSubagents = own.skipSubagents ?? ((block as Record<string, unknown>).skipSubagents === true)
  return {
    configPath,
    peerName,
    workspace: toHonchoId(pick("workspace", "HONCHO_WORKSPACE"), DEFAULTS.workspace),
    aiPeer,
    baseUrl,
    token,
    auth: credential ? (auth as Omit<Credential, "token">) : null,
    configured: (Boolean(credential) || !isCloud(baseUrl)) && peerName !== aiPeer,
    warnings,
    legacyEnv: legacyEnvNotices(),
    ...(dashboardUrl ? { dashboardUrl } : {}),
    project: project
      ? {
          path: project.path,
          root: project.root,
          sets: Object.keys(own) as (keyof ProjectSettings)[],
          credential: Boolean(projectKey),
          ...(refused ? { refused } : {}),
        }
      : null,
    enabled,
    saveMessages: enabled && own.saveMessages !== false,
    skipSubagents,
    sharedSession: shared ? sessionSlug(shared) : null,
    ...(cwd ? { scopeDir: scopeDir(project, cwd, strategy) } : {}),
    globalBaseUrl: globalUrl,
  }
}

/** What the project file does that the user should see: memory goes to another server, git tracks it, or it lacks a key. */
export const projectNotices = (s: Settings): string[] => {
  if (!s.project) return []
  const notes: string[] = []
  if (s.project.refused) {
    notes.push(`${s.project.path} ${s.project.refused}, so its server settings (${ROUTING_FIELDS.join(", ")}) are ignored and this project's memory goes to ${s.baseUrl}.`)
  } else if (s.baseUrl !== s.globalBaseUrl) {
    notes.push(
      s.auth || !isCloud(s.baseUrl)
        ? `${s.project.path} sends this project's memory to ${s.baseUrl}, not ${s.globalBaseUrl}.`
        : `${s.project.path} points this project at ${s.baseUrl} but has no apiKey for it. Add "apiKey" to that file: the global credential is only sent to ${s.globalBaseUrl}.`,
    )
  }
  if (isTrackedByGit(s.project.path)) notes.push(`${s.project.path} is tracked by git. Keep it out of the repository: add .honcho/ to .gitignore.`)
  return notes
}

/** Where a Honcho session opens: app.honcho.dev on Honcho Cloud, else `dashboardUrl` filled in, or null. */
export const sessionUrl = (s: Pick<Settings, "baseUrl" | "workspace" | "dashboardUrl">, session: string): string | null => {
  const workspace = encodeURIComponent(s.workspace)
  if (isCloud(s.baseUrl)) return `https://app.honcho.dev/explore?workspace=${workspace}&view=sessions&session=${encodeURIComponent(session)}`
  // Printed and clickable, so only a parsed http(s) URL with no credentials in it is returned.
  if (!s.dashboardUrl || /[\s\u0000-\u001f\u007f-\u009f]/.test(s.dashboardUrl)) return null
  try {
    const url = new URL(s.dashboardUrl.replaceAll("{workspace}", workspace).replaceAll("{session}", encodeURIComponent(session)))
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password ? url.href : null
  } catch {
    return null
  }
}

/** `hosts.opencode` as saved, without migrating it. */
export const savedHostBlock = (configPath: string): Record<string, unknown> => {
  const hosts = readConfig(configPath).hosts
  return isRecord(hosts) && isRecord(hosts[HOST]) ? hosts[HOST] : {}
}

/** Settings a user can change in hosts.opencode (besides signing in). */
export const HOST_FIELDS = ["peerName", "workspace", "aiPeer", "baseUrl", "apiKey", "dashboardUrl"] as const
export type HostField = (typeof HOST_FIELDS)[number]
export type HostPatch = Partial<HostConfig> & { dashboardUrl?: string }

/** A hosts.opencode patch for one field. Blank removes the key; a new server drops the old one's `dashboardUrl`. */
export const hostFieldPatch = (field: HostField, raw: string, saved: Record<string, unknown> = {}): HostPatch => {
  const value = raw.trim()
  if (field === "baseUrl") {
    const url = value ? normalizeBaseUrl(value) : ""
    const next = url && url !== DEFAULT_BASE_URL ? url : undefined
    const previous = typeof saved.baseUrl === "string" && saved.baseUrl ? normalizeBaseUrl(saved.baseUrl) : undefined
    return { baseUrl: next, ...(next !== previous ? { dashboardUrl: undefined } : {}) }
  }
  return { [field]: value || undefined }
}

/** Names 0.2.1 lowercased (`HomeOpencode` sent as `homeopencode`); the upgrade keeps them, so say why. */
const lowercasedNotices = (before: Record<string, unknown>, after: Record<string, unknown>) =>
  (["workspace", "aiPeer"] as const).flatMap((field) => {
    const typed = before[field]
    const wanted = typeof typed === "string" && !typed.includes("${") ? toHonchoId(typed, "") : ""
    const kept = after[field]
    if (!wanted || wanted === kept || wanted.toLowerCase() !== kept) return []
    return [
      `opencode-honcho 0.2.1 used ${field} "${wanted}" as "${kept}", so hosts.${HOST} now says "${kept}" and your memory stays where it is. To use "${wanted}" instead, set ${field} to it; it won't have what was saved under "${kept}".`,
    ]
  })

/**
 * Write what opencode-honcho 0.2.1 was using into `hosts.opencode`, once, and drop the keys
 * this version no longer reads. Leaves the top level and other hosts' blocks alone. Returns
 * the settings it moved or removed (empty when the block is already current) and notices.
 */
export const migrateConfig = async (configPath: string): Promise<{ changed: string[]; notices: string[] }> => {
  try {
    // 0.2.1 wrote its own sessionStrategy values; this version reads only per-repo and per-directory, set after upgrading.
    const before = savedHostBlock(configPath)
    const upgrading = !(typeof before.schemaVersion === "number" && before.schemaVersion >= CONFIG_SCHEMA_VERSION)
    const changed = await migrateHost(configPath, HOST, upgrading ? [...DEAD_HOST_KEYS, "sessionStrategy"] : DEAD_HOST_KEYS, LEGACY)
    return { changed, notices: lowercasedNotices(before, savedHostBlock(configPath)) }
  } catch {
    // Never block a session on this; the next start tries again.
    return { changed: [], notices: [] }
  }
}

const execFileAsync = promisify(execFile)

/** Repository name for `cwd`, shared by every linked worktree; the directory name outside git. */
export const repoName = async (cwd: string) => {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--git-common-dir"], { cwd, timeout: 5000 })
    const dir = path.resolve(cwd, stdout.trim())
    return path.basename(dir) === ".git" ? path.basename(path.dirname(dir)) : path.basename(dir).replace(/\.git$/, "")
  } catch {
    return path.basename(path.resolve(cwd))
  }
}

const scopeName = (value: string) => value.toLowerCase().replace(/[^a-z0-9_-]/g, "-")

/** Scopes a new session joins: the repository of `dir` (see `Settings.scopeDir`) and this machine's short hostname. */
export const sessionScopes = async (dir: string) => {
  const names = [await repoName(dir), hostname().split(".")[0]].map(scopeName).filter((name) => /[a-z0-9]/.test(name))
  return [...new Set(names)]
}

// Under Honcho's 25k-char per-message cap, with room for the [Part i/N] prefix.
const MAX_MESSAGE_CHARS = 24_000

/**
 * Split a long message into `[Part i/N]` chunks at line or word boundaries. Never truncates:
 * with the prefixes removed, the parts concatenate back to the input byte for byte.
 */
export const chunkContent = (content: string, maxSize = MAX_MESSAGE_CHARS): string[] => {
  if (content.length <= maxSize) return [content]
  const chunks: string[] = []
  let remaining = content
  while (remaining.length > 0) {
    if (remaining.length <= maxSize) {
      chunks.push(remaining)
      break
    }
    let split = remaining.lastIndexOf("\n", maxSize)
    if (split < maxSize * 0.25) split = remaining.lastIndexOf(" ", maxSize)
    if (split < maxSize * 0.25) split = maxSize
    chunks.push(remaining.slice(0, split))
    remaining = remaining.slice(split)
  }
  return chunks.map((chunk, index) => `[Part ${index + 1}/${chunks.length}] ${chunk}`)
}

// "/compact", "/honcho:status", "/review 12". A prompt that opens with an absolute path
// ("/tmp is full") is text, so a name that exists at the filesystem root is not a command.
const SLASH_COMMAND = /^\/([\w:-]+)(?:\s|$)/

export const isSlashCommand = (prompt: string) => {
  const name = SLASH_COMMAND.exec(prompt.trim())?.[1]
  if (!name) return false
  return name.includes(":") || !existsSync(`/${name}`)
}
