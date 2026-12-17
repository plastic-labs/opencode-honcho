import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import type { TuiPlugin } from "@opencode-ai/plugin/tui"
import type { Plugin as TuiPluginV2 } from "@opencode/plugin/tui"
import { Honcho } from "@honcho-ai/sdk"
import {
  PEER_CONFIG,
  chunkContent,
  honchoSessionId,
  isRecord,
  isScopeDenied,
  sessionScopes,
  timestampToIso,
  userHomeDir,
} from "./core.js"

/** OpenCode 1.x SDK client, as handed to the TUI plugin. */
export type OpenCodeClient = Parameters<TuiPlugin>[0]["client"]
type SessionListResult = Awaited<ReturnType<OpenCodeClient["session"]["list"]>>
type MessagesResult = Awaited<ReturnType<OpenCodeClient["session"]["messages"]>>
export type OpenCodeSession = NonNullable<SessionListResult["data"]>[number]
export type OpenCodeMessagePage = NonNullable<MessagesResult["data"]>
export type OpenCodePart = OpenCodeMessagePage[number]["parts"][number]

/** OpenCode 2.x client, as handed to the 2.x TUI plugin. */
export type OpenCodeClientV2 = TuiPluginV2.Context["client"]

/** One local OpenCode session as the importer sees it, independent of the OpenCode generation. */
export type TranscriptSession = {
  id: string
  title: string
  directory: string
  timeUpdated: number
  /** Set for a subagent's session. */
  parentID?: string
}

/** Where transcripts come from. One adapter per OpenCode generation. */
export type TranscriptSource = {
  listSessions: (days: number, includeSubagents: boolean) => Promise<TranscriptSession[]>
  readTranscript: (sessionID: string) => Promise<ImportMessage[]>
}

export type ImportMessage = {
  /** OpenCode's message id. Stored in Honcho as `metadata.messageId`, as live capture does, so a
   *  message Honcho already has is never uploaded twice. */
  id?: string
  role: "user" | "assistant"
  content: string
  createdAt?: string
}

/** Where a transcript goes, from its project's settings. */
export type ImportTarget = {
  honcho: Honcho
  workspaceId: string
  userPeerId: string
  agentPeerId: string
  /** The Honcho session every chat in the project shares; unset for one per chat. */
  sharedSession?: string | null
  /** The directory whose repository names the repo scope; unset for the transcript's own. */
  scopeDir?: string
  /** A project that sets skipSubagents leaves subagent sessions out of import. */
  skipSubagents?: boolean
}

/** A transcript's target from its directory: "off" when its project keeps messages out of Honcho, null without a credential. */
export type ImportRoute = (directory: string) => Promise<ImportTarget | "off" | null>

export type PlannedImportSession = {
  id: string
  title: string
  directory: string
  workspaceId: string
  honchoSessionKey: string
  timeUpdated: number
  parentID?: string
  messageCount: number
  alreadyImported: boolean
  skippedReason?: string
  messages: ImportMessage[]
  target?: ImportTarget
}

export type ImportPlan = {
  ok: true
  source: string
  days: number
  sessionCount: number
  messageCount: number
  skippedCount: number
  alreadyImportedCount: number
  sessions: Array<Omit<PlannedImportSession, "messages" | "target"> & { messages?: ImportMessage[]; target?: ImportTarget }>
}

export type ImportUploadResult = ImportPlan & {
  dryRun: boolean
  uploadedSessions: number
  uploadedMessages: number
  /** Messages skipped because Honcho already holds them (same OpenCode message id). */
  alreadyInHoncho: number
  /** Sessions left alone because Honcho holds messages for them without a message id (saved by an
   *  older version), so duplicates can't be ruled out. `force` imports what is missing anyway. */
  unverifiableSessions: string[]
  /** The key can't add sessions to scopes (it isn't workspace-level), so sessions were saved without them. */
  scopesDenied: boolean
  errors: string[]
}

type ImportState = {
  imported: Record<string, number>
}

/** Skip reasons for a transcript whose project keeps messages out, has no credential, or turns subagents off. */
export const PROJECT_OFF = "its project's .honcho/config.json keeps messages out of Honcho"
export const NO_CREDENTIAL = "no Honcho credential for its project"
export const SUBAGENTS_SKIPPED = "subagent sessions are skipped for its project"

