// Codex Micro worker for Orca.
//
// Runs as a trusted-worker Node process. Spawns native/codex-micro-hid,
// drives 6-slot agent LEDs and ambient light bar from Orca agents.list, and
// stores config at ~/.config/codex-micro-orca/config.json with atomic RMW
// merges. Optional dual-running arbitration uses ~/.config/codex-micro/owner.json.
// @author zhongzhaorui
//
// Set MICRO_ORCA_NO_HARDWARE=1 to skip spawning the HID bridge and touching
// on-disk config/owner files (used by `orca plugin check` / `orca plugin test`).
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { ActionExecutor, parseShortcutString } from './actions.mjs'
import { createMicKey } from './mic-key'
import {
  describeBotWork,
  isSafeAgentId,
  loadBots,
  loadBotWork,
  loadChatStates,
  openBotTarget,
  orcaCliCandidates,
  parseBotTarget,
  type BotWork
} from './bots'
import {
  ACTION_CATALOG,
  DATA_DIR,
  DEFAULT_KEY_BINDINGS,
  DEFAULT_MADE90_MAP,
  defaultConfig,
  loadConfig,
  mergeConfig,
  patchConfig
} from './config.mjs'
import { openSettingsTab } from './settings-tab'
import { createOwnerCoordinator, type OwnerCoordinator } from './owner.mjs'
import {
  buildRgbCfgRequest,
  buildThStatusRequest,
  createAmbientTargetPicker,
  createStickLatch,
  paletteForPreset,
  parseDeviceRpcMessage,
  pickAmbientTargetSlot,
  styleForPhase
} from './device-protocol.mjs'
import type { MicroBot, MicroConfigPatch, MicroSlot, MicroState } from './protocol'
import './protocol'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const PLUGIN_ROOT = dirname(__dirname)
const PLUGIN_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(PLUGIN_ROOT, 'orca-plugin.json'), 'utf8')).version || '0.2.1'
  } catch {
    return '0.2.1'
  }
})()
const GITHUB_REPO = 'jazic/codex-micro-bridge'

function compareSemver(a: string, b: string): number {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0)
  const pb = String(b || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0)
  }
  return 0
}

async function checkGithubUpdate() {
  try {
    const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `codex-micro-bridge/${PLUGIN_VERSION}`
      },
      signal: AbortSignal.timeout(6000)
    })
    if (res.status === 404) {
      return {
        ok: true,
        currentVersion: PLUGIN_VERSION,
        latestVersion: PLUGIN_VERSION,
        hasUpdate: false,
        releaseUrl: `https://github.com/${GITHUB_REPO}/releases`
      }
    }
    if (!res.ok) {
      return { ok: false, currentVersion: PLUGIN_VERSION, error: `HTTP ${res.status}` }
    }
    const data: any = await res.json()
    const latestVersion = String(data?.tag_name || data?.name || '').replace(/^v/i, '') || PLUGIN_VERSION
    const releaseUrl =
      typeof data?.html_url === 'string' && data.html_url
        ? data.html_url
        : `https://github.com/${GITHUB_REPO}/releases`
    return {
      ok: true,
      currentVersion: PLUGIN_VERSION,
      latestVersion,
      hasUpdate: compareSemver(latestVersion, PLUGIN_VERSION) > 0,
      releaseUrl
    }
  } catch (err: any) {
    return { ok: false, currentVersion: PLUGIN_VERSION, error: err?.message || 'Check failed' }
  }
}

type AnyFn = (...args: any[]) => any

interface AgentEntry {
  id: string
  title: string
  workspaceName: string
  workspaceId: string | null
  terminalId: string | null
  kind: string
  agentName: string
  state: string
  phase: string
  unread: boolean
  updatedAt: number
  working?: boolean
  tasks?: string
}

let api: OrcaWorkerApi | null = null
let config: any = defaultConfig()
let ownerCoord: OwnerCoordinator | null = null
let lastCodexPid = 0
let noHardware = false
let stopped = false

let bridgeProc: any = null
let bridgeLineBuf = ''
let bridgeRestartTimer: any = null
let nativeConnected = false
let nativeDevice: any = null
let batteryPct: number | null = null
let isCharging = false
let firmwareVersion: string | null = null
let screenLocked = false
let codexModeActive: boolean | null = null
let hardwareLayer: number | null = null
let orcaPinnedSlots: (string | null)[] = [null, null, null, null, null, null]
let lastKeyEvent: { logicalKey: string | null; rawKey: string; at: number } | null = null
let learnTargetLogical: string | null = null
let liveKeymapSynced = false
let inputMonitoring: any = null
let accessibilityTrusted = false
let pendingSwitch: { seq: number; conversationId: string | null; at: number } = { seq: 0, conversationId: null, at: 0 }
let rpcLogs: { dir: string; summary: string; at: number }[] = []

function pushLog(dir: string, summary: any): void {
  const text = typeof summary === 'string' ? summary : JSON.stringify(summary)
  rpcLogs.unshift({ dir, summary: String(text).slice(0, 300), at: Date.now() })
  if (rpcLogs.length > 80) rpcLogs.length = 80
}

let focusedSlotIndex = 0
let currentEntries: AgentEntry[] = []
let currentSlots: MicroSlot[] = []
let acknowledgedAt = new Map<string, number>()
let bots: MicroBot[] = []
let botsLoadedAt = 0
let chatStates: Awaited<ReturnType<typeof loadChatStates>> = new Map()
let chatStatesLoadedAt = 0
let botWork = new Map<string, BotWork>()
let botWorkLoadedAt = 0
let botWorkRefresh: Promise<void> | null = null
let botRefresh: Promise<void> | null = null
let botError: { slot: number; message: string } | null = null
let botOpenSeq = 0

let lastActivityAt = Date.now()
let dimmed = false
let rpcSeq = 0
let lastLedSignature = ''
let lastPostSignature = ''
let lastStatusBarSignature = ''
let lastDiagSignature = ''
let refreshing = false
let refreshingPromise: Promise<void> | null = null
let refreshTimer: any = null
const timers: any[] = []
const disposables: { dispose(): void }[] = []

function log(message: string): void {
  try {
    api?.log(message)
  } catch {}
}

function sendBridgeCommand(obj: any): boolean {
  if (!bridgeProc?.stdin || bridgeProc.stdin.destroyed) return false
  try {
    bridgeProc.stdin.write(`${JSON.stringify(obj)}\n`)
    return true
  } catch {
    return false
  }
}

function sendRpc(rpcObj: any): boolean {
  if (!nativeConnected) return false
  if (rpcObj?.method !== 'v.oai.thstatus' && rpcObj?.method !== 'v.oai.rgbcfg') pushLog('TX', rpcObj)
  return sendBridgeCommand({ cmd: 'send_rpc', json: rpcObj })
}

function phaseForState(state: string, id: string, stateStartedAt: number): { phase: string; unread: boolean } {
  if (state === 'working') return { phase: 'thinking', unread: false }
  if (state === 'blocked' || state === 'waiting') return { phase: 'awaiting', unread: false }
  if (state === 'done') {
    const ack = acknowledgedAt.get(id) ?? 0
    const unread = stateStartedAt > ack
    return { phase: unread ? 'done' : 'idle', unread }
  }
  return { phase: 'idle', unread: false }
}

function botChatId(id: string | null): string | null {
  const target = parseBotTarget(id)
  return target && (target.chatId || bots.find((b) => b.id === target.botId)?.homeChatId || null)
}

function botEntry(id: string): AgentEntry | null {
  const target = parseBotTarget(id)
  if (!target) return null
  const bot = bots.find((b) => b.id === target.botId)
  const chat = bot?.chats.find((c) => c.id === target.chatId)
  const live = chatStates.get(botChatId(id) || '')
  const updatedAt = live?.updatedAt || 0
  const work = botWork.get(target.botId)
  const state = live?.state || (target.chatId ? '' : work?.state) || ''
  return {
    id,
    title: target.chatId ? chat?.title || 'Bot chat' : 'Home chat',
    workspaceName: bot?.name || 'Bot',
    workspaceId: null,
    terminalId: null,
    kind: 'bot',
    agentName: '',
    state,
    // A bot key shows the bot's open tasks; a single chat keeps its chat status.
    ...(target.chatId
      ? phaseForState(state, id, updatedAt)
      : { ...describeBotWork(work?.counts, state), working: state === 'working', unread: false }),
    updatedAt
  }
}

