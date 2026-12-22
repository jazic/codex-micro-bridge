// Native Orca TSX panel for Codex Micro / MelGeek MADE90 (Codex Mode).
// @author zhongzhaorui
import {
  Badge,
  Box,
  Button,
  Callout,
  Grid,
  Heading,
  Input,
  plugin,
  Row,
  Select,
  Separator,
  Slider,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  atom,
  read,
  set,
  type PanelContext,
  type Tone
} from 'orca'
import type { MicroConfigPatch, MicroSlot, MicroState } from './protocol'
import './protocol'

const serverState = atom<MicroState | null>(null)
const brightnessDraft = atom<number | null>(null)
const liveKeyAtom = atom<{ logicalKey: string | null; rawKey: string; at: number } | null>(null)
const selectedLogicalAtom = atom('selLogical', 'cmd_2', { persist: 'memory' })
const selectedPhysAtom = atom('selPhys', 'num_mul', { persist: 'memory' })
const updateCheckAtom = atom<{ checking: boolean; text: string; releaseUrl: string }>(
  'updateCheck',
  { checking: false, text: '', releaseUrl: '' },
  { persist: 'memory' }
)

async function checkForUpdate(): Promise<void> {
  set(updateCheckAtom, { checking: true, text: 'Checking for updates…', releaseUrl: '' })
  try {
    const res: any = await plugin.request('micro.checkUpdate', {})
    if (res?.ok) {
      if (res.hasUpdate) {
        set(updateCheckAtom, {
          checking: false,
          text: `Update available: v${res.latestVersion} (current: v${res.currentVersion})`,
          releaseUrl: res.releaseUrl || ''
        })
      } else {
        set(updateCheckAtom, {
          checking: false,
          text: `Up to date (v${res.currentVersion})`,
          releaseUrl: ''
        })
      }
    } else {
      set(updateCheckAtom, { checking: false, text: `Check failed: ${res?.error || 'Network error'}`, releaseUrl: '' })
    }
  } catch (err: any) {
    set(updateCheckAtom, { checking: false, text: `Check failed: ${err?.message || 'Network error'}`, releaseUrl: '' })
  }
}

let liveClearTimer: ReturnType<typeof setTimeout> | null = null
let brightnessDebounceTimer: ReturnType<typeof setTimeout> | null = null
let lastSeenKeyAt = 0

function applyServerState(state: MicroState): void {
  set(serverState, state)
  const ev = state.lastKeyEvent
  if (ev && ev.at && ev.at !== lastSeenKeyAt && Date.now() - ev.at < 2000) {
    lastSeenKeyAt = ev.at
    set(liveKeyAtom, ev)
    if (liveClearTimer) clearTimeout(liveClearTimer)
    liveClearTimer = setTimeout(() => {
      set(liveKeyAtom, null)
    }, 900)
  }
}

async function savePatch(patch: MicroConfigPatch): Promise<void> {
  try {
    const state = await plugin.request('micro.saveConfig', { patch })
    applyServerState(state)
    if ('brightness' in patch) set(brightnessDraft, null)
  } catch {}
}

function scheduleBrightnessSave(val: number, currentVal: number): void {
  set(brightnessDraft, val)
  if (val === currentVal) {
    if (brightnessDebounceTimer) {
      clearTimeout(brightnessDebounceTimer)
      brightnessDebounceTimer = null
    }
    return
  }
  if (brightnessDebounceTimer) clearTimeout(brightnessDebounceTimer)
  brightnessDebounceTimer = setTimeout(() => {
    brightnessDebounceTimer = null
    void savePatch({ brightness: val })
  }, 180)
}

async function focusSlot(index: number): Promise<void> {
  try {
    const state = await plugin.request('micro.focusSlot', { index })
    applyServerState(state)
  } catch {}
}

async function togglePin(index: number): Promise<void> {
  try {
    const state = await plugin.request('micro.togglePin', { index })
    applyServerState(state)
  } catch {}
}

async function learnRaw(logicalKey: string): Promise<void> {
  try {
    const state = await plugin.request('micro.learnRaw', { logicalKey })
    applyServerState(state)
  } catch {}
}

async function refresh(): Promise<void> {
  try {
    const state = await plugin.request('micro.refresh')
    applyServerState(state)
  } catch {}
}

async function testLed(): Promise<void> {
  try {
    const state = await plugin.request('micro.testLed')
    applyServerState(state)
  } catch {}
}

async function simulate(logicalKey: string): Promise<void> {
  if (!logicalKey || logicalKey === 'none' || logicalKey === 'mode_switch') return
  try {
    const state = await plugin.request('micro.simulateKey', { logicalKey })
    applyServerState(state)
  } catch {}
}

async function resetLayout(): Promise<void> {
  try {
    const state = await plugin.request('micro.resetLayout')
    applyServerState(state)
  } catch {}
}

async function openPrivacySettings(): Promise<void> {
  try {
    await plugin.request('micro.openPrivacy')
  } catch {}
}