const IMPORT_STATE_FILE_NAME = "opencode-import-state.json"
const IMPORT_SOURCE = "opencode-sdk"
const ADD_MESSAGES_BATCH = 40
const SESSION_LIST_LIMIT = 10_000

export const defaultImportStatePath = () =>
  process.env.HONCHO_IMPORT_STATE_PATH ||
  path.join(userHomeDir(), ".honcho", IMPORT_STATE_FILE_NAME)

const importStateKey = (workspaceId: string, sessionId: string) => `${workspaceId}::${sessionId}`

const loadImportState = async (statePath: string): Promise<ImportState> => {
  try {
    const parsed = JSON.parse(await readFile(statePath, "utf-8"))
    return isRecord(parsed) && isRecord(parsed.imported)
      ? { imported: parsed.imported as Record<string, number> }
      : { imported: {} }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { imported: {} }
    }
    throw error
  }
}

const saveImportState = async (statePath: string, state: ImportState) => {
  await mkdir(path.dirname(statePath), { recursive: true })
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf-8")
}

const unwrap = <T>(result: { data?: T; error?: unknown }, what: string): T => {
  if (result.error !== undefined || result.data === undefined) {
    const detail =
      result.error instanceof Error
        ? result.error.message
        : result.error === undefined
          ? "empty response"
          : JSON.stringify(result.error)
    throw new Error(`OpenCode ${what} failed: ${detail}`)
  }
  return result.data
}

const extractTextFromParts = (parts: OpenCodePart[]) => {
  const texts: string[] = []
  for (const part of parts) {
    if (part.type !== "text" || part.ignored === true || part.synthetic === true) continue
    const text = part.text.trim()
    if (text) texts.push(text)
  }
  return texts.join("\n").trim()
}

const extractImportMessages = (page: OpenCodeMessagePage): ImportMessage[] => {
  const out: ImportMessage[] = []
  for (const { info, parts } of page) {
    // A compaction summary is OpenCode's recap of the chat, not a reply; live capture skips it too.
    if (info.role === "assistant" && info.summary === true) continue
    const content = extractTextFromParts(parts)
    if (!content) continue
    out.push({ id: info.id, role: info.role, content, createdAt: timestampToIso(info.time.created) })
  }
  return out
}

const listOpenCodeSessions = async (
  client: OpenCodeClient,
  days: number,
  includeSubagents: boolean,
): Promise<TranscriptSession[]> => {
  // session.list is scoped to one project (chosen by `directory`), so walk every
  // known project and ask for all of its sessions regardless of sub-directory.
  const projects = unwrap(await client.project.list(), "project.list")
  const start = Date.now() - days * 24 * 60 * 60 * 1000
  const seen = new Set<string>()
  const sessions: OpenCodeSession[] = []
  for (const project of projects) {
    const page = unwrap(
      await client.session.list({
        directory: project.worktree,
        scope: "project",
        start,
        roots: !includeSubagents,
        limit: SESSION_LIST_LIMIT,
      }),
      `session.list(${project.worktree})`,
    )
    for (const session of page) {
      if (seen.has(session.id)) continue
      seen.add(session.id)
      sessions.push(session)
    }
  }
  return sessions
    .sort((left, right) => right.time.updated - left.time.updated)
    .map((session) => ({
      id: session.id,
      title: session.title,
      directory: session.directory,
      timeUpdated: session.time.updated,
      ...(session.parentID ? { parentID: session.parentID } : {}),
    }))
}

const readSessionTranscript = async (client: OpenCodeClient, sessionID: string): Promise<ImportMessage[]> => {
  // Without `limit` the server pages through the whole transcript itself and
  // returns it oldest-first. `before` is an opaque cursor only exposed via a
  // Link header, so client-side paging is not worth it.
  const page = unwrap(await client.session.messages({ sessionID }), `session.messages(${sessionID})`)
  const ordered = [...page].sort(
    (left, right) => left.info.time.created - right.info.time.created || left.info.id.localeCompare(right.info.id),
  )
  return extractImportMessages(ordered)
}

