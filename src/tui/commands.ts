import {
  DEFAULT_BASE_URL,
  OAuthError,
  isCloud,
  normalizeBaseUrl,
  pollForToken,
  requestDeviceCode,
  saveGrant,
  saveHost,
  suggestPeerName,
} from "@honcho-ai/harness-plugin-core"
import { OAUTH_CLIENT_ID, createHonchoClient } from "../honcho-client.js"
import { NO_CREDENTIAL, PROJECT_OFF, executeOpenCodeImport, planOpenCodeImport, type ImportRoute, type ImportTarget } from "../import.js"
import {
  HOST,
  HOST_FIELDS,
  SCOPES_DENIED_NOTICE,
  honchoSessionFor,
  hostFieldPatch,
  isRecord,
  savedHostBlock,
  sessionUrl,
  loadSettings,
  migrateConfig,
  projectNotices,
  readConfig,
  resolveConfigPath,
  LEGACY,
  type HostField,
  type HostPatch,
  type Settings,
} from "../core.js"
import { pauseMessage, pauseReason, watchPause } from "../pause.js"
import type { TuiCommandSpec, TuiSession } from "./dialogs.js"

export { resolveConfigPath }

/** Settings after moving an older config into hosts.opencode, the same way the runtime does; `cwd` picks the project file. */
const currentSettings = async (refresh = false, cwd?: string) => {
  const configPath = resolveConfigPath()
  await migrateConfig(configPath)
  return loadSettings(configPath, { refresh, cwd })
}

/** The honcho CLI's own browser sign-in, which OpenCode can't use. */
const hasCliOnlySignIn = (file: Record<string, unknown>) => {
  const grant = (v: unknown) => isRecord(v) && typeof v.accessToken === "string" && v.accessToken !== ""
  const hosts = isRecord(file.hosts) ? file.hosts : {}
  return grant(file.oauth) || (isRecord(hosts["honcho-cli"]) && grant(hosts["honcho-cli"].oauth))
}

/** Why memory is off or paused, for a toast at launch; undefined when it is on. */
export const launchNotice = (s: Settings): string | undefined => {
  if (s.enabled === false) return undefined
  const auth = s.auth
  if (auth?.source === "oauth" && (auth.reauthRequired || (auth.expired && !auth.error))) {
    return "Your Honcho sign-in has expired, so nothing is being saved. Run /honcho:login to sign in again."
  }
  if (s.configured) {
    const reason = pauseReason(s.configPath)
    return reason && pauseMessage(reason)
  }
  if (auth || !isCloud(s.baseUrl)) return `peerName and aiPeer are both "${s.peerName}", so nothing is being saved. Set different values with /honcho:config.`
  if (hasCliOnlySignIn(readConfig(s.configPath))) {
    return "The Honcho CLI is signed in, but OpenCode needs its own sign-in. Run /honcho:login."
  }
  return "Honcho memory is off for OpenCode. Run /honcho:login, or /honcho:setup to use an API key."
}

/** Shows `launchNotice` when the TUI starts and any pause after that, so memory never stops without the user seeing why. */
export const notifyWhenOff = (toast: (message: string) => void, cwd?: string) => {
  void notifyAtLaunch(toast, cwd)
  return watchPause(resolveConfigPath(), toast)
}

const notifyAtLaunch = async (toast: (message: string) => void, cwd?: string) => {
  try {
    const message = launchNotice(await currentSettings(true, cwd))
    if (message) toast(message)
  } catch {
    // Never block the TUI; /honcho:status still says what's wrong.
  }
}

export const describeAuth = (s: Pick<Settings, "auth" | "baseUrl"> & Partial<Pick<Settings, "project">>) => {
  const auth = s.auth
  if (!auth) return isCloud(s.baseUrl) ? "not signed in" : "none (self-hosted without auth)"
  if (auth.source === "env") return "HONCHO_API_KEY env var"
  if (auth.source === "apiKey") return s.project?.credential ? `API key from ${s.project.path}` : "API key"
  if (auth.reauthRequired) return "Honcho sign-in expired; run /honcho:login"
  const minutes = auth.expiresAt ? Math.round((auth.expiresAt - Date.now() / 1000) / 60) : 0
  return minutes > 0 ? `signed in with Honcho (token refreshes in ${minutes}m)` : "signed in with Honcho (token refreshes on next use)"
}