export function setup(ctx: PanelContext): void {
  lastSeenKeyAt = 0
  ctx.subscriptions.push(
    plugin.on('micro.stateChanged', ({ state }) => {
      applyServerState(state)
    }),
    {
      dispose: () => {
        if (liveClearTimer) {
          clearTimeout(liveClearTimer)
          liveClearTimer = null
        }
        if (brightnessDebounceTimer) {
          clearTimeout(brightnessDebounceTimer)
          brightnessDebounceTimer = null
        }
      }
    }
  )
  void plugin
    .request('micro.getState')
    .then((state) => applyServerState(state))
    .catch(() => {})
}

function phaseTone(phase: string): Tone {
  if (phase === 'thinking' || phase === 'tool') return 'accent'
  if (phase === 'awaiting') return 'warning'
  if (phase === 'done') return 'success'
  if (phase === 'error') return 'danger'
  return 'neutral'
}

const ACTION_OPTIONS = [
  { value: 'focus_orca', label: 'Focus Orca' },
  { value: 'switch_host', label: 'Switch Orca ↔ AGY (Hand Over Keyboard)' },
  { value: 'focus_agy', label: 'Focus Antigravity (Hand Over Keyboard)' },
  { value: 'focus_codex', label: 'Focus ChatGPT / Codex (Yield Keyboard)' },
  { value: 'new_conversation', label: 'New Conversation (Cmd+N)' },
  { value: 'toggle_panel', label: 'Toggle Side Panel (Cmd+L)' },
  { value: 'approve', label: 'Approve / Send (Enter)' },
  { value: 'reject_or_stop', label: 'Cancel / Stop (Esc)' },
  { value: 'dictation', label: 'Voice Dictation (Fn×2 / F5)' },
  { value: 'slash_plan', label: '/plan (Planning Mode)' },
  { value: 'slash_compact', label: '/compact (Compact Context)' },
  { value: 'slash_review', label: '/review (Code Review)' },
  { value: 'slash_clear', label: '/clear (Clear Session)' },
  { value: 'slot_prev', label: 'Previous Agent Slot' },
  { value: 'slot_next', label: 'Next Agent Slot' },
  { value: 'scroll_up', label: 'Scroll Up' },
  { value: 'scroll_down', label: 'Scroll Down' },
  { value: 'custom_text', label: 'Custom Text / Command' },
  { value: 'custom_shortcut', label: 'Custom Shortcut' },
  { value: 'none', label: 'Unbound' }
]

const LOGICAL_META: Record<string, { label: string; badge: string }> = {
  agent_0: { label: 'A1 · Agent 1', badge: 'A1' },
  agent_1: { label: 'A2 · Agent 2', badge: 'A2' },
  agent_2: { label: 'A3 · Agent 3', badge: 'A3' },
  agent_3: { label: 'A4 · Agent 4', badge: 'A4' },
  agent_4: { label: 'A5 · Agent 5', badge: 'A5' },
  agent_5: { label: 'A6 · Agent 6', badge: 'A6' },
  cmd_1: { label: 'C1 · Command Key 1', badge: 'C1' },
  cmd_2: { label: 'C2 · Command Key 2', badge: 'C2' },
  cmd_3: { label: 'C3 · Command Key 3', badge: 'C3' },
  cmd_4: { label: 'C4 · Command Key 4', badge: 'C4' },
  mic_wide: { label: 'C5 · Command Key 5 / Mic', badge: 'C5' },
  mic_left: { label: 'C5 · Mic Left Key', badge: 'C5' },
  mic_right: { label: 'C6 · Command Key 6', badge: 'C6' },
  cmd_agy: { label: 'C7 · Command Key 7 (Orca)', badge: 'C7' },
  dial_press: { label: 'D · Dial Press', badge: 'D' },
  stick_up: { label: 'JU · Stick Up', badge: 'JU' },
  stick_down: { label: 'JD · Stick Down', badge: 'JD' },
  stick_left: { label: 'JL · Stick Left', badge: 'JL' },
  stick_right: { label: 'JR · Stick Right', badge: 'JR' },
  top_left: { label: 'Function Dot', badge: 'Dot' }
}

const LOGICAL_OPTIONS = [
  ...Object.entries(LOGICAL_META).map(([value, meta]) => ({ value, label: meta.label })),
  { value: 'mode_switch', label: 'Switch Mode (Fn+Num Lock)' },
  { value: 'none', label: 'Unmapped' }
]

const ACTION_SHORT: Record<string, string> = {
  focus_orca: 'Orca',
  switch_host: 'Switch IDE',
  focus_agy: 'AGY',
  focus_codex: 'Codex',
  new_conversation: 'New',
  toggle_panel: 'Panel',
  approve: 'Approve',
  reject_or_stop: 'Stop',
  dictation: 'Dictate',
  slash_plan: '/plan',
  slash_compact: '/cmp',
  slash_review: '/review',
  slash_clear: '/clear',
  slash_boost: '/boost',
  slash_grill_me: '/grill',
  slash_teamwork: '/team',
  slash_swarm: '/swarm',
  slash_goal: '/goal',
  slash_learn: '/learn',
  slash_browser: '/web',
  slash_schedule: '/cron',
  slot_prev: 'Prev',
  slot_next: 'Next',
  scroll_up: 'Up',
  scroll_down: 'Down'
}

const PHASE_SHORT: Record<string, string> = {
  thinking: 'Thinking',
  tool: 'Tool',
  awaiting: 'Waiting',
  done: 'Done',
  error: 'Error',
  idle: 'Idle',
  unassigned: 'Empty'
}

