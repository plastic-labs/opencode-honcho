import type { TuiPluginModule } from "@opencode-ai/plugin/tui"
import { resolveConfigPath, runConfig, runLogin, settingsMessage, startDeviceSignIn, statusMessage, validateCloudApiKey } from "./tui/commands.js"
import { buildCommands, deriveLiveStatus, tui } from "./tui/v1.js"
import { buildCommandsV2, setup } from "./tui/v2.js"

const PACKAGE_ID = "@honcho-ai/opencode-honcho"

/** One default export for both generations: 1.x calls `tui()`, 2.x calls `setup()`. */
const plugin: TuiPluginModule & { id: string; setup: typeof setup } = {
  id: PACKAGE_ID,
  tui,
  setup,
}

export const __testing = {
  buildCommands,
  buildCommandsV2,
  deriveLiveStatus,
  runConfig,
  runLogin,
  settingsMessage,
  sharedConfigPath: resolveConfigPath,
  startDeviceSignIn,
  statusMessage,
  validateCloudApiKey,
}

export default plugin