function computeSlots(entries: AgentEntry[]): MicroSlot[] {
  const byId = new Map(entries.map((e) => [e.id, e]))
  const build = (i: number, item: AgentEntry | null, pinned = false): MicroSlot => {
    const phase = item ? item.phase : 'unassigned'
    const st = styleForPhase(phase, config.ledSaturation)
    return {
      slot: i,
      label: `A${i + 1}`,
      agentId: item?.id || null,
      title: item?.title || 'Unassigned agent',
      workspaceName: item?.workspaceName || '',
      workspaceId: item?.workspaceId || null,
      terminalId: item?.terminalId || null,
      kind: item?.kind || '',
      agentName: item?.agentName || '',
      phase,
      phaseLabel: st.label,
      colorHex: st.hex,
      state: item?.state || '',
      unread: Boolean(item?.unread),
      focused: i === focusedSlotIndex,
      pinned,
      working: item?.working,
      tasks: item?.tasks
    }
  }

  // Orca-local pins (panel "Pin"): stable slot <-> agent correspondence that
  // survives activity reordering. Unpinned slots fill with the remaining
  // agents by recent activity. Stored in plugin storage, not the shared config.
  if (orcaPinnedSlots.some(Boolean)) {
    const pinnedItems = orcaPinnedSlots.map((id) => (id ? byId.get(id) || botEntry(id) : null))
    const used = new Set(pinnedItems.filter(Boolean).map((e) => botChatId((e as AgentEntry).id) || (e as AgentEntry).id))
    const rest = entries
      .filter((e) => !used.has(e.id))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    let restIdx = 0
    const slots: MicroSlot[] = []
    for (let i = 0; i < 6; i++) {
      const pinnedItem = pinnedItems[i]
      const item = pinnedItem || (restIdx < rest.length ? rest[restIdx++] : null)
      slots.push(build(i, item, Boolean(pinnedItem)))
    }
    return slots
  }

  if (config.agentKeyMode === 'manual') {
    const pinned = Array.isArray(config.pinnedSlots) ? config.pinnedSlots : []
    // The shared config may pin Antigravity conversation ids, which never
    // match Orca agent ids. Only honor manual pins when at least one matches
    // a current agent; otherwise fall through to recent-first sorting.
    const hasMatch = pinned.some((id: any) => typeof id === 'string' && id.trim() && byId.has(id.trim()))
    if (hasMatch) {
      const slots: MicroSlot[] = []
      for (let i = 0; i < 6; i++) {
        const pinnedId = typeof pinned[i] === 'string' && pinned[i].trim() ? pinned[i].trim() : null
        slots.push(build(i, pinnedId ? byId.get(pinnedId) || null : null))
      }
      return slots
    }
  }

  const list = [...entries]
  const priorityScore = (item: AgentEntry) => {
    if (config.agentKeyMode === 'active_first') {
      if (item.phase === 'awaiting' || item.phase === 'error') return 4
      if (item.phase === 'thinking' || item.phase === 'tool') return 3
      if (item.unread) return 2
      return 1
    }
    return 1
  }
  list.sort((a, b) => {
    const diff = priorityScore(b) - priorityScore(a)
    if (diff !== 0) return diff
    return (b.updatedAt || 0) - (a.updatedAt || 0)
  })
  const slots: MicroSlot[] = []
  for (let i = 0; i < 6; i++) slots.push(build(i, list[i] || null))
  return slots
}

function snapshotState(): MicroState {
  const ambientTarget = pickAmbientTargetSlot(currentSlots, focusedSlotIndex, config.ambientSyncMode)
  return {
    pluginVersion: PLUGIN_VERSION,
    connected: nativeConnected,
    deviceKind: typeof nativeDevice?.deviceKind === 'string' ? nativeDevice.deviceKind : null,
    deviceProduct: typeof nativeDevice?.product === 'string' ? nativeDevice.product : null,
    batteryPct,
    isCharging,
    firmwareVersion,
    focusedSlotIndex,
    codexModeActive,
    hardwareLayer,
    inputMonitoring: typeof inputMonitoring === 'string' ? inputMonitoring : 'unknown',
    liveKeymapSynced,
    layoutView: config.layoutView || 'auto',
    effectiveLayoutView:
      config.layoutView === 'made90' || config.layoutView === 'codex_micro'
        ? config.layoutView
        : nativeDevice?.deviceKind === 'codex_micro'
          ? 'codex_micro'
          : 'made90',
    ...(ownerCoord ? ownerCoord.getStatus() : { hardwareOwner: 'orca' as const, isHardwareOwner: true, peerOnline: false, codexOnline: false }),
    ambientTarget: ambientTarget
      ? (() => {
          const mirrorSlot = getEffectiveHiveMirrorSlot()
          const mirroredToSlot =
            config.ambientSync &&
            nativeDevice?.deviceKind === 'made90' &&
            mirrorSlot >= 0 &&
            ambientTarget.slot !== mirrorSlot
              ? mirrorSlot
              : null
          return {
            slot: ambientTarget.slot,
            label: ambientTarget.label,
            title: ambientTarget.title,
            phase: ambientTarget.phase,
            phaseLabel: ambientTarget.phaseLabel,
            colorHex: ambientTarget.colorHex,
            mirroredToSlot,
            mirroredToA1: mirroredToSlot === 0
          }
        })()
      : null,
    lastKeyEvent,
    slots: currentSlots,
    actionCatalog: ACTION_CATALOG,
    phasePalette: paletteForPreset(config.ledSaturation),
    bots,
    botError,
    availableAgents: currentEntries
      .filter((e) => !bots.some((b) => b.homeChatId === e.id || b.chats.some((c) => c.id === e.id)))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, 30)
      .map((e) => ({
        id: e.id,
        title: e.title,
        workspaceName: e.workspaceName,
        phase: e.phase,
        phaseLabel: styleForPhase(e.phase, config.ledSaturation).label,
        updatedAt: e.updatedAt || 0
      })),
    rpcLogs: rpcLogs.slice(0, 20),
    unreadableShortcuts: Object.entries<any>(config.keyBindings || {})
      .filter(([, b]) => b?.action === 'custom_shortcut' && String(b.shortcut || '').trim() && !parseShortcutString(b.shortcut))
      .map(([key]) => key),
    config: {
      layoutView: config.layoutView || 'auto',
      brightness: config.brightness,
      ledSaturation: config.ledSaturation,
      agentKeyMode: config.agentKeyMode || 'recent',
      dialMode: config.dialMode,
      ambientSync: Boolean(config.ambientSync),
      ambientSyncMode: config.ambientSyncMode,
      mirrorAmbientToA1: config.mirrorAmbientToA1 !== false,
      hiveMirrorSlot: getEffectiveHiveMirrorSlot(),
      autoDimMinutes: config.autoDimMinutes,
      dimOnScreenLock: Boolean(config.dimOnScreenLock),
      singlePressFocus: Boolean(config.singlePressFocus),
      layer2Only: Boolean(config.layer2Only),
      slashSubmitMode: config.slashSubmitMode,
      splitMicKey: Boolean(config.splitMicKey),
      made90PhysicalMap: JSON.parse(JSON.stringify(config.made90PhysicalMap || {})),
      keyBindings: JSON.parse(JSON.stringify(config.keyBindings || {})),
      rawKeyAliases: JSON.parse(JSON.stringify(config.rawKeyAliases || {}))
    }
  }
}

function postState(force = false): MicroState {
  const state = snapshotState()
  const sig = JSON.stringify(state)
  if (!force && sig === lastPostSignature) return state
  lastPostSignature = sig
  try {
    api?.panels.post('micro.stateChanged', { state })
  } catch {}
  return state
}

function updateStatusBar(): void {
  if (!api?.host?.has?.('statusBar.update')) return
  const slots = currentSlots
  const awaiting = slots.filter((s) => s.phase === 'awaiting').length
  const working = slots.filter((s) => s.phase === 'thinking' || s.phase === 'tool').length
  const doneUnread = slots.filter((s) => s.unread).length
  const tone = awaiting > 0 ? 'warning' : doneUnread > 0 ? 'success' : working > 0 ? 'accent' : 'neutral'
  const text = awaiting > 0 ? `${awaiting} awaiting` : nativeConnected ? 'Codex Micro' : 'Micro Disconnected'
  const sig = `${tone}|${text}|${nativeConnected}`
  if (sig === lastStatusBarSignature) return
  lastStatusBarSignature = sig
  void (api.host as any)
    .call('statusBar.update', {
      id: 'micro-status',
      text,
      tone,
      tooltip: nativeDevice?.product || 'Codex Micro hardware bridge status (click to open settings)'
    })
    .catch(() => {})
}

