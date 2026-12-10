import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { homedir, hostname } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import {
  CONFIG_SCHEMA_VERSION,
  DEFAULT_BASE_URL,
  configPath as sharedConfigPath,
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

/** This plugin's block in `~/.honcho/config.json`: `hosts.opencode`. */
export const HOST = "opencode"

/** A `hosts.opencode` block with `peerName` or `baseUrl`, which 0.2.1 never wrote there (see `LEGACY`). */
const writtenForThisVersion = (block: Record<string, unknown>) => typeof block.peerName === "string" || typeof block.baseUrl === "string"

/**
 * How opencode-honcho 0.2.1 and earlier read the file. Until `hosts.opencode` is migrated,
 * every read and write goes through it, so the plugin keeps the key, server and peer
 * (`user-<peerName>` unless `removeUserPrefix` was set) that the old version used, and the
 * workspace and aiPeer as written (0.2.1 lowercased them).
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
  if (block && writtenForThisVersion(block)) {
    const own = (key: string) => (typeof block[key] === "string" && block[key] !== "" ? (block[key] as string) : undefined)
    return { apiKey: own("apiKey"), peerName: own("peerName"), workspace: own("workspace"), aiPeer: own("aiPeer"), baseUrl: own("baseUrl") }
  }
  // 0.2.1 lowercased `workspace` and `aiPeer`; Honcho ids allow capitals, so they move over as written (#64).
  const typed = (key: string) =>
    block && typeof block[key] === "string" && !block[key].includes("${") ? toHonchoId(block[key], "") || undefined : undefined
  const old = opencodeHonchoReader(file, host)
  return { ...old, workspace: typed("workspace") ?? old.workspace, aiPeer: typed("aiPeer") ?? old.aiPeer }
}

export const DEFAULTS = { workspace: "opencode", aiPeer: "opencode" } as const

/** Keys earlier versions kept in `hosts.opencode` that this one no longer reads. */
export const DEAD_HOST_KEYS = [
  "recallMode",
  "observationMode",
  "sessionStrategy",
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
}

/**
 * Settings for this plugin, highest wins: `HONCHO_*` env → `hosts.opencode` → defaults.
 * Nothing is read from the top level. With `refresh`, an OAuth grant near expiry is
 * refreshed first, so call this before each batch of requests.
 */
export const loadSettings = async (configPath: string, { refresh = true } = {}): Promise<Settings> => {
  const env = configEnv()
  const file = readConfig(configPath)
  const resolved = resolveConfig(file, { host: HOST, env, defaults: DEFAULTS, legacy: LEGACY })
  const credential = refresh
    ? await ensureFreshCredential({ path: configPath, host: HOST, baseUrl: resolved.baseUrl, env, legacy: LEGACY })
    : pickCredential(file, { host: HOST, baseUrl: resolved.baseUrl, env, legacy: LEGACY })
  const peerName = toHonchoId(resolved.peerName, "user")
  const aiPeer = toHonchoId(resolved.aiPeer, DEFAULTS.aiPeer)
  const warnings = [...resolved.warnings]
  if (peerName === aiPeer) {
    warnings.push(`peerName and aiPeer are both "${peerName}"; set different values in hosts.${HOST} so the user and the assistant stay separate peers.`)
  }
  const { token, ...auth } = credential ?? { token: "" }
  return {
    configPath,
    peerName,
    workspace: toHonchoId(resolved.workspace, DEFAULTS.workspace),
    aiPeer,
    baseUrl: resolved.baseUrl,
    token,
    auth: credential ? (auth as Omit<Credential, "token">) : null,
    configured: (Boolean(credential) || !isCloud(resolved.baseUrl)) && peerName !== aiPeer,
    warnings,
    legacyEnv: legacyEnvNotices(),
  }
}

/** Settings a user can change in hosts.opencode (besides signing in). */
export const HOST_FIELDS = ["peerName", "workspace", "aiPeer", "baseUrl", "apiKey"] as const
export type HostField = (typeof HOST_FIELDS)[number]

/** A hosts.opencode patch for one field. Blank removes the key; so does Honcho cloud's own URL. */
export const hostFieldPatch = (field: HostField, raw: string): Partial<HostConfig> => {
  const value = raw.trim()
  if (field === "baseUrl") {
    const url = value ? normalizeBaseUrl(value) : ""
    return { baseUrl: url && url !== DEFAULT_BASE_URL ? url : undefined }
  }
  return { [field]: value || undefined }
}

/** `hosts.opencode` as it stands in the file. */
const savedBlock = (configPath: string): Record<string, unknown> => {
  const hosts = readConfig(configPath).hosts
  return isRecord(hosts) && isRecord(hosts[HOST]) ? hosts[HOST] : {}
}

const isMigrated = (block: Record<string, unknown>) =>
  typeof block.schemaVersion === "number" && block.schemaVersion >= CONFIG_SCHEMA_VERSION

/**
 * 0.2.1 lowercased `workspace` and `aiPeer`, so `HomeOpencode` saved memory to `homeopencode`. The upgrade
 * moves them over as written (#64); this says where what was saved before is, for each one with capitals.
 */
const lowercasedNotices = (block: Record<string, unknown>) =>
  (["workspace", "aiPeer"] as const).flatMap((field) => {
    const value = typeof block[field] === "string" ? toHonchoId(block[field] as string, "") : ""
    const old = value.toLowerCase()
    if (value === old) return []
    return [
      `Versions before 0.3.0 lowercased ${field} "${value}" to "${old}". It is now used as written, so what was saved before this upgrade is under "${old}"; set ${field} in hosts.${HOST} to "${old}" to keep using that.`,
    ]
  })

/**
 * Write what opencode-honcho 0.2.1 was using into `hosts.opencode`, once, and drop the keys
 * this version no longer reads. Leaves the top level and other hosts' blocks alone. Returns
 * the settings it moved or removed (empty when the block is already current), and notices
 * for the user when this call migrated the block.
 */
export const migrateConfig = async (configPath: string): Promise<{ changed: string[]; notices: string[] }> => {
  try {
    const before = savedBlock(configPath)
    const changed = await migrateHost(configPath, HOST, DEAD_HOST_KEYS, LEGACY)
    const after = savedBlock(configPath)
    const fromV021 = !isMigrated(before) && !writtenForThisVersion(before) && isMigrated(after)
    return { changed, notices: fromV021 ? lowercasedNotices(after) : [] }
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

/** Scopes a new session joins: its repository and this machine's short hostname. */
export const sessionScopes = async (cwd: string) => {
  const names = [await repoName(cwd), hostname().split(".")[0]].map(scopeName).filter((name) => /[a-z0-9]/.test(name))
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