const MADE90_CAPS: Record<string, string> = {
  knob: 'D Dial',
  num_lock: 'Num',
  num_div: '÷',
  num_mul: '×',
  num_minus: '-',
  num_7: '7',
  num_8: '8',
  num_9: '9',
  num_plus: '+',
  num_4: '4',
  num_5: '5',
  num_6: '6',
  num_1: '1',
  num_2: '2',
  num_3: '3',
  num_enter: 'Enter',
  num_0: '0',
  num_dot: '.'
}

function badgeFor(logicalKey: string): string {
  if (!logicalKey || logicalKey === 'none') return 'None'
  if (logicalKey === 'mode_switch') return 'Mode'
  return LOGICAL_META[logicalKey]?.badge || logicalKey
}

function actionShortFor(state: MicroState, logicalKey: string): string {
  if (logicalKey === 'mode_switch') return 'Fn+Num'
  if (!logicalKey || logicalKey === 'none') return 'Unmapped'
  if (logicalKey.startsWith('agent_')) {
    const idx = Number(logicalKey.slice(6))
    const slot = Number.isInteger(idx) ? state.slots[idx] : undefined
    return slot?.agentId ? PHASE_SHORT[slot.phase] || slot.phaseLabel : 'Empty'
  }
  const binding: any = state.config.keyBindings[logicalKey]
  if (!binding || binding.action === 'none') return 'Unbound'
  if (binding.action === 'agent_slot') {
    const slot = state.slots[Number(binding.slot ?? logicalKey.slice(6) ?? 0)]
    return slot?.agentId ? PHASE_SHORT[slot.phase] || slot.phaseLabel : 'Empty'
  }
  if (binding.action === 'custom_text') return String(binding.text || '').trim() || 'Text'
  if (binding.action === 'custom_shortcut') return String(binding.shortcut || '').trim() || 'Hotkey'
  return ACTION_SHORT[binding.action] || binding.action
}

function KeycapTile(props: {
  cap: string
  badge?: string
  actionText: string
  selected?: boolean
  live?: boolean
  focused?: boolean
  phaseTone?: Tone
  tall?: boolean
  round?: boolean
  width?: number | `${number}%`
  disabled?: boolean
  onPress?: () => void
}) {
  const isAgentTone = props.phaseTone && props.phaseTone !== 'neutral'
  const border: boolean | Tone = props.disabled
    ? true
    : props.live
      ? 'danger'
      : props.selected
        ? 'accent'
        : isAgentTone
          ? props.phaseTone!
          : true
  const background: 'none' | 'card' | Tone = props.disabled
    ? 'none'
    : props.live
      ? 'danger'
      : props.selected
        ? 'accent'
        : props.focused && isAgentTone
          ? props.phaseTone!
          : 'card'

  const buttonTone: Tone = props.live
    ? 'danger'
    : props.selected
      ? 'accent'
      : isAgentTone
        ? props.phaseTone!
        : 'neutral'

  return (
    <Box
      border={border}
      radius={props.round ? 'lg' : 'md'}
      background={background}
      padding="xs"
      height={props.tall ? 118 : 56}
      width={props.width}
      justify="between"
      align="stretch"
    >
      <Row justify="between" align="center" gap="xs">
        <Text size="xs" weight="semibold" muted={props.disabled} truncate>
          {props.cap}
        </Text>
        {props.badge ? (
          <Text
            size="xs"
            muted={!props.live && !props.selected && !isAgentTone}
            tone={props.live ? 'danger' : props.selected ? 'accent' : isAgentTone ? props.phaseTone : 'neutral'}
          >
            {props.badge}
          </Text>
        ) : null}
      </Row>
      <Button
        size="xs"
        variant={props.selected || props.live ? 'solid' : 'ghost'}
        tone={buttonTone}
        disabled={props.disabled}
        onPress={props.onPress}
      >
        {props.actionText}
      </Button>
    </Box>
  )
}

function SlotRow({ slot }: { slot: MicroSlot }) {
  const suffix = slot.state === 'blocked' ? ' · Needs attention' : slot.state === 'waiting' ? ' · Waiting for input' : ''
  return (
    <Box border={slot.focused ? 'accent' : true} padding="sm" radius="md" background={slot.focused ? 'card' : 'none'}>
      <Stack gap="xs">
        <Row justify="between">
          <Text weight="semibold">
            {slot.label}
            {slot.focused ? ' · Focused' : ''}
          </Text>
          <Badge tone={phaseTone(slot.phase)}>
            {slot.phaseLabel}
            {suffix}
          </Badge>
        </Row>
        <Text size="sm">{slot.title}</Text>
        <Text muted size="xs">
          {slot.workspaceName || '—'}
          {slot.agentName ? ` · ${slot.agentName}` : ''}
          {slot.kind ? ` · ${slot.kind === 'chat' ? 'Chat' : 'Terminal'}` : ''}
        </Text>
        <Row gap="sm">
          <Button size="sm" variant="ghost" disabled={!slot.agentId} onPress={() => focusSlot(slot.slot)}>
            Focus {slot.label}
          </Button>
          <Button size="sm" variant="ghost" disabled={!slot.agentId} onPress={() => togglePin(slot.slot)}>
            {slot.pinned ? 'Unpin' : 'Pin to Slot'}
          </Button>
          {slot.unread ? <Badge tone="success">Unread</Badge> : null}
        </Row>
      </Stack>
    </Box>
  )
}