const isNewStickPush = createStickLatch()
const ambientPicker = createAmbientTargetPicker({ holdMs: 1400 })
let ambientHoldTimer: any = null

function scheduleAmbientHoldRefresh(delayMs: number): void {
  if (ambientHoldTimer) return
  ambientHoldTimer = setTimeout(() => {
    ambientHoldTimer = null
    syncHardwareLeds(false)
  }, Math.max(20, delayMs))
  ambientHoldTimer.unref?.()
}

function getEffectiveHiveMirrorSlot(): number {
  if (Number.isInteger(config.hiveMirrorSlot)) return config.hiveMirrorSlot
  return config.mirrorAmbientToA1 === false ? -1 : 0
}

const ORCA_LAYER = 2

function layerMode(): boolean {
  return Boolean(config.layer2Only) && nativeDevice?.deviceKind !== 'made90'
}

// In layer mode the layer decides between ChatGPT and Orca, whichever window was in front last.
// An unknown layer counts as not ours.
function ownsDevice(): boolean {
  const owner = !ownerCoord || ownerCoord.isOwner()
  if (!layerMode()) return owner
  return hardwareLayer === ORCA_LAYER && (owner || ownerCoord?.getStatus().hardwareOwner === 'codex')
}

function setCodexMicroLayer(layer: number | null): void {
  if (nativeDevice?.deviceKind === 'made90' || layer === hardwareLayer) return
  micKey.reset('layer change')
  hardwareLayer = layer
  log(`hardware layer ${layer ?? 'unknown'}`)
  if (layerMode()) syncHardwareLeds(true)
}

function syncHardwareLeds(force = false): void {
  const slots = currentSlots
  const isLockedOff = Boolean(config.dimOnScreenLock && screenLocked)
  const idleMs = Date.now() - lastActivityAt
  const autoDimMs = (config.autoDimMinutes || 0) * 60_000
  const isAutoDimmed = autoDimMs > 0 && idleMs >= autoDimMs
  const hasBusyOrUnread = slots.some((s) => s.working || ['thinking', 'tool', 'awaiting', 'done', 'error', 'bot_needs_you'].includes(s.phase))
  const nextDimmed = isLockedOff || (isAutoDimmed && !hasBusyOrUnread)
  if (hasBusyOrUnread && !isLockedOff) lastActivityAt = Date.now()
  dimmed = nextDimmed

  const isMade90 = nativeDevice?.deviceKind === 'made90'
  const mirrorSlot = getEffectiveHiveMirrorSlot()
  const picked = ambientPicker.pick(slots, focusedSlotIndex, config.ambientSyncMode)
  const ambientTarget = picked.target
  if (picked.holdRemainingMs > 0) {
    scheduleAmbientHoldRefresh(picked.holdRemainingMs + 20)
  }
  const sig = JSON.stringify({
    s: slots.map((x) => `${x.phase}:${x.agentId ? 1 : 0}:${x.working ? 1 : 0}`),
    b: config.brightness,
    sat: config.ledSaturation,
    d: dimmed,
    amb: config.ambientSync,
    ambMode: config.ambientSyncMode,
    mirrorSlot,
    m90: isMade90,
    at: ambientTarget?.slot ?? -1,
    atp: ambientTarget?.phase ?? 'unassigned',
    fi: focusedSlotIndex
  })
  if (!force && sig === lastLedSignature) return
  if (!ownsDevice()) {
    lastLedSignature = ''
    return
  }
  lastLedSignature = sig
  if (!nativeConnected) return
  sendRpc(
    buildThStatusRequest(++rpcSeq, slots, config.brightness, dimmed, focusedSlotIndex, config.ambientSync, isMade90, config.ledSaturation, {
      ambientTargetSlot: ambientTarget,
      mirrorTargetSlot: isMade90 ? mirrorSlot : -1
    })
  )
  sendRpc(buildRgbCfgRequest(++rpcSeq, ambientTarget, config.brightness, dimmed, config.ambientSync, isMade90, config.ledSaturation))
  log(
    `LED sync dimmed=${dimmed} codexMode=${codexModeActive} ambient=${ambientTarget?.label ?? '-'}: ${slots
      .map((s) => `${s.label}=${s.phase}`)
      .join(' ')}`
  )
}

function markActivity(): void {
  const wasDimmed = dimmed
  lastActivityAt = Date.now()
  if (wasDimmed) syncHardwareLeds(true)
}

async function persistFocus(): Promise<void> {
  try {
    await api?.storage.set('focusedSlotIndex', focusedSlotIndex)
  } catch {}
}

async function persistAcked(): Promise<void> {
  try {
    await api?.storage.set('ackedAt', Object.fromEntries(acknowledgedAt))
  } catch {}
}

function ackSlot(slotIdx: number): void {
  const target = currentSlots[slotIdx]
  if (target?.agentId) {
    acknowledgedAt.set(target.agentId, Date.now())
    void persistAcked()
    // A done agent that just got acknowledged drops back to idle.
    currentSlots = computeSlots(currentEntries)
  }
}

// Orca opens a link in its own time, so wait until the bot's workspace is the one showing.
async function botIsShowing(name: string): Promise<boolean> {
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 400))
    const context = await (api?.host as any)?.call('workspace.readContext').catch(() => null)
    if (context?.displayName === name) return true
  }
  return false
}

async function openBotSlot(slot: MicroSlot, toType = false): Promise<boolean> {
  const seq = ++botOpenSeq
  try {
    // A later key press wins over one still being looked up.
    const opened = await openBotTarget(slot.agentId || '', () => seq === botOpenSeq)
    if (!opened) return false
    if (toType && opened === 'requested' && !(await botIsShowing(slot.workspaceName))) {
      throw new Error('Orca did not show this bot in time, so nothing was typed.')
    }
    if (seq !== botOpenSeq) return false
    botError = null
    focusApp()
    postState()
    return true
  } catch (e) {
    const message = (e as Error)?.message || String(e)
    botError = { slot: slot.slot, message }
    log(`${slot.label} bot chat did not open: ${message}`)
    postState()
    void (api?.host as any)
      ?.call('notifications.show', { title: `Codex Micro ${slot.label}: chat did not open`, body: message })
      .catch((err: any) => log(`notification failed: ${err?.message || err}`))
    return false
  }
}

async function focusSlotByIndex(index: number): Promise<void> {
  const clamped = Math.max(0, Math.min(5, Number(index) || 0))
  focusedSlotIndex = clamped
  ackSlot(clamped)
  await persistFocus()
  currentSlots = computeSlots(currentEntries)
  syncHardwareLeds(true)
  postState()
  const slot = currentSlots[clamped]
  if (slot?.kind === 'bot') {
    await openBotSlot(slot)
    return
  }
  botOpenSeq++
  if (!slot?.workspaceId || !api) return
  try {
    await (api.host as any).call('workspace.open', { workspaceId: slot.workspaceId })
  } catch {}
  if (slot.terminalId) {
    try {
      await (api.host as any).call('terminal.focus', { terminalId: slot.terminalId })
    } catch {}
  }
}

function focusApp(): void {
  sendBridgeCommand({ cmd: 'activate_app', name: 'Orca' })
}

function bridgeShortcut(spec: string): void {
  const parsed = parseShortcutString(spec)
  if (!parsed) return
  sendBridgeCommand({ cmd: 'keystroke', keyCode: parsed.keyCode, flags: parsed.flags })
}

async function sendTextToSlot(slot: MicroSlot | undefined, text: string, submit: boolean): Promise<void> {
  if (!api) return
  if (slot?.terminalId) {
    try {
      await (api.host as any).call('terminal.sendText', { terminalId: slot.terminalId, text, enter: submit })
      return
    } catch (e) {
      log(`terminal.sendText failed: ${(e as Error)?.message || e}`)
      return
    }
  }
  // Never type into whatever chat is showing when the bot's own chat did not open.
  if (slot?.kind === 'bot' && !(await openBotSlot(slot, true))) return
  // Chat agent (or empty slot): focus its workspace, then paste via the bridge.
  if (slot?.workspaceId) {
    try {
      await (api.host as any).call('workspace.open', { workspaceId: slot.workspaceId })
    } catch {}
  }
  focusApp()
  setTimeout(() => {
    sendBridgeCommand({ cmd: 'paste_text', text, submit })
  }, 70)
}

function sendTextToFocused(text: string, submit: boolean): void {
  void sendTextToSlot(currentSlots[focusedSlotIndex], text, submit)
}