const sessionLines = (s: Settings, session: string) => {
  const url = sessionUrl(s, session)
  return [`Honcho session: ${session}`, ...(url ? [`Open it: ${url}`] : [])]
}

const projectLines = (s: Settings) => {
  if (!s.project) return []
  const off = !s.enabled ? " Honcho is off here." : !s.saveMessages ? " Messages here aren't saved." : ""
  const sets = s.project.sets.length ? `, which sets ${s.project.sets.join(", ")}` : ""
  return [`Project config: ${s.project.path}${sets}.${off}`]
}

export const statusMessage = (s: Settings, live: { openCodeSessionId?: string } = {}) => {
  const paused = pauseReason(s.configPath)
  return [
    `Configured: ${s.configured ? "yes" : "no"}`,
    `Auth: ${describeAuth(s)}`,
    `Base URL: ${s.baseUrl}${isCloud(s.baseUrl) ? " (Honcho Cloud)" : " (self-hosted)"}`,
    `Workspace: ${s.workspace}${s.legacyEnv.some((n) => n.startsWith("HONCHO_WORKSPACE_ID=")) ? " (from HONCHO_WORKSPACE_ID; the new name is HONCHO_WORKSPACE)" : ""}`,
    `Peer name: ${s.peerName}`,
    `AI peer: ${s.aiPeer}`,
    ...(live.openCodeSessionId ? sessionLines(s, honchoSessionFor(s, live.openCodeSessionId)) : []),
    ...(s.sharedSession && !live.openCodeSessionId ? [`Shared Honcho session: ${s.sharedSession}`] : []),
    `Config: hosts.${HOST} in ${s.configPath}`,
    ...projectLines(s),
    "",
    s.configured ? (paused ? pauseMessage(paused) : "Honcho is ready for OpenCode.") : "Run /honcho:setup or /honcho:login to finish configuration.",
    ...s.warnings.map((warning) => `\n${warning} Run \`honcho doctor\` to fix it.`),
    ...s.legacyEnv.map((note) => `\n${note}`),
    ...projectNotices(s).map((note) => `\n${note}`),
  ].join("\n")
}

/** What is saved in hosts.opencode, with secrets masked. */
export const settingsMessage = (configPath: string) => {
  const block = savedHostBlock(configPath)
  const oauth = isRecord(block.oauth) ? block.oauth : null
  const show = (key: string) => (typeof block[key] === "string" && block[key] ? String(block[key]) : "(default)")
  return [
    `Config: hosts.${HOST} in ${configPath}`,
    `apiKey: ${typeof block.apiKey === "string" && block.apiKey ? "set" : "not set"}`,
    `oauth: ${oauth ? `signed in (client ${String(oauth.clientId || "?")})` : "not signed in"}`,
    `peerName: ${show("peerName")}`,
    `workspace: ${show("workspace")}`,
    `aiPeer: ${show("aiPeer")}`,
    `baseUrl: ${typeof block.baseUrl === "string" && block.baseUrl ? block.baseUrl : `(Honcho Cloud, ${DEFAULT_BASE_URL})`}`,
    `dashboardUrl: ${show("dashboardUrl")}`,
  ].join("\n")
}

export const validateCloudApiKey = (value: string) =>
  value.trim() ? null : "Honcho Cloud requires a Honcho API key. Enter a non-empty key, or sign in with /honcho:login."

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Device sign-in to Honcho Cloud; the grant is saved to hosts.opencode.oauth. */
export const runLogin = async (session: TuiSession, intro: string[] = []) => {
  const configPath = resolveConfigPath()
  const s = await currentSettings()
  if (!isCloud(s.baseUrl)) {
    await session.dialogs.alert({
      title: "Honcho sign-in",
      message: `Sign-in is for Honcho Cloud. This config points at ${s.baseUrl}; a self-hosted Honcho uses an API key (/honcho:setup).`,
    })
    return false
  }
  let device: Awaited<ReturnType<typeof requestDeviceCode>>
  try {
    device = await requestDeviceCode({ clientId: OAUTH_CLIENT_ID, source: "opencode" })
  } catch (error) {
    await session.dialogs.alert({
      title: "Honcho sign-in",
      message: `Could not start sign-in: ${error instanceof Error ? error.message : String(error)}\nYou can paste an API key from app.honcho.dev with /honcho:setup instead.`,
    })
    return false
  }
  let cancelled = false
  let finished = false
  const polling = pollForToken(device, {
    clientId: OAUTH_CLIENT_ID,
    sleep: async (ms) => {
      await delay(ms)
      if (cancelled) throw new OAuthError("access_denied", "Sign-in cancelled.")
    },
  })
  void session.dialogs
    .alert({
      title: "Sign in to Honcho",
      message: [
        ...intro,
        `Open ${device.verificationUriComplete}`,
        `and confirm the code ${device.userCode}.`,
        "",
        "Waiting for approval. Close this dialog to cancel.",
      ].join("\n"),
    })
    .then(() => {
      if (!finished) cancelled = true
    })
  try {
    const tokens = await polling
    finished = true
    // The dialog can close while the last token request is in flight; a grant that arrives after
    // the user cancelled is dropped, not saved.
    if (cancelled) return false
    await saveGrant(configPath, HOST, tokens)
    await session.dialogs.alert({
      title: "Signed in to Honcho",
      message: `Saved the sign-in to hosts.${HOST} in ${configPath}. New OpenCode sessions use it.`,
    })
    return true
  } catch (error) {
    finished = true
    if (cancelled) return false
    await session.dialogs.alert({
      title: "Honcho sign-in failed",
      message: error instanceof Error ? error.message : String(error),
    })
    return false
  }
}

