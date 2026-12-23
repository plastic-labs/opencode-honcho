import { readFileSync, rmSync, unwatchFile, watchFile, writeFileSync } from "node:fs"
import path from "node:path"
import { HonchoError } from "@honcho-ai/sdk"

/** Honcho's own words, with the link to fix it, when it refused a request for lack of credits (402). */
export const outOfCredits = (error: unknown): string | undefined =>
  error instanceof HonchoError && error.status === 402
    ? error.message.replace(/^Payment required:\s*/, "") || "The Honcho account is out of credits."
    : undefined

const pauseFile = (configPath: string) => path.join(path.dirname(configPath), "opencode-honcho.paused")

/** Why Honcho refused the last save; undefined when it was accepted. */
export const pauseReason = (configPath: string): string | undefined => {
  try {
    return readFileSync(pauseFile(configPath), "utf-8") || undefined
  } catch {
    return undefined
  }
}

/** Record why Honcho refused a save, or (no `reason`) that it accepted one. The server writes it, the TUI reads it. */
export const setPaused = (configPath: string, reason?: string) => {
  if (reason === pauseReason(configPath)) return
  try {
    if (reason) writeFileSync(pauseFile(configPath), reason)
    else rmSync(pauseFile(configPath), { force: true })
  } catch {
    // A notice that can't be written must not fail the save.
  }
}

export const pauseMessage = (reason?: string) =>
  reason
    ? `Memory is paused and your chats aren't being saved. ${reason}`
    : "Memory is saving again. Run /honcho:import to add the messages from while it was paused."

/** Calls `toast` when saving pauses or resumes; returns the function that stops it. */
export const watchPause = (configPath: string, toast: (message: string) => void) => {
  let last = pauseReason(configPath)
  const check = () => {
    const reason = pauseReason(configPath)
    if (reason === last) return
    last = reason
    toast(pauseMessage(reason))
  }
  watchFile(pauseFile(configPath), { persistent: false, interval: 1_000 }, check)
  return () => unwatchFile(pauseFile(configPath), check)
}