async function approveFocused(): Promise<void> {
  const slot = currentSlots[focusedSlotIndex]
  if (slot?.terminalId && api) {
    try {
      await (api.host as any).call('terminal.sendText', { terminalId: slot.terminalId, text: '', enter: true })
      return
    } catch {}
  }
  if (slot?.kind !== 'bot') void focusSlotByIndex(focusedSlotIndex)
  else if (!(await openBotSlot(slot, true))) return
  focusApp()
  setTimeout(() => bridgeShortcut('enter'), 40)
}

async function rejectFocused(): Promise<void> {
  const slot = currentSlots[focusedSlotIndex]
  if (slot?.terminalId && api) {
    try {
      await (api.host as any).call('terminal.sendText', { terminalId: slot.terminalId, text: '\u001b', enter: false })
      return
    } catch {}
  }
  if (slot?.kind !== 'bot') void focusSlotByIndex(focusedSlotIndex)
  else if (!(await openBotSlot(slot, true))) return
  focusApp()
  setTimeout(() => bridgeShortcut('escape'), 40)
}

async function newConversation(): Promise<void> {
  const slot = currentSlots[focusedSlotIndex]
  if (slot?.kind === 'bot' && !(await openBotSlot(slot, true))) return
  if (slot?.workspaceId && slot.agentName && api) {
    try {
      await (api.host as any).call('agent.launch', { workspaceId: slot.workspaceId, agent: slot.agentName })
      return
    } catch (e) {
      log(`agent.launch failed, falling back to Cmd+N: ${(e as Error)?.message || e}`)
    }
  }
  focusApp()
  setTimeout(() => bridgeShortcut('cmd+n'), 60)
}

const executor = new ActionExecutor(sendBridgeCommand, {
  onSlotFocusChange: (slotIdx: number) => {
    focusedSlotIndex = Math.max(0, Math.min(5, Number(slotIdx) || 0))
    pendingSwitch = {
      seq: pendingSwitch.seq + 1,
      conversationId: currentSlots[focusedSlotIndex]?.agentId || null,
      at: Date.now()
    }
    ackSlot(focusedSlotIndex)
    void persistFocus()
    currentSlots = computeSlots(currentEntries)
    markActivity()
    syncHardwareLeds(true)
    postState()
  },
  focusSlotByIndex: (slotIdx: number) => {
    void focusSlotByIndex(slotIdx)
  },
  focusApp,
  focusAgy: () => {
    ownerCoord?.handoverTo('agy', 'focus_agy')
    sendBridgeCommand({ cmd: 'activate_app', name: 'Antigravity' })
  },
  switchHost: () => {
    ownerCoord?.handoverTo('agy', 'switch_host')
    sendBridgeCommand({ cmd: 'activate_app', name: 'Antigravity' })
  },
  focusCodex: () => {
    ownerCoord?.handoverTo('codex', 'focus_codex', { codexPid: lastCodexPid })
    sendBridgeCommand({ cmd: 'activate_app', name: 'ChatGPT' })
  },
  sendTextToFocused,
  approve: () => void approveFocused(),
  rejectOrStop: () => void rejectFocused(),
  newConversation: () => void newConversation(),
  togglePanel: () => {
    focusApp()
    setTimeout(() => bridgeShortcut('cmd+l'), 60)
  }
})

function executeLogicalKey(logicalKey: string): any {
  const binding = config.keyBindings?.[logicalKey]
  if (!binding) return { executed: false, reason: 'no_binding' }
  return executor.executeBinding(binding, {
    // A bot key exists to open its chat, so one press is enough whatever the agent setting says.
    singlePressFocus:
      config.singlePressFocus || (binding.action === 'agent_slot' && currentSlots[Number(binding.slot ?? 0)]?.kind === 'bot'),
    slashSubmitMode: config.slashSubmitMode,
    focusedSlotIndex
  })
}

const micKey = createMicKey(sendBridgeCommand, log)

function pressMicKey(rawKey: string, logicalKey: string, hasRelease: boolean): any {
  if (!micKey.press(rawKey, logicalKey)) return { executed: false, reason: 'same_press' }
  const binding = config.keyBindings?.[logicalKey]
  const shortcut = hasRelease && binding?.action === 'custom_shortcut' ? parseShortcutString(binding.shortcut) : null
  if (!shortcut) return executeLogicalKey(logicalKey)
  micKey.hold(logicalKey, shortcut)
  focusApp()
  return { executed: true, action: 'custom_shortcut', hold: true }
}

function mapMade90CodexCode(typeByte: number, code: number, splitMicKey: boolean): string | null {
  if (Number(typeByte) !== 0x84) return null
  const c = Number(code)
  if (c >= 0x00 && c <= 0x05) return `agent_${c}`
  switch (c) {
    case 0x06: return 'cmd_1'
    case 0x07: return 'cmd_2'
    case 0x08: return 'cmd_3'
    case 0x09: return 'cmd_4'
    case 0x0a: return splitMicKey ? 'mic_left' : 'mic_wide'
    case 0x0b: return splitMicKey ? 'mic_right' : 'mic_wide'
    case 0x0c: return 'cmd_agy'
    case 0x10: return 'stick_right'
    case 0x12: return 'stick_down'
    case 0x14: return 'stick_left'
    case 0x16: return 'stick_up'
    default: return null
  }
}