export const runSetup = async (session: TuiSession) => {
  const mode = await session.dialogs.select<"login" | "cloud" | "local">({
    title: "Configure Honcho",
    options: [
      { title: "Sign in to Honcho Cloud", value: "login", description: "Approve OpenCode in your browser" },
      { title: "Honcho Cloud API key", value: "cloud", description: "Paste a key from app.honcho.dev" },
      { title: "Self-hosted", value: "local", description: "Your own Honcho server" },
    ],
  })
  if (!mode) return

  const configPath = resolveConfigPath()
  await migrateConfig(configPath)
  const patch: HostPatch = {}
  if (mode === "local") {
    const entered = await session.dialogs.prompt({
      title: "Honcho API base URL",
      placeholder: "http://127.0.0.1:8000",
      value: "http://127.0.0.1:8000",
    })
    if (entered === undefined) return
    const baseUrl = normalizeBaseUrl(entered.trim() || "http://127.0.0.1:8000")
    const apiKey = await session.dialogs.prompt({
      title: "Honcho API key (optional)",
      placeholder: "Leave blank if your server runs without auth",
    })
    if (apiKey === undefined) return
    Object.assign(patch, hostFieldPatch("baseUrl", baseUrl, savedHostBlock(configPath)))
    if (apiKey.trim()) patch.apiKey = apiKey.trim()
  } else {
    Object.assign(patch, hostFieldPatch("baseUrl", "", savedHostBlock(configPath)))
    if (mode === "cloud") {
      const apiKey = await session.dialogs.prompt({ title: "Honcho API key", placeholder: "hch-..." })
      if (apiKey === undefined) return
      const validationError = validateCloudApiKey(apiKey)
      if (validationError) {
        await session.dialogs.alert({ title: "Honcho setup incomplete", message: validationError })
        return
      }
      patch.apiKey = apiKey.trim()
    }
  }

  // The user's name in Honcho: what other Honcho plugins already use, else $USER.
  const block = savedHostBlock(configPath)
  const suggested = typeof block.peerName === "string" && block.peerName ? block.peerName : suggestPeerName(readConfig(configPath))
  const peerName = await session.dialogs.prompt({ title: "Your name in Honcho (peerName)", value: suggested })
  if (peerName === undefined) return
  if (peerName.trim()) patch.peerName = peerName.trim()

  await saveHost(configPath, HOST, patch, LEGACY)
  const summary = [`Saved to hosts.${HOST} in ${configPath}`, `Peer name: ${peerName.trim() || suggested}`]
  if (mode === "login") {
    await runLogin(session, [...summary, ""])
    return
  }
  const s = await currentSettings()
  await session.dialogs.alert({ title: "Honcho configured", message: [...summary, "", statusMessage(s)].join("\n") })
}

export const runStatus = async (session: TuiSession) => {
  const live = session.liveStatus()
  const s = await currentSettings(false, live.directory)
  await session.dialogs.alert({ title: "Honcho Status", message: statusMessage(s, live) })
}

export const runSettings = async (session: TuiSession) => {
  const configPath = resolveConfigPath()
  await migrateConfig(configPath)
  await session.dialogs.alert({ title: "Honcho Settings", message: settingsMessage(configPath) })
}

