import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import { normalizeBaseUrl } from "@honcho-ai/harness-plugin-core"

/** What a project's `.honcho/config.json` can set, as claude-honcho and codex-honcho read it. Unset falls back to the global file. */
export type ProjectSettings = {
  workspace?: string
  peerName?: string
  aiPeer?: string
  baseUrl?: string
  apiKey?: string
  /** Session link for the project's own server, not the global one. */
  dashboardUrl?: string
  /** Every chat in the project shares this Honcho session. */
  sessionName?: string
  /** `per-repo` or `per-directory` share one session; anything else keeps one per chat. */
  sessionStrategy?: string
  /** Each git repository inside the project gets its own repo scope (and session, with `per-repo`). */
  splitSubmodules?: boolean
  /** `false` turns the plugin off for the project. */
  enabled?: boolean
  /** `false` keeps the project's messages out of Honcho, live and on import. */
  saveMessages?: boolean
  /** `true` skips subagent sessions entirely: no save or import, and no Honcho tools there. */
  skipSubagents?: boolean
}

export type ProjectConfig = {
  /** The file itself. */
  path: string
  /** The directory holding `.honcho/`. */
  root: string
  settings: ProjectSettings
}

export type SessionStrategy = "per-repo" | "per-directory"

export const asStrategy = (value: unknown): SessionStrategy | undefined =>
  value === "per-repo" || value === "per-directory" ? value : undefined

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const str = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined)
const bool = (value: unknown) => (typeof value === "boolean" ? value : undefined)

/** Settings for `host` from a parsed project file: `hosts.<host>` wins over the flat field. */
export const readProjectSettings = (file: unknown, host: string): ProjectSettings => {
  const flat = isRecord(file) ? file : {}
  const hosts = isRecord(flat.hosts) ? flat.hosts : {}
  const block = isRecord(hosts[host]) ? hosts[host] : {}
  const pick = (key: string) => (block[key] !== undefined ? block[key] : flat[key])
  const baseUrl = str(pick("baseUrl"))
  const settings: ProjectSettings = {
    workspace: str(pick("workspace")),
    peerName: str(pick("peerName")),
    aiPeer: str(pick("aiPeer")),
    baseUrl: baseUrl ? normalizeBaseUrl(baseUrl) : undefined,
    apiKey: str(pick("apiKey")),
    dashboardUrl: str(pick("dashboardUrl")),
    sessionName: str(pick("sessionName")),
    sessionStrategy: str(pick("sessionStrategy")),
    splitSubmodules: bool(pick("splitSubmodules")),
    enabled: bool(pick("enabled")),
    saveMessages: bool(pick("saveMessages")),
    skipSubagents: bool(pick("skipSubagents")),
  }
  for (const key of Object.keys(settings) as (keyof ProjectSettings)[]) {
    if (settings[key] === undefined) delete settings[key]
  }
  return settings
}

// HOME or the config path can run through a symlink (/var → /private/var on macOS).
const sameLocation = (a: string, b: string) => {
  if (a === b) return true
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return false
  }
}

const ownedByUser = (file: string) => {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined
  return uid === undefined || statSync(file).uid === uid
}

/** The nearest `.honcho/config.json` at or above `cwd`, below `home`; never the global file or another user's (a shared /tmp can't route memory). */
export const findProjectFile = (cwd: string, home: string, globalPath: string): string | null => {
  try {
    for (let dir = path.resolve(cwd), i = 0; i < 128; dir = path.dirname(dir), i++) {
      if (sameLocation(dir, home)) return null
      const file = path.join(dir, ".honcho", "config.json")
      if (existsSync(file) && !sameLocation(file, globalPath) && ownedByUser(file)) return file
      if (path.dirname(dir) === dir) return null
    }
  } catch {
    // An unreadable path has no project file.
  }
  return null
}

/** The project file for `cwd` with `host`'s settings, or null when there is none or it isn't valid JSON. */
export const projectConfigFor = (cwd: string, host: string, home: string, globalPath: string): ProjectConfig | null => {
  const file = findProjectFile(cwd, home, globalPath)
  if (!file) return null
  try {
    return { path: file, root: path.dirname(path.dirname(file)), settings: readProjectSettings(JSON.parse(readFileSync(file, "utf-8")), host) }
  } catch {
    return null
  }
}