function handleHardwareMessage(msg: any): void {
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'status') {
    nativeConnected = Boolean(msg.connected)
    if (msg.device) nativeDevice = msg.device
    inputMonitoring = msg.inputMonitoring ?? inputMonitoring
    accessibilityTrusted = Boolean(msg.accessibility)
    screenLocked = Boolean(msg.screenLocked)
    if (Number.isFinite(Number(msg.codexPid))) {
      lastCodexPid = Math.max(0, Number(msg.codexPid))
    }
    if (typeof msg.frontmostHost === 'string') {
      ownerCoord?.handleFrontmostHost(msg.frontmostHost, { codexPid: lastCodexPid })
    }
    postState()
    updateStatusBar()
    return
  }
  if (msg.type === 'frontmost_changed') {
    if (Number.isFinite(Number(msg.codexPid))) {
      lastCodexPid = Math.max(0, Number(msg.codexPid))
    }
    ownerCoord?.handleFrontmostHost(String(msg.host || ''), { codexPid: lastCodexPid })
    return
  }
  if (msg.type === 'codex_terminated') {
    lastCodexPid = Number.isFinite(Number(msg.codexPid)) ? Math.max(0, Number(msg.codexPid)) : 0
    ownerCoord?.handleExternalTerminated('codex')
    return
  }
  if (msg.type === 'device_connected') {
    micKey.reset('device connected')
    nativeConnected = true
    nativeDevice = msg.device || null
    hardwareLayer = null
    inputMonitoring = msg.inputMonitoring ?? inputMonitoring
    pushLog('SYS', `Connected: ${nativeDevice?.product || 'Codex Micro'}`)
    log(`Connected: ${nativeDevice?.product || 'Codex Micro'}`)
    requestDeviceStatus()
    if (!ownerCoord || ownerCoord.isOwner()) {
      sendBridgeCommand({ cmd: 'read_made90_keymap' })
      syncHardwareLeds(true)
    }
    postState()
    updateStatusBar()
    return
  }
  if (msg.type === 'made90_codex_mode') {
    if (typeof msg.codexMode === 'boolean') codexModeActive = msg.codexMode
    postState()
    return
  }
  if (msg.type === 'device_disconnected') {
    micKey.reset('device disconnected')
    nativeConnected = false
    nativeDevice = null
    batteryPct = null
    codexModeActive = null
    hardwareLayer = null
    liveKeymapSynced = false
    pushLog('SYS', 'Disconnected')
    log('Disconnected')
    postState()
    updateStatusBar()
    return
  }
  if (msg.type === 'config_battery') {
    if (batteryPct === null && Number.isFinite(Number(msg.battery))) batteryPct = Number(msg.battery)
    return
  }
  if (msg.type === 'made90_keymap') {
    if (typeof msg.codexMode === 'boolean') codexModeActive = msg.codexMode
    if (Number(msg.activeLayer) !== hardwareLayer) micKey.reset('layer change')
    if (Number.isFinite(Number(msg.activeLayer))) hardwareLayer = Number(msg.activeLayer)
    liveKeymapSynced = true
    const entries = msg.entries && typeof msg.entries === 'object' ? msg.entries : {}
    const nextMap = { ...config.made90PhysicalMap, knob: 'dial_press', num_lock: 'mode_switch' }
    for (const [phys, entry] of Object.entries<any>(entries)) {
      const logical = mapMade90CodexCode(entry?.typeByte, entry?.code, config.splitMicKey)
      if (logical) nextMap[phys] = logical
      else if (entry && Number.isFinite(Number(entry.typeByte))) nextMap[phys] = 'none'
    }
    const prevJson = JSON.stringify(config.made90PhysicalMap)
    const nextJson = JSON.stringify(nextMap)
    if (prevJson !== nextJson && !noHardware) {
      try {
        config = patchConfig({ made90PhysicalMap: nextMap })
      } catch {}
    } else {
      config = { ...config, made90PhysicalMap: nextMap }
    }
    postState()
    return
  }
  if (msg.type === 'device_error' || msg.type === 'manager_error') {
    pushLog('ERR', msg)
    log(`HID error: ${JSON.stringify(msg).slice(0, 300)}`)
    return
  }
  if (msg.type === 'screen_lock') {
    screenLocked = Boolean(msg.locked)
    if (!screenLocked) lastActivityAt = Date.now()
    syncHardwareLeds(true)
    return
  }
  if (msg.type === 'rpc_rx' && msg.json) {
    const json = msg.json
    const isEcho = json.result && json.result.ok === 1 && !json.method
    if (isEcho) return
    pushLog('RX', json)
    const parsed = parseDeviceRpcMessage(json, config.rawKeyAliases, config.splitMicKey)
    if (!parsed) return
    if (parsed.kind === 'key_up') {
      micKey.up(String(parsed.rawKey || ''))
      return
    }
    if (parsed.kind === 'device_status') {
      if (parsed.battery !== null && parsed.battery !== undefined) batteryPct = parsed.battery
      isCharging = Boolean(parsed.isCharging)
      if (parsed.firmwareVersion) firmwareVersion = parsed.firmwareVersion
      if (parsed.layerIndex !== null) setCodexMicroLayer(parsed.layerIndex)
      postState()
      return
    }
    if (parsed.kind === 'layer_changed') {
      setCodexMicroLayer(parsed.layerIndex)
      // device.status is the documented layer number, so let it confirm the announcement.
      requestDeviceStatus()
      postState()
      return
    }
    if (parsed.kind === 'dial_rotate') {
      if (!ownsDevice()) return
      markActivity()
      lastKeyEvent = { logicalKey: parsed.logicalKey || null, rawKey: parsed.rawKey, at: Date.now() }
      const res = executor.executeDialRotate(parsed.delta, config, { focusedSlotIndex })
      log(`dial ${parsed.delta}: ${JSON.stringify(res)}`)
      postState()
      return
    }
    if (parsed.kind === 'stick_release') {
      isNewStickPush(parsed)
      return
    }
    if (parsed.kind === 'key_press' || parsed.kind === 'stick_dir') {
      if (!ownsDevice()) {
        // A push that began on another layer must not act when the layer changes under it.
        if (parsed.kind === 'stick_dir' && layerMode()) isNewStickPush(parsed)
        return
      }
      markActivity()
      // Holding the stick keeps scrolling; every other action runs once per push.
      if (parsed.kind === 'stick_dir' && !isNewStickPush(parsed)) {
        const action = config.keyBindings?.[parsed.logicalKey || '']?.action
        if (action !== 'scroll_up' && action !== 'scroll_down') return
      }
      const logicalKey = parsed.logicalKey || null
      lastKeyEvent = { logicalKey, rawKey: String(parsed.rawKey || ''), at: Date.now() }
      if (!logicalKey && learnTargetLogical && parsed.rawKey) {
        const rawKey = String(parsed.rawKey)
        if (noHardware) {
          config = mergeConfig({
            ...config,
            rawKeyAliases: { ...(config.rawKeyAliases || {}), [rawKey]: learnTargetLogical }
          })
        } else {
          try {
            config = patchConfig({ rawKeyAliases: { [rawKey]: learnTargetLogical } })
          } catch {}
        }
        log(`learned raw key ${rawKey} -> ${learnTargetLogical}`)
        learnTargetLogical = null
      } else if (logicalKey) {
        const res =
          parsed.kind === 'key_press' && logicalKey.startsWith('mic_')
            ? pressMicKey(String(parsed.rawKey || ''), logicalKey, parsed.act === 1)
            : executeLogicalKey(logicalKey)
        log(`key ${parsed.rawKey} -> ${logicalKey}: ${JSON.stringify(res)}${parsed.kind === 'stick_dir' ? ` distance=${parsed.distance}` : ''}`)
      }
      postState()
      return
    }
  }
}

function requestDeviceStatus(): void {
  if (!nativeConnected || noHardware) return
  sendRpc({ id: ++rpcSeq, method: 'device.status' })
}

function resolveNativeBin(): string | null {
  const exeName = process.platform === 'win32' ? 'codex-micro-hid.exe' : 'codex-micro-hid'
  const localBin = join(PLUGIN_ROOT, 'native', exeName)
  if (existsSync(localBin)) return localBin
  const cachedBin = join(DATA_DIR, 'native', PLUGIN_VERSION, exeName)
  return existsSync(cachedBin) ? cachedBin : null
}

let nativeDownloadPromise: Promise<string | null> | null = null

// Optional per-version pinned SHA-256 digests for release archives.
// When populated for a released version + asset, verification requires an exact match
// against both SHA256SUMS.txt and the pinned digest.
export const PINNED_NATIVE_SHA256: Record<string, Partial<Record<string, string>>> = {}

export function parseSha256ForAsset(sumsText: string, assetName: string): string | null {
  for (const rawLine of sumsText.split(/\r?\n/)) {
    const m = rawLine.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/i)
    if (m && m[2].trim() === assetName) return m[1].toLowerCase()
  }
  return null
}

export function verifyArchiveSha256(
  archiveBuf: any,
  assetName: string,
  sumsText: string,
  version: string = PLUGIN_VERSION,
  pinnedMap: Record<string, Partial<Record<string, string>>> = PINNED_NATIVE_SHA256
): { ok: true; hash: string } | { ok: false; reason: string; expected?: string; actual?: string } {
  const expectedHash = parseSha256ForAsset(sumsText, assetName)
  if (!expectedHash) {
    return { ok: false, reason: `SHA256SUMS.txt missing entry for ${assetName}` }
  }
  const actualHash = createHash('sha256').update(archiveBuf).digest('hex').toLowerCase()
  if (actualHash !== expectedHash) {
    return {
      ok: false,
      reason: `SHA256 mismatch for ${assetName}: expected ${expectedHash}, got ${actualHash}`,
      expected: expectedHash,
      actual: actualHash
    }
  }
  const pinnedHash = pinnedMap[version]?.[assetName]?.toLowerCase()
  if (pinnedHash && actualHash !== pinnedHash) {
    return {
      ok: false,
      reason: `Pinned SHA256 mismatch for ${assetName} (v${version}): expected ${pinnedHash}, got ${actualHash}`,
      expected: pinnedHash,
      actual: actualHash
    }
  }
  return { ok: true, hash: actualHash }
}

const WIN_ZIP_EXTRACT_PS = [
  '$ErrorActionPreference = "Stop"',
  'Add-Type -AssemblyName System.IO.Compression.FileSystem',
  '$destRoot = [System.IO.Path]::GetFullPath($env:CODEX_EXTRACT_DIR)',
  'if (-not $destRoot.EndsWith([System.IO.Path]::DirectorySeparatorChar)) { $destRoot += [System.IO.Path]::DirectorySeparatorChar }',
  '$zip = [System.IO.Compression.ZipFile]::OpenRead($env:CODEX_ARCHIVE_PATH)',
  'try {',
  '  $found = $false',
  '  foreach ($entry in $zip.Entries) {',
  '    $targetPath = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($destRoot, $entry.FullName))',
  '    if (-not $targetPath.StartsWith($destRoot, [System.StringComparison]::OrdinalIgnoreCase)) {',
  '      throw "Zip entry escapes destination: $($entry.FullName)"',
  '    }',
  '    if ($entry.FullName -eq $env:CODEX_EXPECTED_BIN) {',
  '      [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $targetPath, $true)',
  '      $found = $true',
  '    }',
  '  }',
  '  if (-not $found) { throw "Archive missing expected entry: $($env:CODEX_EXPECTED_BIN)" }',
  '} finally {',
  '  $zip.Dispose()',
  '}'
].join('; ')

function execFileAsync(cmd: string, args: string[], env?: Record<string, string | undefined>): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 30000, ...(env ? { env } : {}) }, (err: any) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