export const transcriptSourceFromV1Client = (client: OpenCodeClient): TranscriptSource => ({
  listSessions: (days, includeSubagents) => listOpenCodeSessions(client, days, includeSubagents),
  readTranscript: (sessionID) => readSessionTranscript(client, sessionID),
})

const V2_PAGE_SIZE = 200

/**
 * OpenCode 2.x keeps every session in one store. Listing without `directory` or `project`
 * returns all of them, newest-updated first, so one paged walk replaces the 1.x per-project loop.
 */
export const transcriptSourceFromV2Client = (client: OpenCodeClientV2): TranscriptSource => ({
  listSessions: async (days, includeSubagents) => {
    const start = Date.now() - days * 24 * 60 * 60 * 1000
    const sessions: TranscriptSession[] = []
    let cursor: string | undefined
    for (;;) {
      // A cursor carries the original filters; the server ignores the rest of the query when one is given.
      const page = await client.session.list(
        cursor
          ? { cursor, limit: V2_PAGE_SIZE }
          : { order: "desc", limit: V2_PAGE_SIZE, ...(includeSubagents ? {} : { parentID: null }) },
      )
      // Filter rather than stop early: the list order and `time.updated` have drifted apart in
      // some 2.x builds, and listing is cheap next to reading transcripts.
      for (const session of page.data) {
        if (session.time.updated < start) continue
        sessions.push({
          id: session.id,
          title: session.title || session.id,
          directory: session.location.directory,
          timeUpdated: session.time.updated,
          ...(session.parentID ? { parentID: session.parentID } : {}),
        })
      }
      if (page.data.length < V2_PAGE_SIZE || !page.cursor.next) return sessions
      cursor = page.cursor.next
    }
  },
  readTranscript: async (sessionID) => {
    const messages: ImportMessage[] = []
    let cursor: string | undefined
    for (;;) {
      // `order` and `cursor` are mutually exclusive; the cursor remembers the order.
      const page = await client.message.list(
        cursor ? { sessionID, cursor, limit: V2_PAGE_SIZE } : { sessionID, order: "asc", limit: V2_PAGE_SIZE },
      )
      for (const message of page.data) {
        const text =
          message.type === "user"
            ? message.text
            : message.type === "assistant"
              ? message.content
                  .map((part) => (part.type === "text" ? part.text.trim() : ""))
                  .filter(Boolean)
                  .join("\n")
              : ""
        const content = text.trim()
        if (!content) continue
        messages.push({
          id: message.id,
          role: message.type === "user" ? "user" : "assistant",
          content,
          createdAt: timestampToIso(message.time.created),
        })
      }
      if (page.data.length < V2_PAGE_SIZE || !page.cursor.next) return messages
      cursor = page.cursor.next
    }
  },
})

export type PlanImportOptions = {
  /** OpenCode 1.x client. Ignored when `source` is given. */
  client?: OpenCodeClient
  source?: TranscriptSource
  workspaceId: string
  /** Sends each transcript where its project's `.honcho/config.json` says; without it, everything goes to `workspaceId`. */
  route?: ImportRoute
  statePath?: string
  days?: number
  /** Defaults to true: subagent sessions are imported with labels, unless skipSubagents is set. */
  includeSubagents?: boolean
  /** Fallback when no route is given or the target leaves skipSubagents unset. A target's value wins. */
  skipSubagents?: boolean
  /** Import sessions the state file marks as already imported, and sessions whose Honcho messages
   *  carry no message id (older versions). Messages Honcho has by id are still never sent twice. */
  force?: boolean
  includeMessages?: boolean
}