const tracked = new Map<string, boolean | null>()

/** Whether git tracks the file: null when git can't say (no git, a timeout). False outside any repository. Once per file per process. */
const gitTracks = (file: string): boolean | null => {
  if (tracked.has(file)) return tracked.get(file) ?? null
  const root = path.dirname(path.dirname(file))
  let known: boolean | null = false
  if (findNearestGitRoot(root)) {
    try {
      execFileSync("git", ["ls-files", "--error-unmatch", "--", path.join(".honcho", path.basename(file))], { cwd: root, stdio: "ignore", timeout: 3000 })
      known = true
    } catch (error) {
      // --error-unmatch exits 1 for an untracked file; anything else is git failing to answer.
      known = (error as { status?: number | null }).status === 1 ? false : null
    }
  }
  tracked.set(file, known)
  return known
}

/** The file can hold a key, so it belongs in .gitignore. */
export const isTrackedByGit = (file: string) => gitTracks(file) === true

/** What picks the server and its key: only the user's own, untracked file may set them. */
export const ROUTING_FIELDS = ["baseUrl", "apiKey", "dashboardUrl"] as const

const inside = (file: string, dir: string) => {
  const rel = path.relative(dir, file)
  return rel !== "" && rel.split(path.sep)[0] !== ".." && !path.isAbsolute(rel)
}

// A symlinked `.honcho` or file can point at a tracked file that git won't name by this path.
const linked = (file: string) => {
  try {
    return realpathSync(file) !== path.join(realpathSync(path.dirname(path.dirname(file))), ".honcho", path.basename(file))
  } catch {
    return true
  }
}

/** Why the file may not pick the server, or null. Fails closed: a clone ships tracked files, and without uids (Windows) only home is the user's own. */
export const routingRefused = (file: string, home: string): string | null => {
  if (typeof process.getuid !== "function" && !inside(file, home)) return "is outside your home folder"
  if (linked(file)) return "is reached through a symlink"
  const tracks = gitTracks(file)
  return tracks === false ? null : tracks ? "is tracked by git" : "couldn't be checked with git"
}

/** The nearest directory at or above `cwd` holding `.git` (worktrees and submodules have a file), never above `stop`. */
export const findNearestGitRoot = (cwd: string, stop?: string): string | null => {
  try {
    let dir = path.resolve(cwd)
    const boundary = stop ? path.resolve(stop) : path.parse(dir).root
    const rel = path.relative(boundary, dir)
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null
    for (let i = 0; i < 128; i++) {
      if (existsSync(path.join(dir, ".git"))) return dir
      if (dir === boundary || path.dirname(dir) === dir) return null
      dir = path.dirname(dir)
    }
  } catch {
    // An unreadable path is in no repository.
  }
  return null
}

/** The strategy that names a project's shared session: its own, else the global one when it names no session itself. */
const projectStrategy = (project: ProjectConfig, global?: SessionStrategy) =>
  project.settings.sessionName || project.settings.sessionStrategy ? project.settings.sessionStrategy : global

/** The directory whose repository names a session's repo scope: the project root, or the git repository inside it. */
export const scopeDir = (project: ProjectConfig | null, cwd: string, global?: SessionStrategy) => {
  if (!project) return cwd
  const split = project.settings.splitSubmodules === true || projectStrategy(project, global) === "per-repo"
  return split ? (findNearestGitRoot(cwd, project.root) ?? project.root) : project.root
}

/** The Honcho session every chat in `cwd` shares, unsanitized, or null for one per chat. */
export const sharedSessionName = (project: ProjectConfig | null, cwd: string, global?: SessionStrategy): string | null => {
  if (project) {
    if (project.settings.sessionName) return project.settings.sessionName
    return asStrategy(projectStrategy(project, global)) ? path.basename(scopeDir(project, cwd, global)) : null
  }
  if (!global) return null
  const dir = path.resolve(cwd)
  return path.basename(global === "per-repo" ? (findNearestGitRoot(dir) ?? dir) : dir)
}