async function downloadNativeBinForPlatform(): Promise<string | null> {
  const isWin = process.platform === 'win32'
  const isMac = process.platform === 'darwin'
  if (!isWin && !isMac) {
    log(`Unsupported platform for native HID bridge: ${process.platform}`)
    return null
  }
  const exeName = isWin ? 'codex-micro-hid.exe' : 'codex-micro-hid'
  const archiveName = isWin ? 'codex-micro-bridge-win32-x64.zip' : 'codex-micro-bridge-darwin.tar.gz'
  const destDir = join(DATA_DIR, 'native', PLUGIN_VERSION)
  const destBin = join(destDir, exeName)
  if (existsSync(destBin)) return destBin

  // Require the exact release matching PLUGIN_VERSION (no silent latest fallback).
  const baseUrl = `https://github.com/${GITHUB_REPO}/releases/download/v${PLUGIN_VERSION}`

  let archiveBuf: any = null
  let sumsText = ''
  let lastErr = ''

  try {
    log(`Downloading native HID bridge (${archiveName}) from ${baseUrl}...`)
    const [archRes, sumsRes] = await Promise.all([
      fetch(`${baseUrl}/${archiveName}`, {
        headers: { 'User-Agent': `codex-micro-bridge/${PLUGIN_VERSION}` },
        signal: AbortSignal.timeout(30000)
      }),
      fetch(`${baseUrl}/SHA256SUMS.txt`, {
        headers: { 'User-Agent': `codex-micro-bridge/${PLUGIN_VERSION}` },
        signal: AbortSignal.timeout(15000)
      })
    ])
    if (!archRes.ok || !sumsRes.ok) {
      lastErr = `HTTP ${archRes.status}/${sumsRes.status}`
    } else {
      archiveBuf = Buffer.from(await archRes.arrayBuffer())
      sumsText = await sumsRes.text()
    }
  } catch (err: any) {
    lastErr = err?.message || String(err)
  }

  if (!archiveBuf || !sumsText) {
    log(`Failed to download native HID bridge: ${lastErr || 'unknown error'}`)
    return null
  }

  const verified = verifyArchiveSha256(archiveBuf, archiveName, sumsText, PLUGIN_VERSION)
  if (!verified.ok) {
    log(verified.reason)
    return null
  }

  const tmpDir = join(DATA_DIR, 'native', `.tmp-${process.pid}-${Date.now()}`)
  try {
    mkdirSync(tmpDir, { recursive: true, mode: 0o700 })
    const archivePath = join(tmpDir, archiveName)
    const extractDir = join(tmpDir, 'out')
    mkdirSync(extractDir, { recursive: true, mode: 0o700 })
    writeFileSync(archivePath, archiveBuf, { mode: 0o600 })

    if (isWin) {
      await execFileAsync(
        'powershell',
        ['-NoProfile', '-Command', WIN_ZIP_EXTRACT_PS],
        {
          ...process.env,
          CODEX_ARCHIVE_PATH: archivePath,
          CODEX_EXTRACT_DIR: extractDir,
          CODEX_EXPECTED_BIN: exeName
        }
      )
    } else {
      await execFileAsync('tar', ['-xzf', archivePath, '-C', extractDir, exeName])
    }

    const extractedBin = join(extractDir, exeName)
    if (!existsSync(extractedBin) || !lstatSync(extractedBin).isFile()) {
      log(`Archive ${archiveName} did not contain regular file ${exeName}`)
      return null
    }
    if (!isWin) chmodSync(extractedBin, 0o700)
    mkdirSync(destDir, { recursive: true, mode: 0o700 })
    renameSync(extractedBin, destBin)
    log(`Native HID bridge verified (SHA256) and cached at ${destBin}`)
    return destBin
  } catch (err: any) {
    log(`Failed to extract native HID bridge: ${err?.message || err}`)
    return null
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  }
}

function ensureNativeBinAsync(): void {
  if (noHardware || stopped || nativeDownloadPromise) return
  nativeDownloadPromise = downloadNativeBinForPlatform()
    .then((bin) => {
      nativeDownloadPromise = null
      if (stopped) return null
      if (bin) {
        startNativeBridge()
      } else {
        clearTimeout(bridgeRestartTimer)
        bridgeRestartTimer = setTimeout(startNativeBridge, 30000)
        bridgeRestartTimer.unref?.()
      }
      return bin
    })
    .catch(() => {
      nativeDownloadPromise = null
      return null
    })
}

function startNativeBridge(): void {
  if (noHardware || stopped) return
  const bin = resolveNativeBin()
  if (!bin) {
    log('Native HID binary not bundled; fetching from GitHub Release...')
    ensureNativeBinAsync()
    return
  }
  bridgeLineBuf = ''
  try {
    bridgeProc = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'] })
  } catch (e) {
    log(`Failed to spawn HID bridge: ${(e as Error)?.message || e}`)
    return
  }
  micKey.helperStarted()
  bridgeProc.stdout.on('data', (chunk: Buffer) => {
    bridgeLineBuf += chunk.toString('utf8')
    let nl: number
    while ((nl = bridgeLineBuf.indexOf('\n')) !== -1) {
      const line = bridgeLineBuf.slice(0, nl).trim()
      bridgeLineBuf = bridgeLineBuf.slice(nl + 1)
      if (!line) continue
      try {
        handleHardwareMessage(JSON.parse(line))
      } catch {}
    }
  })
  bridgeProc.stderr.on('data', (chunk: Buffer) => {
    const s = chunk.toString('utf8').trim()
    if (s) log(`HID bridge: ${s.slice(0, 300)}`)
  })
  bridgeProc.on('exit', bridgeExited)
}

export function bridgeExited(code: number): void {
  micKey.reset('helper exit')
  nativeConnected = false
  hardwareLayer = null
  bridgeProc = null
  postState()
  updateStatusBar()
  if (stopped) return
  log(`HID helper exited (${code}), restarting in 2.5s`)
  clearTimeout(bridgeRestartTimer)
  bridgeRestartTimer = setTimeout(startNativeBridge, 2500)
  bridgeRestartTimer.unref?.()
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([
    p,
    new Promise<null>((resolve) => {
      setTimeout(() => resolve(null), ms)
    })
  ])
}

async function collectViaHost(workspaces: any[]): Promise<{ entries: AgentEntry[]; error: string }> {
  let error = ''
  const perWorkspace = await Promise.all(
    workspaces.slice(0, 20).map(async (ws) => {
      try {
        const r = await withTimeout((api!.host as any).call('agents.list', { workspaceId: ws.id }), 4000)
        return { ws, agents: Array.isArray((r as any)?.agents) ? (r as any).agents : [], error: '' }
      } catch (e) {
        return { ws, agents: [] as any[], error: (e as Error)?.message || String(e) }
      }
    })
  )
  const entries: AgentEntry[] = []
  for (const { ws, agents, error: wsError } of perWorkspace) {
    if (wsError && !error) error = wsError
    for (const a of agents) {
      const id = String(a.sessionId || a.terminalId || `${ws.id}:${a.title ?? ''}`)
      const state = String(a.state || '')
      const startedAt = Number(a.stateStartedAt || 0)
      const mapped = phaseForState(state, id, startedAt)
      entries.push({
        id,
        title: String(a.title || a.agent || 'agent'),
        workspaceName: String(ws.name || ''),
        workspaceId: String(ws.id),
        terminalId: a.terminalId ? String(a.terminalId) : null,
        kind: a.terminalId ? 'terminal' : 'chat',
        agentName: String(a.agent || ''),
        state,
        phase: mapped.phase,
        unread: mapped.unread,
        updatedAt: startedAt
      })
    }
  }
  return { entries, error }
}

function execFileText(bin: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: 8000, maxBuffer: 8 * 1024 * 1024 }, (err: any, stdout: any) => {
      if (err) reject(err)
      else resolve(String(stdout))
    })
  })
}

