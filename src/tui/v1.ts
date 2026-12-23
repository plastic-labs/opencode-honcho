import type { TuiPlugin, TuiPluginApi } from "@opencode-ai/plugin/tui"
import { transcriptSourceFromV1Client } from "../import.js"
import { COMMANDS, notifyWhenOff, runGuarded } from "./commands.js"
import type { Dialogs, TuiSession } from "./dialogs.js"

const settle = <T>(resolve: (value: T) => void) => {
  let done = false
  return (value: T) => {
    if (done) return
    done = true
    resolve(value)
  }
}

/** Lift 1.x callback dialogs (`replace` + onSelect/onConfirm) to the shared promise `Dialogs` port. */
export const dialogsFromV1 = (api: TuiPluginApi): Dialogs => ({
  alert: ({ title, message }) =>
    new Promise((resolve) => {
      const done = settle(resolve)
      api.ui.dialog.replace(
        () =>
          api.ui.DialogAlert({
            title,
            message,
            onConfirm: () => {
              api.ui.dialog.clear()
              done()
            },
          }),
        () => done(),
      )
    }),
  confirm: ({ title, message, label }) =>
    new Promise((resolve) => {
      const done = settle(resolve)
      const suffix =
        label?.confirm || label?.cancel
          ? `\n\nConfirm = ${label.confirm ?? "OK"}. Cancel = ${label.cancel ?? "Cancel"}.`
          : ""
      api.ui.dialog.replace(
        () =>
          api.ui.DialogConfirm({
            title,
            message: `${message}${suffix}`,
            onConfirm: () => {
              api.ui.dialog.clear()
              done(true)
            },
            onCancel: () => {
              api.ui.dialog.clear()
              done(false)
            },
          }),
        () => done(undefined),
      )
    }),
  select: ({ title, options, current }) =>
    new Promise((resolve) => {
      const done = settle(resolve)
      api.ui.dialog.replace(
        () =>
          api.ui.DialogSelect({
            title,
            flat: true,
            options,
            current,
            onSelect: (option) => {
              api.ui.dialog.clear()
              done(option.value)
            },
          }),
        () => done(undefined),
      )
    }),
  prompt: ({ title, value, placeholder }) =>
    new Promise((resolve) => {
      const done = settle(resolve)
      api.ui.dialog.replace(
        () =>
          api.ui.DialogPrompt({
            title,
            value,
            placeholder,
            onConfirm: (text) => {
              api.ui.dialog.clear()
              done(text)
            },
            onCancel: () => {
              api.ui.dialog.clear()
              done(undefined)
            },
          }),
        () => done(undefined),
      )
    }),
})

export const deriveLiveStatus = (api: TuiPluginApi) => {
  const openCodeSessionId =
    api.route?.current?.name === "session" && typeof api.route.current.params?.sessionID === "string"
      ? api.route.current.params.sessionID
      : undefined
  const directory = (openCodeSessionId ? api.state?.session?.get?.(openCodeSessionId)?.directory : undefined) ?? api.state?.path?.directory
  return { openCodeSessionId, ...(directory ? { directory } : {}) }
}

export const sessionFromV1 = (api: TuiPluginApi): TuiSession => ({
  dialogs: dialogsFromV1(api),
  liveStatus: () => deriveLiveStatus(api),
  transcripts: transcriptSourceFromV1Client(api.client),
})

export const buildCommands = (api: TuiPluginApi) =>
  COMMANDS.map((command) => ({
    title: command.title,
    value: command.id,
    description: command.description,
    category: "Honcho",
    slash: { name: command.slash },
    onSelect: () => {
      void runGuarded(sessionFromV1(api), command)
    },
  }))

export const tui: TuiPlugin = async (api) => {
  api.command?.register(() => buildCommands(api))
  const stop = notifyWhenOff(
    (message) => api.ui?.toast?.({ variant: "warning", title: "Honcho", message, duration: 10_000 }),
    api.state?.path?.directory,
  )
  api.lifecycle?.onDispose(stop)
}