const FIELD_HINTS: Partial<Record<HostField, string>> = {
  baseUrl: "self-hosted only; blank = Honcho Cloud",
  apiKey: "blank removes it",
  dashboardUrl: "self-hosted only: your dashboard's session link, with {workspace} and {session}",
}

export const runConfig = async (session: TuiSession) => {
  const configPath = resolveConfigPath()
  await migrateConfig(configPath)
  const field = await session.dialogs.select<HostField>({
    title: `Which hosts.${HOST} field should change?`,
    options: HOST_FIELDS.map((value) => ({
      title: value,
      value,
      description: FIELD_HINTS[value] ?? "blank = default",
    })),
  })
  if (!field) return
  const block = savedHostBlock(configPath)
  const current = field === "apiKey" ? "" : typeof block[field] === "string" ? String(block[field]) : ""
  const value = await session.dialogs.prompt({ title: `${field}:`, value: current })
  if (value === undefined) return
  try {
    await saveHost(configPath, HOST, hostFieldPatch(field, value, block), LEGACY)
    const project = (await loadSettings(configPath, { refresh: false, cwd: session.liveStatus?.().directory })).project
    await session.dialogs.alert({
      title: "Honcho config updated",
      message: [
        `Saved ${field} to hosts.${HOST} in ${configPath}.`,
        project && (project.sets as string[]).includes(field) ? `${project.path} sets ${field} for this project, so it keeps that value here.` : "",
        "Open sessions keep the old value until restarted.",
      ]
        .filter(Boolean)
        .join("\n"),
    })
  } catch (error) {
    await session.dialogs.alert({
      title: "Honcho config update failed",
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

/** Each transcript goes where its project's `.honcho/config.json` says, as live capture sends it. */
export const importRoute = (configPath: string): ImportRoute => {
  const clients = new Map<string, ImportTarget["honcho"]>()
  const targets = new Map<string, ReturnType<ImportRoute>>()
  let refreshed: Promise<unknown> | undefined
  const resolve = async (directory: string) => {
    let s = await loadSettings(configPath, { refresh: false, cwd: directory })
    // Only the global sign-in expires: refresh it once, whichever server the import started from.
    if (s.auth?.source === "oauth") {
      await (refreshed ??= loadSettings(configPath))
      s = await loadSettings(configPath, { refresh: false, cwd: directory })
    }
    if (!s.saveMessages) return "off" as const
    if (!s.configured) return null
    const key = [s.baseUrl, s.workspace, s.token].join("\u0000")
    let honcho = clients.get(key)
    if (!honcho) clients.set(key, (honcho = createHonchoClient({ apiKey: s.token, baseUrl: s.baseUrl, workspaceId: s.workspace })))
    return { honcho, workspaceId: s.workspace, userPeerId: s.peerName, agentPeerId: s.aiPeer, sharedSession: s.sharedSession, scopeDir: s.scopeDir }
  }
  return (directory) => {
    let target = targets.get(directory)
    if (!target) targets.set(directory, (target = resolve(directory)))
    return target
  }
}

const formatImportPreview = (plan: Awaited<ReturnType<typeof planOpenCodeImport>>, workspace: string) => {
  const count = (reason: string) => plan.sessions.filter((item) => item.skippedReason === reason).length
  const lines = [
    `Source: ${plan.source}`,
    `Window: last ${plan.days} days`,
    `Ready to import: ${plan.sessionCount} session(s), ${plan.messageCount} message(s)`,
    `Already imported: ${plan.alreadyImportedCount}`,
    `Skipped empty: ${count("no text messages")}`,
    ...(count(PROJECT_OFF) ? [`Skipped, their project's .honcho/config.json keeps messages out: ${count(PROJECT_OFF)}`] : []),
    ...(count(NO_CREDENTIAL) ? [`Skipped, no Honcho credential for their project: ${count(NO_CREDENTIAL)}`] : []),
    "",
  ]
  for (const session of plan.sessions.filter((item) => !item.skippedReason).slice(0, 12)) {
    const where = session.workspaceId !== workspace ? ` → ${session.workspaceId}` : ""
    lines.push(`- ${session.title} (${session.messageCount} msg)${where}`)
  }
  if (plan.sessionCount > 12) lines.push(`- … and ${plan.sessionCount - 12} more`)
  return lines.join("\n")
}

export const runImport = async (session: TuiSession) => {
  const s = await currentSettings(true, session.liveStatus?.().directory)
  if (!s.configured) {
    await session.dialogs.alert({
      title: "Honcho import",
      message: "Run /honcho:setup before importing local OpenCode transcripts.",
    })
    return
  }

  const route = importRoute(s.configPath)
  let plan: Awaited<ReturnType<typeof planOpenCodeImport>>
  try {
    plan = await planOpenCodeImport({ source: session.transcripts, workspaceId: s.workspace, route })
  } catch (error) {
    await session.dialogs.alert({
      title: "Honcho import",
      message: error instanceof Error ? error.message : String(error),
    })
    return
  }

  const preview = formatImportPreview(plan, s.workspace)
  if (plan.sessionCount === 0) {
    await session.dialogs.alert({ title: "Honcho import", message: `${preview}\n\nNothing new to import.` })
    return
  }

  const choice = await session.dialogs.select<"preview" | "upload">({
    title: "Import local OpenCode transcripts into Honcho?",
    options: [
      { title: "Preview only", value: "preview", description: "Do not upload" },
      { title: "Upload now", value: "upload", description: "Sends conversation content to Honcho" },
    ],
  })
  if (choice !== "upload") {
    if (choice === "preview") await session.dialogs.alert({ title: "Honcho import preview", message: preview })
    return
  }

  try {
    const honcho = createHonchoClient({ apiKey: s.token, baseUrl: s.baseUrl, workspaceId: s.workspace })
    const result = await executeOpenCodeImport({
      source: session.transcripts,
      workspaceId: s.workspace,
      route,
      honcho,
      userPeerId: s.peerName,
      agentPeerId: s.aiPeer,
    })
    const workspaces = [...new Set(result.sessions.filter((item) => !item.skippedReason).map((item) => item.workspaceId))]
    await session.dialogs.alert({
      title: "Honcho import",
      message: [
        `Imported ${result.uploadedMessages} message(s) across ${result.uploadedSessions} session(s) into ${workspaces.join(", ") || s.workspace}.`,
        result.alreadyInHoncho > 0 ? `Skipped ${result.alreadyInHoncho} message(s) Honcho already had.` : "",
        result.unverifiableSessions.length > 0
          ? `Left ${result.unverifiableSessions.length} session(s) alone: Honcho has messages for them from an older version, so new ones can't be told apart from duplicates.`
          : "",
        result.scopesDenied ? SCOPES_DENIED_NOTICE : "",
        result.errors.length > 0
          ? `${result.errors.length} session(s) failed.`
          : "Honcho will reason over them; no restart needed.",
      ]
        .filter(Boolean)
        .join("\n"),
    })
  } catch (error) {
    await session.dialogs.alert({
      title: "Honcho import failed",
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

export const COMMANDS: readonly TuiCommandSpec[] = [
  {
    id: "honcho.setup",
    title: "Honcho Setup",
    description: "Connect OpenCode to Honcho Cloud (sign in or API key) or a self-hosted Honcho",
    slash: "honcho:setup",
    run: runSetup,
  },
  {
    id: "honcho.login",
    title: "Honcho Login",
    description: "Sign in to Honcho Cloud in your browser",
    slash: "honcho:login",
    run: async (session) => {
      await runLogin(session)
    },
  },
  {
    id: "honcho.status",
    title: "Honcho Status",
    description: "Show Honcho status for the current OpenCode session",
    slash: "honcho:status",
    run: runStatus,
  },
  {
    id: "honcho.settings",
    title: "Honcho Settings",
    description: "Show what is saved in hosts.opencode in ~/.honcho/config.json",
    slash: "honcho:settings",
    run: runSettings,
  },
  {
    id: "honcho.config",
    title: "Honcho Config",
    description: "Edit one hosts.opencode field in ~/.honcho/config.json",
    slash: "honcho:config",
    run: runConfig,
  },
  {
    id: "honcho.import",
    title: "Honcho Import",
    description: "Preview or import local OpenCode transcripts into Honcho",
    slash: "honcho:import",
    run: runImport,
  },
]

export const runGuarded = async (session: TuiSession, command: TuiCommandSpec) => {
  try {
    await command.run(session)
  } catch (error) {
    await session.dialogs.alert({
      title: command.title,
      message: error instanceof Error ? error.message : String(error),
    })
  }
}