export default function Panel() {
  const state = read(serverState)
  const draftBright = read(brightnessDraft)
  const liveEv = read(liveKeyAtom)
  const selLogical = read(selectedLogicalAtom)
  const selPhys = read(selectedPhysAtom)

  if (!state) {
    return (
      <Stack gap="md">
        <Heading>Codex Micro</Heading>
        <Text muted>Loading…</Text>
      </Stack>
    )
  }

  const cfg = state.config
  const brightness = draftBright ?? cfg.brightness
  const isMade90View = state.effectiveLayoutView === 'made90'
  const physMap: Record<string, string> = cfg.made90PhysicalMap || {}
  const inspectorLogical = isMade90View && selPhys ? physMap[selPhys] || 'none' : selLogical
  const inspectorBinding: any = cfg.keyBindings[inspectorLogical] ?? { action: 'none' }

  const isLive = (logicalKey: string) => Boolean(liveEv && logicalKey && liveEv.logicalKey === logicalKey)
  const recentKey = state.lastKeyEvent && Date.now() - state.lastKeyEvent.at < 15000 ? state.lastKeyEvent : null
  const unmappedRecent = recentKey && !recentKey.logicalKey ? recentKey : null

  const selectLogical = (k: string) => set(selectedLogicalAtom, k)
  const selectPhysical = (phys: string, logical: string) => {
    set(selectedPhysAtom, phys)
    set(selectedLogicalAtom, logical)
  }

  const slotIndexFromLogical = inspectorLogical.startsWith('agent_') ? Number(inspectorLogical.slice(6)) : -1
  const selectedSlot = slotIndexFromLogical >= 0 ? state.slots[slotIndexFromLogical] : undefined

  const renderMade90Tile = (phys: string, opts: { tall?: boolean; round?: boolean; width?: number | `${number}%` } = {}) => {
    const cap = MADE90_CAPS[phys] || phys
    if (phys === 'num_lock') {
      return <KeycapTile key={phys} cap={cap} badge="Mode" actionText="Fn+Num" disabled width={opts.width} />
    }
    const logical = physMap[phys] || 'none'
    const sIdx = logical.startsWith('agent_') ? Number(logical.slice(6)) : -1
    const slot = sIdx >= 0 ? state.slots[sIdx] : undefined
    const pTone = slot ? phaseTone(slot.phase) : undefined
    const dialLive = phys === 'knob' && (isLive('dial_cw') || isLive('dial_cc'))
    return (
      <KeycapTile
        key={phys}
        cap={cap}
        badge={badgeFor(logical)}
        actionText={actionShortFor(state, logical)}
        selected={selPhys === phys}
        live={isLive(logical) || dialLive}
        focused={Boolean(slot?.focused)}
        phaseTone={pTone}
        tall={opts.tall}
        round={opts.round}
        width={opts.width}
        onPress={() => selectPhysical(phys, logical)}
      />
    )
  }

  const batteryText =
    state.batteryPct === null
      ? null
      : `${state.batteryPct}%${state.isCharging ? ' ⚡' : ''}`

  const modeText =
    state.codexModeActive === null
      ? 'Mode unknown'
      : state.codexModeActive
        ? 'Codex Mode'
        : 'Standard Mode (press Fn+Num to switch)'

  const deviceSummary = [
    state.deviceProduct || state.deviceKind || 'Codex Micro',
    state.firmwareVersion ? `v${state.firmwareVersion}` : null,
    modeText,
    state.hardwareLayer !== null && state.hardwareLayer !== undefined ? `Layer ${state.hardwareLayer}` : null
  ]
    .filter(Boolean)
    .join(' · ')

  const inspectorTitle =
    isMade90View && selPhys
      ? `MADE90 [${MADE90_CAPS[selPhys] || selPhys}] → ${LOGICAL_META[inspectorLogical]?.label || badgeFor(inspectorLogical)}`
      : LOGICAL_META[inspectorLogical]?.label || inspectorLogical

  return (
    <Stack gap="md">
      <Stack gap="xs">
        <Row justify="between" align="center">
          <Heading>Codex Micro</Heading>
          <Row gap="xs">
            {batteryText ? <Badge tone="neutral">Battery {batteryText}</Badge> : null}
            {state.isHardwareOwner === false ? (
              <Badge tone="warning">
                Standby · Owned by {state.hardwareOwner === 'codex' ? 'ChatGPT' : 'AGY'}
              </Badge>
            ) : state.peerOnline || state.codexOnline ? (
              <Badge tone="accent">Owner · Orca</Badge>
            ) : null}
            <Badge tone={state.connected ? 'success' : 'neutral'}>{state.connected ? 'Connected' : 'Disconnected'}</Badge>
          </Row>
        </Row>
        <Text muted size="xs">
          {deviceSummary}
        </Text>
        <Row justify="between" align="center" gap="xs">
          <Row gap="xs">
            <Button size="sm" variant={isMade90View ? 'solid' : 'outline'} tone={isMade90View ? 'accent' : undefined} onPress={() => savePatch({ layoutView: 'made90' })}>
              MADE90
            </Button>
            <Button size="sm" variant={!isMade90View ? 'solid' : 'outline'} tone={!isMade90View ? 'accent' : undefined} onPress={() => savePatch({ layoutView: 'codex_micro' })}>
              Codex 4×4
            </Button>
          </Row>
          <Row gap="xs">
            <Button size="sm" variant="ghost" onPress={refresh}>
              Refresh
            </Button>
            <Button size="sm" variant="ghost" onPress={testLed}>
              Test LEDs
            </Button>
          </Row>
        </Row>
      </Stack>

      <Tabs label="Codex Micro" defaultValue="keyboard">
        <Tab value="keyboard" label="Keyboard">
          <Stack gap="md">
            {liveEv ? (
              <Text size="xs" tone="accent">
                Live key: {liveEv.rawKey} → {liveEv.logicalKey ? badgeFor(liveEv.logicalKey) : 'Unmapped'}
              </Text>
            ) : null}

            {isMade90View ? (
              <Box border padding="sm" radius="lg" background="muted" gap="xs">
                <Box direction="row" gap="xs">
                  <KeycapTile cap="BTN A" badge="Driver" actionText="N/A" disabled width="25%" />
                  <KeycapTile cap="BTN B" badge="Driver" actionText="N/A" disabled width="25%" />
                  <KeycapTile cap="OPT I" badge="LED" actionText="Bright" round disabled width="25%" />
                  {renderMade90Tile('knob', { round: true, width: '25%' })}
                </Box>

                <Box columns={4} gap="xs">
                  {renderMade90Tile('num_lock')}
                  {renderMade90Tile('num_div')}
                  {renderMade90Tile('num_mul')}
                  {renderMade90Tile('num_minus')}
                </Box>

                <Box direction="row" gap="xs" align="stretch">
                  <Box width="75%" direction="column" gap="xs">
                    <Box columns={3} gap="xs">
                      {renderMade90Tile('num_7')}
                      {renderMade90Tile('num_8')}
                      {renderMade90Tile('num_9')}
                    </Box>
                    <Box columns={3} gap="xs">
                      {renderMade90Tile('num_4')}
                      {renderMade90Tile('num_5')}
                      {renderMade90Tile('num_6')}
                    </Box>
                  </Box>
                  <Box width="25%" direction="column" align="stretch">
                    {renderMade90Tile('num_plus', { tall: true })}
                  </Box>
                </Box>

                <Box direction="row" gap="xs" align="stretch">
                  <Box width="75%" direction="column" gap="xs">
                    <Box columns={3} gap="xs">
                      {renderMade90Tile('num_1')}
                      {renderMade90Tile('num_2')}
                      {renderMade90Tile('num_3')}
                    </Box>
                    <Box direction="row" gap="xs">
                      {renderMade90Tile('num_0', { width: '67%' })}
                      {renderMade90Tile('num_dot', { width: '33%' })}
                    </Box>
                  </Box>
                  <Box width="25%" direction="column" align="stretch">
                    {renderMade90Tile('num_enter', { tall: true })}
                  </Box>
                </Box>
              </Box>
            ) : (
              <Stack gap="xs">
                <Box border padding="sm" radius="lg" background="muted" gap="xs">
                  <Box columns={4} gap="xs">
                    <KeycapTile
                      cap="D Dial"
                      badge="D"
                      actionText={actionShortFor(state, 'dial_press')}
                      selected={inspectorLogical === 'dial_press'}
                      live={isLive('dial_press') || isLive('dial_cw') || isLive('dial_cc')}
                      round
                      onPress={() => selectLogical('dial_press')}
                    />
                    {[0, 1].map((i) => {
                      const k = `agent_${i}`
                      const slot = state.slots[i]
                      return (
                        <KeycapTile
                          key={k}
                          cap={`A${i + 1}`}
                          badge={slot?.agentId ? slot.phaseLabel : 'Empty'}
                          actionText={actionShortFor(state, k)}
                          selected={inspectorLogical === k}
                          live={isLive(k)}
                          focused={Boolean(slot?.focused)}
                          phaseTone={slot ? phaseTone(slot.phase) : 'neutral'}
                          onPress={() => selectLogical(k)}
                        />
                      )
                    })}
                    <KeycapTile
                      cap="Stick J"
                      badge="JU"
                      actionText={actionShortFor(state, 'stick_up')}
                      selected={inspectorLogical === 'stick_up'}
                      live={isLive('stick_up') || isLive('stick_down') || isLive('stick_left') || isLive('stick_right')}
                      round
                      onPress={() => selectLogical('stick_up')}
                    />
                  </Box>

                  <Box columns={4} gap="xs">
                    {[2, 3, 4, 5].map((i) => {
                      const k = `agent_${i}`
                      const slot = state.slots[i]
                      return (
                        <KeycapTile
                          key={k}
                          cap={`A${i + 1}`}
                          badge={slot?.agentId ? slot.phaseLabel : 'Empty'}
                          actionText={actionShortFor(state, k)}
                          selected={inspectorLogical === k}
                          live={isLive(k)}
                          focused={Boolean(slot?.focused)}
                          phaseTone={slot ? phaseTone(slot.phase) : 'neutral'}
                          onPress={() => selectLogical(k)}
                        />
                      )
                    })}
                  </Box>

                  <Box columns={4} gap="xs">
                    <KeycapTile cap="C1 ⚡" actionText={actionShortFor(state, 'cmd_1')} selected={inspectorLogical === 'cmd_1'} live={isLive('cmd_1')} onPress={() => selectLogical('cmd_1')} />
                    <KeycapTile cap="C2 ✓" actionText={actionShortFor(state, 'cmd_2')} selected={inspectorLogical === 'cmd_2'} live={isLive('cmd_2')} onPress={() => selectLogical('cmd_2')} />
                    <KeycapTile cap="C3 ✕" actionText={actionShortFor(state, 'cmd_3')} selected={inspectorLogical === 'cmd_3'} live={isLive('cmd_3')} onPress={() => selectLogical('cmd_3')} />
                    <KeycapTile cap="C4 ⇄" actionText={actionShortFor(state, 'cmd_4')} selected={inspectorLogical === 'cmd_4'} live={isLive('cmd_4')} onPress={() => selectLogical('cmd_4')} />
                  </Box>

                  <Box direction="row" gap="xs">
                    <KeycapTile cap="Dot" actionText={actionShortFor(state, 'top_left')} selected={inspectorLogical === 'top_left'} live={isLive('top_left')} round width="25%" onPress={() => selectLogical('top_left')} />
                    {cfg.splitMicKey ? (
                      <>
                        <KeycapTile cap="C5 🎤" actionText={actionShortFor(state, 'mic_left')} selected={inspectorLogical === 'mic_left'} live={isLive('mic_left')} width="25%" onPress={() => selectLogical('mic_left')} />
                        <KeycapTile cap="C6 ✦" actionText={actionShortFor(state, 'mic_right')} selected={inspectorLogical === 'mic_right'} live={isLive('mic_right')} width="25%" onPress={() => selectLogical('mic_right')} />
                      </>
                    ) : (
                      <KeycapTile cap="C5 🎤" actionText={actionShortFor(state, 'mic_wide')} selected={inspectorLogical === 'mic_wide'} live={isLive('mic_wide')} width="50%" onPress={() => selectLogical('mic_wide')} />
                    )}
                    <KeycapTile cap="C7 ❖" actionText={actionShortFor(state, 'cmd_agy')} selected={inspectorLogical === 'cmd_agy'} live={isLive('cmd_agy')} width="25%" onPress={() => selectLogical('cmd_agy')} />
                  </Box>
                </Box>

                <Grid columns={4} gap="xs">
                  <KeycapTile cap="JL ←" actionText={actionShortFor(state, 'stick_left')} selected={inspectorLogical === 'stick_left'} live={isLive('stick_left')} onPress={() => selectLogical('stick_left')} />
                  <KeycapTile cap="JD ↓" actionText={actionShortFor(state, 'stick_down')} selected={inspectorLogical === 'stick_down'} live={isLive('stick_down')} onPress={() => selectLogical('stick_down')} />
                  <KeycapTile cap="JU ↑" actionText={actionShortFor(state, 'stick_up')} selected={inspectorLogical === 'stick_up'} live={isLive('stick_up')} onPress={() => selectLogical('stick_up')} />
                  <KeycapTile cap="JR →" actionText={actionShortFor(state, 'stick_right')} selected={inspectorLogical === 'stick_right'} live={isLive('stick_right')} onPress={() => selectLogical('stick_right')} />
                </Grid>
              </Stack>
            )}

            {unmappedRecent ? (
              <Callout tone="warning" title={`Detected unmapped hardware key "${unmappedRecent.rawKey}"`}>
                <Button size="sm" onPress={() => learnRaw(inspectorLogical)}>
                  Bind to selected key ({badgeFor(inspectorLogical)})
                </Button>
              </Callout>
            ) : null}

            <Box border padding="sm" radius="md">
              <Stack gap="sm">
                <Text weight="semibold">{inspectorTitle}</Text>
                {isMade90View && selPhys ? (
                  <Select
                    label="Logical Key Target (Codex key mapped to this physical key)"
                    value={physMap[selPhys] || 'none'}
                    options={LOGICAL_OPTIONS}
                    onChange={(v) => {
                      const target = String(v)
                      set(selectedLogicalAtom, target)
                      savePatch({ made90PhysicalMap: { ...physMap, [selPhys]: target } })
                    }}
                  />
                ) : null}

                {selectedSlot ? (
                  <Stack gap="xs">
                    <Row justify="between" align="center">
                      <Text size="sm" weight="medium">
                        {selectedSlot.title}
                      </Text>
                      <Badge tone={phaseTone(selectedSlot.phase)}>{selectedSlot.phaseLabel}</Badge>
                    </Row>
                    <Text muted size="xs">
                      {selectedSlot.workspaceName || 'Unassigned workspace'}
                      {selectedSlot.agentName ? ` · ${selectedSlot.agentName}` : ''}
                    </Text>
                    <Row gap="xs">
                      <Button size="sm" disabled={!selectedSlot.agentId} onPress={() => focusSlot(selectedSlot.slot)}>
                        Focus {selectedSlot.label}
                      </Button>
                      <Button size="sm" variant="outline" disabled={!selectedSlot.agentId} onPress={() => togglePin(selectedSlot.slot)}>
                        {selectedSlot.pinned ? 'Unpin' : 'Pin to Slot'}
                      </Button>
                    </Row>
                  </Stack>
                ) : inspectorLogical !== 'none' && inspectorLogical !== 'mode_switch' ? (
                  <Select
                    label="Bound Action"
                    value={inspectorBinding.action || 'none'}
                    options={ACTION_OPTIONS}
                    onChange={(v) => savePatch({ keyBindings: { [inspectorLogical]: { action: String(v) } } })}
                  />
                ) : null}

                {!selectedSlot && inspectorBinding.action === 'custom_text' ? (
                  <>
                    <Input
                      label="Custom Text (press Enter to save)"
                      defaultValue={inspectorBinding.text ?? ''}
                      onSubmit={(v) =>
                        savePatch({
                          keyBindings: { [inspectorLogical]: { action: 'custom_text', text: v, submit: Boolean(inspectorBinding.submit) } }
                        })
                      }
                    />
                    <Switch
                      label="Press Enter after sending"
                      checked={Boolean(inspectorBinding.submit)}
                      onChange={(v) =>
                        savePatch({
                          keyBindings: {
                            [inspectorLogical]: { action: 'custom_text', text: inspectorBinding.text ?? '', submit: Boolean(v) }
                          }
                        })
                      }
                    />
                  </>
                ) : null}

                {!selectedSlot && inspectorBinding.action === 'custom_shortcut' ? (
                  <Input
                    label="Shortcut, e.g. cmd+shift+p (press Enter to save)"
                    defaultValue={inspectorBinding.shortcut ?? ''}
                    onSubmit={(v) => savePatch({ keyBindings: { [inspectorLogical]: { action: 'custom_shortcut', shortcut: v } } })}
                  />
                ) : null}

                <Row justify="between" gap="xs">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={inspectorLogical === 'none' || inspectorLogical === 'mode_switch'}
                    onPress={() => simulate(inspectorLogical)}
                  >
                    Simulate Press
                  </Button>
                  <Button size="sm" variant="ghost" onPress={resetLayout}>
                    Reset Layout
                  </Button>
                </Row>
              </Stack>
            </Box>
          </Stack>
        </Tab>

        <Tab value="slots" label="Slots">
          <Stack gap="sm">
            <Select
              label="Agent Sort Order"
              value={cfg.agentKeyMode || 'recent'}
              options={[
                { value: 'recent', label: 'Most Recently Active' },
                { value: 'active_first', label: 'Awaiting / Running First' }
              ]}
              onChange={(v) => savePatch({ agentKeyMode: String(v) })}
            />
            {state.slots.map((slot) => (
              <SlotRow key={slot.slot} slot={slot} />
            ))}
            <Text muted size="xs">
              Click "Pin to Slot" to lock an agent to a specific A1–A6 key so it stays put regardless of activity; unpinned slots fill automatically using the sort order above.
            </Text>
          </Stack>
        </Tab>

        <Tab value="settings" label="Lighting & Settings">
          <Stack gap="sm">
            <Slider
              label={`Status LED Brightness (${brightness}%)`}
              value={brightness}
              min={0}
              max={100}
              step={1}
              showValue
              onChange={(v) => scheduleBrightnessSave(Number(v), cfg.brightness)}
            />
            <Row gap="xs">
              {[25, 50, 100].map((pct) => (
                <Button
                  key={pct}
                  size="xs"
                  variant={cfg.brightness === pct ? 'solid' : 'outline'}
                  onPress={() => savePatch({ brightness: pct })}
                >
                  {pct}%
                </Button>
              ))}
            </Row>

            <Select
              label="LED Saturation"
              value={cfg.ledSaturation}
              options={[
                { value: 'high', label: 'High Saturation (Recommended for White Keycaps)' },
                { value: 'soft', label: 'Soft / Low Saturation' }
              ]}
              onChange={(v) => savePatch({ ledSaturation: String(v) })}
            />

            <Select
              label="Auto-Dim"
              value={String(cfg.autoDimMinutes)}
              options={[
                { value: '0', label: 'Off' },
                { value: '1', label: '1 minute' },
                { value: '3', label: '3 minutes' },
                { value: '5', label: '5 minutes' },
                { value: '10', label: '10 minutes' }
              ]}
              onChange={(v) => savePatch({ autoDimMinutes: Number(v) })}
            />

            <Switch
              label="Turn off LEDs when Mac is locked"
              checked={cfg.dimOnScreenLock}
              onChange={(v) => savePatch({ dimOnScreenLock: Boolean(v) })}
            />

            <Separator />

            <Switch
              label="Sync Lightbox / Ambient LED with Agent Status"
              checked={cfg.ambientSync}
              onChange={(v) => savePatch({ ambientSync: Boolean(v) })}
            />
            <Select
              label={isMade90View ? 'Lightbox Sync Mode (MADE90)' : 'Ambient LED Sync Mode (Codex Micro)'}
              value={cfg.ambientSyncMode}
              disabled={!cfg.ambientSync}
              options={[
                { value: 'smart_all', label: 'Smart Sync Slots 1–6 (Error / Waiting / Running first)' },
                { value: 'focused', label: 'Follow Focused Slot (tracks A1–A6 selection)' },
                ...[0, 1, 2, 3, 4, 5].map((i) => ({ value: `slot_${i}`, label: `Follow A${i + 1} Only` }))
              ]}
              onChange={(v) => savePatch({ ambientSyncMode: String(v) })}
            />
            {isMade90View ? (
              <>
                <Select
                  label="MADE90 Only · HIVE Lightbox Mirror Channel"
                  value={String(Number.isInteger(cfg.hiveMirrorSlot) ? cfg.hiveMirrorSlot : (cfg.mirrorAmbientToA1 === false ? -1 : 0))}
                  disabled={!cfg.ambientSync}
                  options={[
                    { value: '-1', label: 'Off (1:1 per-key LEDs only)' },
                    { value: '0', label: 'Mirror to A1 (HIVE bound to Slot 1)' },
                    { value: '1', label: 'Mirror to A2 (HIVE bound to Slot 2)' },
                    { value: '2', label: 'Mirror to A3 (HIVE bound to Slot 3)' },
                    { value: '3', label: 'Mirror to A4 (HIVE bound to Slot 4)' },
                    { value: '4', label: 'Mirror to A5 (HIVE bound to Slot 5)' },
                    { value: '5', label: 'Mirror to A6 (Recommended: keeps A1–A5 free)' }
                  ]}
                  onChange={(v) => {
                    const slot = Number(v)
                    savePatch({ hiveMirrorSlot: slot, mirrorAmbientToA1: slot >= 0 })
                  }}
                />
                <Text muted size="xs">
                  {!cfg.ambientSync
                    ? 'Enable ambient status sync above first'
                    : (Number.isInteger(cfg.hiveMirrorSlot) ? cfg.hiveMirrorSlot : (cfg.mirrorAmbientToA1 === false ? -1 : 0)) < 0
                      ? 'Mirroring is off; keys A1–A6 map strictly 1:1 to their slots'
                      : 'Must match the slot bound in HIVE; A6 is recommended to keep A1–A5 LEDs independent'}
                </Text>
              </>
            ) : null}
            {!cfg.ambientSync ? (
              <Text muted size="xs">
                Lightbox / ambient LED sync is off
              </Text>
            ) : state.ambientTarget ? (
              <Text size="xs" tone="accent">
                Active lightbox target: {state.ambientTarget.label} ({state.ambientTarget.phaseLabel}) · {state.ambientTarget.title}
                {Number.isInteger(state.ambientTarget.mirroredToSlot)
                  ? ` · Mirrored to A${Number(state.ambientTarget.mirroredToSlot) + 1}`
                  : state.ambientTarget.mirroredToA1
                    ? ' · Mirrored to A1'
                    : ''}
              </Text>
            ) : null}

            <Separator />

            <Select
              label="Dial Mode"
              value={cfg.dialMode}
              options={[
                { value: 'input_nav', label: 'Input Navigation (Up / Down arrows)' },
                { value: 'scroll', label: 'Scroll' },
                { value: 'slot_switch', label: 'Switch Agent Slots' }
              ]}
              onChange={(v) => savePatch({ dialMode: String(v) })}
            />
            <Select
              label="Slash Command Submit Mode"
              value={cfg.slashSubmitMode}
              options={[
                { value: 'enter', label: 'Send with Enter (/cmd + Enter)' },
                { value: 'space', label: 'Append Space (/cmd + Space)' }
              ]}
              onChange={(v) => savePatch({ slashSubmitMode: String(v) })}
            />
            <Switch
              label="Single-press A1–A6 to switch back to Orca"
              checked={cfg.singlePressFocus}
              onChange={(v) => savePatch({ singlePressFocus: Boolean(v) })}
            />
            <Switch
              label="Split bottom mic key (C5 + C6)"
              checked={Boolean(cfg.splitMicKey)}
              onChange={(v) => savePatch({ splitMicKey: Boolean(v) })}
            />

            <Separator />

            <Row justify="between" align="center">
              <Text size="sm">
                Input Monitoring Permission: {state.inputMonitoring === 'granted' ? 'Granted' : 'Not Granted / Unknown'}
              </Text>
              <Button size="sm" variant="outline" onPress={openPrivacySettings}>
                Open Settings
              </Button>
            </Row>

            <Separator />

            {(() => {
              const upd = read(updateCheckAtom)
              return (
                <Stack gap="xs">
                  <Row justify="between" align="center">
                    <Text size="sm">Plugin Version: v{state.pluginVersion || '0.2.1'}</Text>
                    <Button size="sm" variant="outline" disabled={upd.checking} onPress={checkForUpdate}>
                      {upd.checking ? 'Checking…' : 'Check for Updates'}
                    </Button>
                  </Row>
                  {upd.text ? (
                    <Text muted size="xs">
                      {upd.text}
                      {upd.releaseUrl ? ` · ${upd.releaseUrl}` : ''}
                    </Text>
                  ) : null}
                </Stack>
              )
            })()}
          </Stack>
        </Tab>
      </Tabs>
    </Stack>
  )
}
