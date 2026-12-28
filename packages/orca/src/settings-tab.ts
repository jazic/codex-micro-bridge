// Opens the settings page as a tab in Orca's main area. Orca only opens a custom editor for a file, so this
// keeps a placeholder file in its own folder; the folder name is what the workspace list shows.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cli } from './bots'
import { DATA_DIR } from './config.mjs'

// Orca names the plugin after its source: `local` for a folder install, `jazic` for a GitHub install.
const PLUGIN_KEYS = ['local.codex-micro-orca', 'jazic.codex-micro-orca']

export async function openSettingsTab(dataDir: string = DATA_DIR): Promise<string> {
  const dir = join(dataDir, 'Codex Micro')
  const file = join(dir, 'Codex Micro Settings')
  let reason = ''
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!existsSync(file)) {
      writeFileSync(
        file,
        'Open this file in Orca to see the Codex Micro settings. Nothing is saved here; settings are in ../config.json.\n',
        { mode: 0o600 }
      )
    }
    for (const key of PLUGIN_KEYS) {
      try {
        await cli.run(['plugin', 'open', key, '--editor', file])
        return 'Opened Codex Micro settings'
      } catch (err: any) {
        reason ||= err.message
      }
    }
  } catch (err: any) {
    reason = err.message
  }
  return `Could not open Codex Micro settings: ${reason}`
}
