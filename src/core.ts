import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { homedir, hostname } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import {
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
  saveHost,
  type Credential,
  type HostConfig,
  type LegacyReader,
} from "@honcho-ai/harness-plugin-core"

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
  "sessionStrategy",
  "removeUserPrefix",
  "agentObserveMe",
  "linkedHosts",
  "globalOverride",
  "observation",
] as const

/** Both peers join every session with Honcho's defaults: each models itself, neither models the other. */
export const PEER_CONFIG = { observeMe: true, observeOthers: false } as const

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

// HONCHO_URL is the Honcho SDK's own name for the server, so it stays a synonym of HONCHO_BASE_URL.
const configEnv = () => ({
  ...process.env,
  HONCHO_BASE_URL: process.env.HONCHO_BASE_URL || process.env.HONCHO_URL,
})

type Env = Record<string, string | undefined>

/**
 * Env names 0.2.1 read and this version doesn't: [old name, new name, hosts.opencode field].
 * `migrateConfig` copies an old name's value into the file once; after that only the file and
 * the new name are read.
 */
export const OLD_ENV = [["HONCHO_WORKSPACE_ID", "HONCHO_WORKSPACE", "workspace"]] as const

/** Prefix `migrateConfig` uses for an env var it copied, e.g. `env:HONCHO_WORKSPACE_ID`. */
export const ENV_CHANGE = "env:"

const envValue = (env: Env, name: string) => env[name]?.trim() || ""

const hostBlockOf = (file: Record<string, unknown>): Record<string, unknown> => {
  const hosts = file.hosts
  const block = hosts && typeof hosts === "object" ? (hosts as Record<string, unknown>)[HOST] : undefined
  return block && typeof block === "object" && !Array.isArray(block) ? (block as Record<string, unknown>) : {}
}

/**
 * Copy each old env var into `hosts.opencode` once. On the start that migrates the block, the old
 * var wins over the file, as it did in 0.2.1; later, it only fills a field the block lacks. Skipped
 * while the new name is set. Returns the old names it copied.
 */
const transferOldEnv = async (configPath: string, env: Env, upgrading: boolean): Promise<string[]> => {
  const copied: string[] = []
  for (const [oldName, newName, field] of OLD_ENV) {
    const value = envValue(env, oldName)
    if (!value || envValue(env, newName)) continue
    const current = hostBlockOf(readConfig(configPath))[field]
    if (current === value || (!upgrading && typeof current === "string" && current.trim())) continue
    await saveHost(configPath, HOST, { [field]: value }, LEGACY)
    copied.push(`${ENV_CHANGE}${oldName}`)
  }
  return copied
}

/** The nearest `.envrc` from `dir` up, else null: an old var there may be set for one project only. */
export const findEnvrc = (dir: string): string | null => {
  let current = path.resolve(dir)
  for (;;) {
    const candidate = path.join(current, ".envrc")
    if (existsSync(candidate)) return candidate
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/** The notice for the old env vars `migrateConfig` just copied (its `env:` entries), else null. */
export const envTransferNotice = (changed: string[], configPath: string, cwd: string, env: Env = process.env) => {
  const lines = OLD_ENV.filter(([oldName]) => changed.includes(`${ENV_CHANGE}${oldName}`)).map(
    ([oldName, , field]) => `${oldName}=${envValue(env, oldName)} → hosts.${HOST}.${field}`,
  )
  if (!lines.length) return null
  const envrc = findEnvrc(cwd)
  return [
    `Moved old Honcho env vars into ${configPath}: ${lines.join(", ")}.`,
    "They are no longer read; you can delete them.",
    envrc ? `${envrc} may set them for this project only; if so, rename them there to their new names.` : "",
  ]
    .filter(Boolean)
    .join(" ")
}

/** One line per old env var that is set but no longer matches the file, else empty. */
export const staleEnvNotices = (configPath: string, env: Env = process.env) => {
  const block = hostBlockOf(readConfig(configPath))
  return OLD_ENV.flatMap(([oldName, newName, field]) => {
    const value = envValue(env, oldName)
    const current = typeof block[field] === "string" ? (block[field] as string).trim() : ""
    if (!value || envValue(env, newName) || value === current) return []
    return [
      `${oldName}=${value} is no longer read (hosts.${HOST}.${field} is "${current}"). To use it here, rename it to ${newName} in this shell or .envrc.`,
    ]
  })
}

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

/**
 * Write what opencode-honcho 0.2.1 was using into `hosts.opencode`, once, and drop the keys
 * this version no longer reads; then copy old env vars (`OLD_ENV`) into the block. Leaves the
 * top level and other hosts' blocks alone. Returns the settings it moved or removed, plus
 * `env:<OLD_NAME>` for each env var it copied; empty when everything is already current.
 */
export const migrateConfig = async (configPath: string, env: Env = process.env): Promise<string[]> => {
  try {
    const upgrading = hostBlockOf(readConfig(configPath)).schemaVersion === undefined
    const changed = await migrateHost(configPath, HOST, DEAD_HOST_KEYS, LEGACY)
    return [...changed, ...(await transferOldEnv(configPath, env, upgrading))]
  } catch {
    // Never block a session on this; the next start tries again.
    return []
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