export const planOpenCodeImport = async (options: PlanImportOptions): Promise<ImportPlan> => {
  const statePath = options.statePath || defaultImportStatePath()
  const days = options.days && options.days > 0 ? options.days : 30

  const source = options.source ?? (options.client ? transcriptSourceFromV1Client(options.client) : undefined)
  if (!source) throw new Error("OpenCode import needs a transcript source")

  const state = await loadImportState(statePath)
  const rows = await source.listSessions(days, options.includeSubagents !== false)
  const sessions: PlannedImportSession[] = []

  for (const row of rows) {
    const routed = options.route ? await options.route(row.directory) : undefined
    const target = routed && routed !== "off" ? routed : undefined
    const workspaceId = target?.workspaceId ?? options.workspaceId
    // A project that sets skipSubagents keeps subagent sessions out of import, as live capture does.
    if (row.parentID && routed !== "off" && routed !== null && (target?.skipSubagents ?? options.skipSubagents)) {
      sessions.push({
        id: row.id,
        title: row.title,
        directory: row.directory,
        workspaceId,
        honchoSessionKey: target?.sharedSession || honchoSessionId(row.id),
        timeUpdated: row.timeUpdated,
        parentID: row.parentID,
        messageCount: 0,
        alreadyImported: false,
        skippedReason: SUBAGENTS_SKIPPED,
        messages: [],
        ...(target ? { target } : {}),
      })
      continue
    }
    const messages = routed === "off" || routed === null ? [] : await source.readTranscript(row.id)
    const alreadyImported = state.imported[importStateKey(workspaceId, row.id)] === row.timeUpdated
    const skippedReason =
      routed === "off"
        ? PROJECT_OFF
        : routed === null
          ? NO_CREDENTIAL
          : messages.length === 0
            ? "no text messages"
            : alreadyImported && !options.force
              ? "already imported"
              : undefined
    sessions.push({
      id: row.id,
      title: row.title,
      directory: row.directory,
      workspaceId,
      honchoSessionKey: target?.sharedSession || honchoSessionId(row.id),
      timeUpdated: row.timeUpdated,
      ...(row.parentID ? { parentID: row.parentID } : {}),
      messageCount: messages.length,
      alreadyImported,
      skippedReason,
      messages,
      ...(target ? { target } : {}),
    })
  }

  const uploadable = sessions.filter((session) => !session.skippedReason)
  return {
    ok: true,
    source: IMPORT_SOURCE,
    days,
    sessionCount: uploadable.length,
    messageCount: uploadable.reduce((sum, session) => sum + session.messageCount, 0),
    skippedCount: sessions.filter((session) => session.skippedReason && session.skippedReason !== "already imported").length,
    alreadyImportedCount: sessions.filter((session) => session.alreadyImported).length,
    sessions: sessions.map(({ target, ...session }) =>
      options.includeMessages ? { ...session, ...(target ? { target } : {}) } : { ...session, messages: undefined },
    ),
  }
}

type MessageInput = { peerId: string; content: string; createdAt?: string; metadata: Record<string, unknown> }

const addMessagesBatched = async (session: Awaited<ReturnType<Honcho["session"]>>, messages: MessageInput[]) => {
  for (let index = 0; index < messages.length; index += ADD_MESSAGES_BATCH) {
    await session.addMessages(messages.slice(index, index + ADD_MESSAGES_BATCH))
  }
}

export type ExecuteImportOptions = PlanImportOptions & {
  honcho: Honcho
  userPeerId: string
  agentPeerId: string
  statePath?: string
}

/**
 * The OpenCode message ids Honcho already holds for a session, and how many of its messages carry
 * none (saved before message ids were recorded). Live capture and import both store the id.
 * A shared session also holds other tools' messages, so only OpenCode's own count there.
 */
const storedMessageIds = async (session: Awaited<ReturnType<Honcho["session"]>>, shared: boolean) => {
  const ids = new Set<string>()
  let withoutId = 0
  for await (const message of await session.messages()) {
    const metadata = isRecord(message.metadata) ? message.metadata : {}
    const id = metadata.messageId
    if (typeof id === "string" && id) ids.add(id)
    else if (!shared || metadata.source === "opencode" || metadata.source === IMPORT_SOURCE) withoutId += 1
  }
  return { ids, withoutId }
}