// Fallback source: `orca agent list --json` reliably lists chat and terminal
// agents across workspaces. Used when the host API returns no agents (seen
// with chat-only setups). Workspace ids are mapped back via workspace paths.
async function collectViaCli(workspaces: any[]): Promise<AgentEntry[]> {
  const wsByPath = new Map<string, any>(workspaces.map((w) => [String(w.path || ''), w]))
  for (const bin of orcaCliCandidates()) {
    try {
      const stdout = await execFileText(bin, ['agent', 'list', '--json'])
      const parsed = JSON.parse(stdout)
      const rawAgents = Array.isArray(parsed?.result?.agents) ? parsed.result.agents : parsed?.agents
      if (!Array.isArray(rawAgents)) continue
      const entries: AgentEntry[] = []
      for (const a of rawAgents) {
        const id = String(a.orcaSessionId || a.sessionId || a.terminalId || `${a.worktreeId ?? ''}:${a.title ?? ''}`)
        const state = String(a.state || '')
        const startedAt = Number(a.updatedAt || a.stateStartedAt || 0)
        const mapped = phaseForState(state, id, startedAt)
        const worktreeId = String(a.worktreeId || '')
        const sep = worktreeId.indexOf('::')
        const wsPath = sep >= 0 ? worktreeId.slice(sep + 2) : ''
        const ws = wsByPath.get(wsPath)
        entries.push({
          id,
          title: String(a.title || a.agent || 'agent'),
          workspaceName: String(a.workspace || ws?.name || ''),
          workspaceId: ws?.id ? String(ws.id) : null,
          terminalId: a.terminalId ? String(a.terminalId) : null,
          kind: a.kind === 'terminal' || a.terminalId ? 'terminal' : 'chat',
          agentName: String(a.agent || ''),
          state,
          phase: mapped.phase,
          unread: mapped.unread,
          updatedAt: startedAt
        })
      }
      return entries
    } catch {
      continue
    }
  }
  return []
}

// Runs beside refreshAgents, never blocking it. The bot list costs one CLI call per bot, so it is
// read at most once a minute, and only for an open panel or a pinned bot.
function refreshBots(forPanel = false): Promise<void> {
  const pinned = orcaPinnedSlots.some((id) => parseBotTarget(id))
  if (!forPanel && !pinned) return Promise.resolve()
  if (botRefresh) return botRefresh
  botRefresh = (async () => {
    try {
      if (Date.now() - botsLoadedAt >= 60_000) {
        botsLoadedAt = Date.now()
        bots = await loadBots(bots)
      }
      if (pinned && Date.now() - chatStatesLoadedAt >= 5000) {
        chatStatesLoadedAt = Date.now()
        chatStates = await loadChatStates()
      }
    } catch (e) {
      log(`bot refresh failed: ${(e as Error)?.message || e}`)
    }
    void refreshBotWork()
    currentSlots = computeSlots(currentEntries)
    syncHardwareLeds(false)
    postState()
  })().finally(() => {
    // Not inside the body: with nothing due it ends before `botRefresh` is even assigned.
    botRefresh = null
  })
  return botRefresh
}

// Open tasks change slowly and may come from another server, so read them every 30 seconds and on
// their own: a slow server must not hold up the chat status of the other keys.
function refreshBotWork(): Promise<void> {
  const ids = orcaPinnedSlots.map(parseBotTarget).filter((t) => t && !t.chatId).map((t) => t!.botId)
  const pinned = bots.filter((b) => ids.includes(b.id))
  if (botWorkRefresh || !pinned.length || Date.now() - botWorkLoadedAt < 30_000) return botWorkRefresh || Promise.resolve()
  botWorkLoadedAt = Date.now()
  botWorkRefresh = (async () => {
    botWork = new Map(await Promise.all(pinned.map(async (b) => [b.id, await loadBotWork(b)] as [string, BotWork])))
    botWorkRefresh = null
    currentSlots = computeSlots(currentEntries)
    syncHardwareLeds(false)
    postState()
  })()
  return botWorkRefresh
}

let lastCliPollAt = 0

function refreshAgents(): Promise<void> {
  if (!api) return Promise.resolve()
  void refreshBots()
  // Share one in-flight refresh: event-driven and panel-driven callers that
  // arrive mid-refresh await the same snapshot instead of returning stale state.
  if (refreshingPromise) return refreshingPromise
  refreshingPromise = (async () => {
    refreshing = true
    try {
    let workspaces: any[] = []
    try {
      const r = await withTimeout((api.host as any).call('workspace.list', { includeStatus: false }), 4000)
      workspaces = Array.isArray((r as any)?.workspaces) ? (r as any).workspaces : []
    } catch (e) {
      log(`workspace.list failed: ${(e as Error)?.message || e}`)
    }
    const hostResult = await collectViaHost(workspaces)
    let entries = hostResult.entries
    let source = 'host'
    const nowMs = Date.now()
    if (entries.length === 0 && !noHardware && (hostResult.error || nowMs - lastCliPollAt >= 30_000)) {
      lastCliPollAt = nowMs
      const cliEntries = await collectViaCli(workspaces)
      if (cliEntries.length > 0) {
        entries = cliEntries
        source = 'cli'
      }
    }
    const diagSig = `${source}|${workspaces.length}|${entries.length}|${hostResult.error}`
    if (diagSig !== lastDiagSignature) {
      lastDiagSignature = diagSig
      log(
        `refreshAgents[${source}]: workspaces=${workspaces.length} agents=${entries.length}` +
          (hostResult.error ? ` agents.list error: ${hostResult.error}` : '')
      )
    }
    currentEntries = entries
    currentSlots = computeSlots(entries)
    syncHardwareLeds(false)
    postState()
      updateStatusBar()
    } finally {
      refreshing = false
      refreshingPromise = null
    }
  })()
  return refreshingPromise
}

function scheduleRefresh(): void {
  clearTimeout(refreshTimer)
  refreshTimer = setTimeout(() => {
    void refreshAgents()
  }, 150)
  refreshTimer.unref?.()
}

function testLed(): MicroState {
  markActivity()
  if (nativeConnected && (!layerMode() || ownsDevice())) {
    const pal = paletteForPreset(config.ledSaturation)
    const testColors = [pal.thinking.colorInt, pal.tool.colorInt, pal.done.colorInt, pal.awaiting.colorInt, pal.error.colorInt, pal.idle.colorInt]
    sendRpc({
      id: ++rpcSeq,
      method: 'v.oai.thstatus',
      params: testColors.map((c: number, id: number) => ({ id, c, b: 1.0, e: 1, s: 0.5, sk: 0, sa: 0 }))
    })
    sendRpc({
      id: ++rpcSeq,
      method: 'v.oai.rgbcfg',
      params: {
        keys: { e: 1, b: 0.9, s: 0.5, m: 1, c: 0xffffff },
        ambient: { e: 4, b: 1.0, s: 0.65, m: 1, c: config.ledSaturation === 'soft' ? 0x38bdf8 : 0x00e5ff }
      }
    })
    const t: any = setTimeout(() => syncHardwareLeds(true), 3000)
    t.unref?.()
    timers.push(t)
  }
  return snapshotState()
}

function applyConfigPatch(patch: MicroConfigPatch): MicroState {
  if (patch.keyBindings || patch.rawKeyAliases || patch.splitMicKey !== undefined) micKey.reset('settings change')
  if (noHardware) {
    const forbidden = new Set(['__proto__', 'constructor', 'prototype'])
    const keyBindings = { ...(config.keyBindings || {}) }
    for (const [k, v] of Object.entries(patch.keyBindings || {})) {
      if (forbidden.has(k) || !v || typeof v !== 'object') continue
      keyBindings[k] = { ...(keyBindings[k] || {}), ...v }
    }
    const made90PhysicalMap = { ...(config.made90PhysicalMap || {}) }
    for (const [k, v] of Object.entries(patch.made90PhysicalMap || {})) {
      if (!forbidden.has(k) && typeof v === 'string' && v) made90PhysicalMap[k] = v
    }
    const rawKeyAliases = { ...(config.rawKeyAliases || {}) }
    for (const [k, v] of Object.entries(patch.rawKeyAliases || {})) {
      if (!forbidden.has(k) && typeof v === 'string' && v) rawKeyAliases[k] = v
    }
    config = mergeConfig({ ...config, ...patch, keyBindings, made90PhysicalMap, rawKeyAliases })
  } else {
    try {
      config = patchConfig(patch)
    } catch (e) {
      log(`patchConfig failed: ${(e as Error)?.message || e}`)
    }
  }
  // Phases/labels depend on saturation preset; recompute slot styles.
  currentSlots = computeSlots(currentEntries)
  syncHardwareLeds(false)
  return postState(true)
}

