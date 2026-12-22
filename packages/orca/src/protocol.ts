// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
export {}

export interface MicroBinding {
  action: string
  slot?: number
  text?: string
  submit?: boolean
  shortcut?: string
}

export interface MicroConfigView {
  layoutView: string
  brightness: number
  ledSaturation: string
  agentKeyMode: string
  dialMode: string
  ambientSync: boolean
  ambientSyncMode: string
  mirrorAmbientToA1: boolean
  hiveMirrorSlot: number
  autoDimMinutes: number
  dimOnScreenLock: boolean
  singlePressFocus: boolean
  layer2Only: boolean
  slashSubmitMode: string
  splitMicKey: boolean
  made90PhysicalMap: Record<string, string>
  keyBindings: Record<string, MicroBinding>
  rawKeyAliases: Record<string, string>
}

export interface MicroAmbientTarget {
  slot: number
  label: string
  title: string
  phase: string
  phaseLabel: string
  colorHex: string
  mirroredToA1: boolean
  mirroredToSlot?: number | null
}

export interface MicroSlot {
  slot: number
  label: string
  agentId: string | null
  title: string
  workspaceName: string
  workspaceId: string | null
  terminalId: string | null
  kind: string
  agentName: string
  phase: string
  phaseLabel: string
  colorHex: string
  state: string
  unread: boolean
  focused: boolean
  pinned: boolean
  /** Bot keys: the bot's chat is working, shown as a pulse over the task color. */
  working?: boolean
  /** Bot keys: open task counts in words. */
  tasks?: string
}

export interface MicroBot {
  id: string
  name: string
  /** Paired server the bot lives on; null for this Mac. Only its Home chat can be opened from here. */
  server: string | null
  homeChatId: string | null
  chats: { id: string; title: string }[]
}

export interface MicroUpdateCheckResult {
  ok: boolean
  currentVersion: string
  latestVersion?: string
  hasUpdate?: boolean
  releaseUrl?: string
  publishedAt?: string
  error?: string
}

export interface MicroState {
  connected: boolean
  pluginVersion?: string
  deviceKind: string | null
  deviceProduct: string | null
  batteryPct: number | null
  isCharging: boolean
  firmwareVersion: string | null
  focusedSlotIndex: number
  codexModeActive: boolean | null
  hardwareLayer: number | null
  inputMonitoring?: string
  liveKeymapSynced?: boolean
  layoutView: string
  effectiveLayoutView: string
  hardwareOwner?: 'agy' | 'orca' | 'codex'
  isHardwareOwner?: boolean
  peerOnline?: boolean
  codexOnline?: boolean
  ambientTarget?: MicroAmbientTarget | null
  actionCatalog?: { id: string; label: string; short: string }[]
  phasePalette?: Record<string, { hex: string; label: string }>
  availableAgents?: { id: string; title: string; workspaceName: string; phase: string; phaseLabel: string; updatedAt: number }[]
  bots?: MicroBot[]
  /** Why the last bot key press did not open its chat. */
  botError?: { slot: number; message: string } | null
  rpcLogs?: { dir: string; summary: string; at: number }[]
  unreadableShortcuts?: string[]
  lastKeyEvent: { logicalKey: string | null; rawKey: string; at: number } | null
  slots: MicroSlot[]
  config: MicroConfigView
}

export interface MicroConfigPatch {
  layoutView?: string
  brightness?: number
  ledSaturation?: string
  agentKeyMode?: string
  dialMode?: string
  ambientSync?: boolean
  ambientSyncMode?: string
  mirrorAmbientToA1?: boolean
  hiveMirrorSlot?: number
  autoDimMinutes?: number
  dimOnScreenLock?: boolean
  singlePressFocus?: boolean
  layer2Only?: boolean
  slashSubmitMode?: string
  splitMicKey?: boolean
  made90PhysicalMap?: Record<string, string>
  keyBindings?: Record<string, MicroBinding>
  rawKeyAliases?: Record<string, string>
}

declare module 'orca' {
  interface PluginRequests {
    'micro.getState': { output: MicroState }
    'micro.saveConfig': { input: { patch: MicroConfigPatch }; output: MicroState }
    'micro.focusSlot': { input: { index: number }; output: MicroState }
    'micro.refresh': { output: MicroState }
    'micro.testLed': { output: MicroState }
    'micro.simulateKey': { input: { logicalKey: string }; output: MicroState }
    'micro.togglePin': { input: { index: number }; output: MicroState }
    'micro.setSlotPin': { input: { index: number; agentId: string | null }; output: MicroState }
    'micro.learnRaw': { input: { logicalKey: string }; output: MicroState }
    'micro.resetLayout': { output: MicroState }
    'micro.openPrivacy': { output: { ok: boolean } }
    'micro.focusAgentId': { input: { agentId: string }; output: MicroState }
    'micro.checkUpdate': { output: MicroUpdateCheckResult }
  }
  interface PluginPanelEvents {
    'micro.stateChanged': { state: MicroState }
  }
}