export const executeOpenCodeImport = async (options: ExecuteImportOptions): Promise<ImportUploadResult> => {
  const plan = await planOpenCodeImport({ ...options, includeMessages: true })
  const statePath = options.statePath || defaultImportStatePath()
  const state = await loadImportState(statePath)

  let uploadedSessions = 0
  let uploadedMessages = 0
  let alreadyInHoncho = 0
  const unverifiableSessions: string[] = []
  const errors: string[] = []
  // Clients whose key can't add sessions to scopes: later sessions through them skip scopes.
  const scopesDenied = new Set<unknown>()
  // Read once per Honcho session: a project's shared session holds every one of its transcripts.
  const storedBySession = new Map<string, Awaited<ReturnType<typeof storedMessageIds>>>()

  for (const sessionPlan of plan.sessions) {
    if (sessionPlan.skippedReason || !sessionPlan.messages) continue
    const { honcho, userPeerId, agentPeerId, scopeDir }: Omit<ImportTarget, "workspaceId"> = sessionPlan.target ?? options
    try {
      // Repository and machine scopes, as live capture adds them: only to a session Honcho doesn't
      // have yet, since adding a scope to one that holds messages queues a backfill.
      const existing = await honcho.sessions({ filters: { id: sessionPlan.honchoSessionKey }, size: 1 })
      const scopes = existing.items.length || scopesDenied.has(honcho) ? null : await sessionScopes(scopeDir ?? sessionPlan.directory)
      const peers: [string, typeof PEER_CONFIG][] = [
        [userPeerId, { ...PEER_CONFIG }],
        [agentPeerId, { ...PEER_CONFIG }],
      ]
      let session
      try {
        session = await honcho.session(sessionPlan.honchoSessionKey, {
          peers,
          ...(scopes?.length ? { scopes } : {}),
        })
      } catch (error) {
        // Only a workspace-level key may add a session to scopes; save the session without them.
        if (!scopes?.length || !isScopeDenied(error)) throw error
        scopesDenied.add(honcho)
        session = await honcho.session(sessionPlan.honchoSessionKey, { peers })
      }
      // The same session live capture writes to: upload only what Honcho doesn't have yet, matched by
      // OpenCode message id, so a chat captured live, or imported and then continued, isn't doubled.
      let toUpload = sessionPlan.messages
      const storedKey = `${sessionPlan.workspaceId}\u0000${sessionPlan.honchoSessionKey}`
      if (existing.items.length) {
        let stored = storedBySession.get(storedKey)
        if (!stored) storedBySession.set(storedKey, (stored = await storedMessageIds(session, Boolean(sessionPlan.target?.sharedSession))))
        if (stored.withoutId > 0 && !options.force) {
          unverifiableSessions.push(sessionPlan.id)
          continue
        }
        toUpload = sessionPlan.messages.filter((message) => !message.id || !stored.ids.has(message.id))
        alreadyInHoncho += sessionPlan.messages.length - toUpload.length
      }
      // A subagent's prompts are the parent agent's: labeled as live capture labels them.
      const handoff = sessionPlan.parentID ? sessionPlan.messages.find((message) => message.role === "user") : undefined
      const labels = (message: ImportMessage) =>
        sessionPlan.parentID && message.role === "user"
          ? { subagent: true, parent_session_id: sessionPlan.parentID, ...(message === handoff ? { handoff: true } : {}) }
          : {}
      // Long messages are split into [Part i/N] messages, never truncated. Every part carries the id.
      const payload = toUpload.flatMap((message) =>
        chunkContent(message.content).map((content) => ({
          peerId: message.role === "user" ? userPeerId : agentPeerId,
          content,
          ...(message.createdAt ? { createdAt: message.createdAt } : {}),
          metadata: {
            backfill: true,
            source: IMPORT_SOURCE,
            openCodeSessionId: sessionPlan.id,
            ...(message.id ? { messageId: message.id } : {}),
            ...labels(message),
          },
        })),
      )
      await addMessagesBatched(session, payload)
      for (const message of toUpload) if (message.id) storedBySession.get(storedKey)?.ids.add(message.id)
      state.imported[importStateKey(sessionPlan.workspaceId, sessionPlan.id)] = sessionPlan.timeUpdated
      await saveImportState(statePath, state)
      if (toUpload.length) uploadedSessions += 1
      uploadedMessages += toUpload.length
    } catch (error) {
      errors.push(`${sessionPlan.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  return {
    ...plan,
    sessions: plan.sessions.map(({ messages: _messages, target: _target, ...session }) => session),
    dryRun: false,
    uploadedSessions,
    uploadedMessages,
    alreadyInHoncho,
    unverifiableSessions,
    scopesDenied: scopesDenied.size > 0,
    errors,
  }
}