export function ownershipChanged(isOwn: boolean): void {
  lastLedSignature = ''
  if (isOwn) syncHardwareLeds(true)
  else micKey.reset('hardware handed over')
  postState(true)
  updateStatusBar()
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  api = orca
  stopped = false
  lastCodexPid = 0
  noHardware = process.env.MICRO_ORCA_NO_HARDWARE === '1'
  config = noHardware ? defaultConfig() : loadConfig()
  ownerCoord = createOwnerCoordinator({
    selfId: 'orca',
    enabled: !noHardware,
    onOwnershipChange: ownershipChanged
  })
  ownerCoord.register()
  botsLoadedAt = 0
  chatStatesLoadedAt = 0
  botWorkLoadedAt = 0
  botError = null

  try {
    const focused = await orca.storage.get('focusedSlotIndex')
    if (typeof focused === 'number' && Number.isFinite(focused)) focusedSlotIndex = Math.max(0, Math.min(5, focused))
  } catch {}
  try {
    const pins = await orca.storage.get('orcaPinnedSlots')
    if (Array.isArray(pins)) {
      orcaPinnedSlots = [0, 1, 2, 3, 4, 5].map((i) => (typeof pins[i] === 'string' && isSafeAgentId(pins[i]) ? String(pins[i]) : null))
    }
  } catch {}
  try {
    const acked = await orca.storage.get('ackedAt')
    if (acked && typeof acked === 'object') {
      acknowledgedAt = new Map(Object.entries(acked as Record<string, number>).map(([k, v]) => [k, Number(v) || 0]))
    }
  } catch {}

  disposables.push(
    orca.panels.handle('micro.getState', async () => {
      void refreshBots(true)
      await refreshAgents()
      return snapshotState()
    })
  )
  disposables.push(
    orca.panels.handle('micro.saveConfig', async (input: any) => {
      return applyConfigPatch((input?.patch || {}) as MicroConfigPatch)
    })
  )
  disposables.push(
    orca.panels.handle('micro.focusSlot', async (input: any) => {
      await focusSlotByIndex(Number(input?.index || 0))
      return snapshotState()
    })
  )
  disposables.push(
    orca.panels.handle('micro.refresh', async () => {
      if (!bridgeProc && !noHardware) startNativeBridge()
      botsLoadedAt = 0
      botWorkLoadedAt = 0
      void refreshBots(true)
      await refreshAgents()
      requestDeviceStatus()
      sendBridgeCommand({ cmd: 'read_made90_keymap' })
      syncHardwareLeds(true)
      return snapshotState()
    })
  )
  disposables.push(
    orca.panels.handle('micro.testLed', async () => testLed())
  )
  disposables.push(
    orca.panels.handle('micro.simulateKey', async (input: any) => {
      const key = String(input?.logicalKey || '')
      if (key) {
        const res = executeLogicalKey(key)
        log(`simulate ${key}: ${JSON.stringify(res)}`)
      }
      return snapshotState()
    })
  )

  disposables.push(
    orca.panels.handle('micro.togglePin', async (input: any) => {
      const index = Math.max(0, Math.min(5, Number(input?.index || 0)))
      const slot = currentSlots[index]
      if (slot?.agentId) {
        if (orcaPinnedSlots[index] === slot.agentId) {
          orcaPinnedSlots[index] = null
        } else {
          orcaPinnedSlots = orcaPinnedSlots.map((id) => (id === slot.agentId ? null : id))
          orcaPinnedSlots[index] = slot.agentId
        }
        try {
          await orca.storage.set('orcaPinnedSlots', orcaPinnedSlots)
        } catch {}
        currentSlots = computeSlots(currentEntries)
        syncHardwareLeds(true)
        log(`togglePin A${index + 1} -> ${orcaPinnedSlots[index] ?? 'unpinned'}`)
      }
      return postState(true)
    })
  )
  disposables.push(
    orca.panels.handle('micro.setSlotPin', async (input: any) => {
      const index = Math.max(0, Math.min(5, Number(input?.index || 0)))
      const rawAgentId = typeof input?.agentId === 'string' ? input.agentId.trim() : ''
      if (rawAgentId && !isSafeAgentId(rawAgentId)) {
        throw new Error('Invalid agent or bot identifier')
      }
      const agentId = rawAgentId || null
      if (agentId) {
        orcaPinnedSlots = orcaPinnedSlots.map((id) => (id === agentId ? null : id))
      }
      orcaPinnedSlots[index] = agentId
      if (botError?.slot === index) botError = null
      chatStatesLoadedAt = 0
      botWorkLoadedAt = 0
      void refreshBots()
      try {
        await orca.storage.set('orcaPinnedSlots', orcaPinnedSlots)
      } catch {}
      currentSlots = computeSlots(currentEntries)
      syncHardwareLeds(false)
      log(`setSlotPin A${index + 1} -> ${agentId ?? 'unpinned'}`)
      return postState(true)
    })
  )
  disposables.push(
    orca.panels.handle('micro.learnRaw', async (input: any) => {
      learnTargetLogical = String(input?.logicalKey || '') || null
      log(`learnRaw armed for ${learnTargetLogical}`)
      return snapshotState()
    })
  )

  disposables.push(
    orca.panels.handle('micro.resetLayout', async () => {
      micKey.reset('settings change')
      const resetPatch = {
        keyBindings: JSON.parse(JSON.stringify(DEFAULT_KEY_BINDINGS)),
        made90PhysicalMap: JSON.parse(JSON.stringify(DEFAULT_MADE90_MAP)),
        rawKeyAliases: {}
      }
      if (noHardware) {
        config = mergeConfig({ ...config, ...resetPatch })
      } else {
        try {
          config = patchConfig(resetPatch, { replaceMaps: true })
        } catch (e) {
          log(`patchConfig failed: ${(e as Error)?.message || e}`)
        }
      }
      syncHardwareLeds(true)
      return postState(true)
    })
  )
  disposables.push(
    orca.panels.handle('micro.checkUpdate', async () => {
      return checkGithubUpdate()
    })
  )
  disposables.push(
    orca.panels.handle('micro.openPrivacy', async () => {
      if (process.platform === 'darwin') {
        try {
          execFile('/usr/bin/open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent'], () => {})
        } catch {}
      }
      return { ok: true }
    })
  )
  disposables.push(
    orca.panels.handle('micro.focusAgentId', async (input: any) => {
      const index = currentSlots.findIndex((s) => s.agentId === String(input?.agentId || ''))
      if (index >= 0) void focusSlotByIndex(index)
      return snapshotState()
    })
  )

  disposables.push(
    orca.commands.register('micro.openPanel', async () => {
      void refreshAgents()
      return openSettingsTab()
    })
  )
  disposables.push(
    orca.commands.register('micro.refresh', async () => {
      await refreshAgents()
      requestDeviceStatus()
      const awaiting = currentSlots.filter((s) => s.phase === 'awaiting').length
      return `Codex Micro: ${nativeConnected ? 'Connected' : 'Disconnected'}, ${awaiting} agent${awaiting === 1 ? '' : 's'} awaiting attention`
    })
  )

  try {
    disposables.push(
      orca.events.on('agent.status.changed', () => {
        scheduleRefresh()
      })
    )
  } catch {}
  try {
    disposables.push(
      orca.events.on('workspace.changed', () => {
        scheduleRefresh()
      })
    )
  } catch {}

  await refreshAgents()
  startNativeBridge()

  const poll: any = setInterval(() => {
    void refreshAgents()
    if (layerMode() && hardwareLayer === null) requestDeviceStatus()
  }, 5000)
  poll.unref?.()
  timers.push(poll)
  const ledTick: any = setInterval(() => syncHardwareLeds(false), 10000)
  ledTick.unref?.()
  timers.push(ledTick)
  const statusTick: any = setInterval(() => requestDeviceStatus(), 60000)
  statusTick.unref?.()
  timers.push(statusTick)

  updateStatusBar()
  log(`Codex Micro worker ready (hardware ${noHardware ? 'disabled' : 'enabled'}, ${currentSlots.filter((s) => s.agentId).length} agents)`)
}

/** Lets tests play the HID bridge: feed it messages and read what the worker sends back. */
export const bridge = {
  receive: handleHardwareMessage,
  attach: (stdin: { write(line: string): void }) => {
    bridgeProc = { stdin }
  }
}

export function deactivate(): void {
  stopped = true
  micKey.reset('plugin stopped')
  ownerCoord?.unregister()
  ownerCoord = null
  for (const t of timers) clearInterval(t)
  clearTimeout(refreshTimer)
  clearTimeout(bridgeRestartTimer)
  for (const d of disposables) {
    try {
      d.dispose()
    } catch {}
  }
  disposables.length = 0
  try {
    bridgeProc?.stdin?.end()
    bridgeProc?.kill?.('SIGTERM')
  } catch {}
  bridgeProc = null
  nativeConnected = false
  api = null
}
