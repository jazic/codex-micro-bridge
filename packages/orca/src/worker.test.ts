// Runs src/worker.ts's activate(orca) with the orca object Orca passes, over a mock host.
// @author zhongzhaorui
process.env.MICRO_ORCA_NO_HARDWARE = '1'

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { DEFAULT_MADE90_MAP, loadConfig, patchConfig, saveConfig } from './config.mjs'
import { parseShortcutString } from './actions.mjs'
import {
  cli,
  describeBotWork,
  isSafeAgentId,
  isSafeBotId,
  isSafeChatId,
  isSafeServerName,
  loadBotWork,
  openBotTarget,
  parseBotTarget
} from './bots'
import { createMicKey, MAX_HOLD_MS } from './mic-key'
import { createOwnerCoordinator } from './owner.mjs'
import { openSettingsTab } from './settings-tab'
import * as main from './worker'

const RESULTS = {
  'workspace.list': {
    workspaces: [
      {
        id: 'ws1',
        kind: 'worktree',
        name: 'demo',
        project: 'demo',
        projectId: 'proj1',
        path: '/tmp/demo',
        branch: 'main',
        hostId: 'local'
      }
    ],
    truncated: false
  },
  'agents.list': {
    agents: [
      {
        terminalId: 'term-1',
        title: 'Claude fix bug',
        agent: 'claude',
        state: 'blocked',
        stateStartedAt: 1000,
        sessionId: 'sess-1'
      },
      {
        terminalId: null,
        title: 'OpenCode chat',
        agent: 'opencode',
        state: 'working',
        stateStartedAt: 2000,
        sessionId: 'sess-2'
      }
    ]
  }
}

test('maps Orca agent states to slots and manages config in memory', async () => {
  const host = mockHost({ results: RESULTS })
  const worker = await mountWorker(main, { host })

  const state: any = await worker.request('micro.getState')
  // Most recently active first: the working chat (2000) ahead of the blocked terminal (1000).
  assert.equal(state.slots[0].agentId, 'sess-2')
  assert.equal(state.slots[0].phase, 'thinking')
  assert.equal(state.slots[0].kind, 'chat')
  assert.equal(state.slots[1].agentId, 'sess-1')
  assert.equal(state.slots[1].phase, 'awaiting')

  const saved: any = await worker.request('micro.saveConfig', {
    patch: { dialMode: 'scroll', made90PhysicalMap: { num_1: 'agent_2' } }
  })
  assert.equal(saved.config.dialMode, 'scroll')
  assert.equal(saved.config.made90PhysicalMap.num_1, 'agent_2')

  const reset: any = await worker.request('micro.resetLayout')
  assert.equal(reset.config.made90PhysicalMap.num_1, DEFAULT_MADE90_MAP.num_1)

  const focused: any = await worker.request('micro.focusSlot', { index: 1 })
  assert.equal(focused.focusedSlotIndex, 1)

  const pinned: any = await worker.request('micro.setSlotPin', { index: 0, agentId: 'sess-1' })
  assert.equal(pinned.slots[0].agentId, 'sess-1')
  assert.equal(pinned.slots[0].pinned, true)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('bot keys open the current Home chat or one exact chat, and say why when they cannot', async () => {
  const realRun = cli.run
  const opened: string[] = []
  let home = 'home-1'
  let deleted = false
  cli.run = async (args: string[]) => {
    const cmd = args.join(' ')
    if (cmd === 'bot list') {
      return { bots: [{ id: 'b1', name: 'Bot A' }, { id: 'b2', name: 'Remote Bot', server: { name: 'example-server' } }] }
    }
    if (args[1] === 'item') return { counts: { done: 4, needs_you: 2, in_progress: 1 } }
    if (cmd === 'agent list') return { agents: [{ orcaSessionId: home, state: 'working', updatedAt: 5 }] }
    if (deleted) throw new Error('No bot named b1')
    if (cmd === 'bot chats --bot b1') {
      return { chats: [{ id: home, title: 'Home', home: true }, { id: 'c1', title: 'General', home: false }] }
    }
    if (args[2] === 'open') {
      if (args[3] === 'gone') throw new Error('Bot A has no chat gone. `orca bot chats --bot b1 --all` lists them.')
      assert.deepEqual(args.slice(4), ['--bot', 'b1', '--focus'])
      opened.push(args[3])
      return { focused: true }
    }
    throw new Error(`unexpected: ${cmd}`)
  }
  const host = mockHost({ results: { ...RESULTS, 'notifications.show': { delivered: true } } })
  const worker = await mountWorker(main, { host })
  const settle = () => new Promise((r) => setTimeout(r, 20))
  const pin = (index: number, agentId: string) => worker.request('micro.setSlotPin', { index, agentId })
  try {
    await worker.request('micro.getState')
    await settle()
    await pin(0, 'bot:b1')
    await pin(1, 'botchat:b1:c1')
    await settle()
    let state: any = await worker.request('micro.getState')
    assert.deepEqual(state.bots.map((b: any) => [b.name, b.server, b.chats.length]), [['Bot A', null, 1], ['Remote Bot', 'example-server', 0]])
    assert.deepEqual([state.slots[0].workspaceName, state.slots[0].phase, state.slots[0].working], ['Bot A', 'bot_needs_you', true])
    assert.equal(state.slots[0].tasks, '2 need you, 1 in progress · chat is working')
    assert.equal(state.slots[1].title, 'General')
    // Unpinned keys still fill with project agents.
    assert.equal(state.slots[2].agentId, 'sess-2')

    // One press opens; a Home chat replaced since the last refresh is still found.
    home = 'home-2'
    await worker.request('micro.simulateKey', { logicalKey: 'agent_0' })
    await settle()
    await worker.request('micro.simulateKey', { logicalKey: 'agent_1' })
    await settle()
    assert.deepEqual(opened, ['home-2', 'c1'])

    // The joystick steps through bot keys too; it only moves the selection, it opens nothing.
    await worker.request('micro.saveConfig', { patch: { keyBindings: { stick_up: { action: 'slot_prev' }, stick_down: { action: 'slot_next' } } } })
    await pin(2, 'bot:b2')
    const step = async (logicalKey: string) => ((await worker.request('micro.simulateKey', { logicalKey })) as any).focusedSlotIndex
    assert.deepEqual([await step('stick_up'), await step('stick_down'), await step('stick_down')], [0, 1, 2])
    assert.equal(opened.length, 2)

    await pin(1, 'botchat:b1:gone')
    state = await worker.request('micro.focusSlot', { index: 1 })
    assert.equal(state.botError.slot, 1)
    assert.match(state.botError.message, /chat no longer exists/)

    deleted = true
    state = await worker.request('micro.focusSlot', { index: 0 })
    assert.equal(state.botError.slot, 0)
    assert.match(state.botError.message, /bot no longer exists/)
    assert.equal(opened.length, 2)
    assert.deepEqual(worker.refusals, [])
  } finally {
    cli.run = realRun
    await worker.deactivate()
  }
})

test('a bot on a paired server opens by link, shows its tasks, and turns unknown when the server is down', async () => {
  const real = { ...cli }
  const links: string[] = []
  let down = false
  let listed = true
  cli.openLink = async (url: string) => void links.push(url)
  cli.run = async (args: string[]) => {
    const cmd = args.join(' ')
    if (cmd === 'bot list') {
      return { bots: listed ? [{ id: 'r1', name: 'Bot B', server: { name: 'remote-host' } }] : [], unreachable: down ? [{ name: 'remote-host' }] : [] }
    }
    if (cmd === 'agent list') return { agents: [] }
    if (!cmd.endsWith('--environment remote-host')) throw new Error('No bot named r1')
    if (down) throw new Error('unreachable')
    if (args[1] === 'item') return { counts: { waiting: 1, done: 3 } }
    if (args[0] === 'agent') return { agents: [{ orcaSessionId: 'h1', state: 'working' }] }
    return { chats: [{ id: 'h1', home: true }] }
  }
  const host = mockHost({ results: { ...RESULTS, 'notifications.show': { delivered: true } } })
  const worker = await mountWorker(main, { host })
  const settle = () => new Promise((r) => setTimeout(r, 20))
  try {
    await worker.request('micro.setSlotPin', { index: 0, agentId: 'bot:r1' })
    await settle()
    let state: any = await worker.request('micro.getState')
    assert.deepEqual([state.slots[0].phase, state.slots[0].tasks], ['bot_waiting', '1 waiting · chat is working'])

    await worker.request('micro.simulateKey', { logicalKey: 'agent_0' })
    await settle()
    assert.deepEqual(links, ['orca://bot/r1'])

    down = true
    listed = false
    await worker.request('micro.refresh')
    await settle()
    state = await worker.request('micro.focusSlot', { index: 0 })
    assert.deepEqual([state.slots[0].workspaceName, state.slots[0].phase], ['Bot B', 'bot_unknown'])
    assert.match(state.botError.message, /cannot reach remote-host/)
    assert.equal(links.length, 1)
  } finally {
    Object.assign(cli, real)
    await worker.deactivate()
  }
})

test('bot tasks pick one color and spell out the counts', () => {
  const phase = (counts: any, state = '') => describeBotWork(counts, state).phase
  assert.equal(phase({ needs_you: 1, in_progress: 2 }), 'bot_needs_you')
  assert.equal(phase({ in_progress: 1, planned: 2 }), 'bot_in_progress')
  assert.equal(phase({ planned: 2 }), 'bot_waiting')
  assert.equal(phase({ done: 9, canceled: 1 }), 'bot_none')
  assert.equal(phase(null), 'bot_unknown')
  assert.equal(phase({}, 'blocked'), 'bot_needs_you')
  assert.equal(describeBotWork({ needs_you: 1, planned: 2 }, '').tasks, '1 needs you, 2 planned')
})

test('the settings command opens one placeholder file in the tab, and says why when it cannot', async () => {
  const realRun = cli.run
  const tmp = mkdtempSync('/tmp/micro-orca-tab-')
  const file = join(tmp, 'Codex Micro', 'Codex Micro Settings')
  const calls: string[][] = []
  try {
    writeFileSync(join(tmp, 'config.json'), '{"brightness":45}')
    cli.run = async (args: string[]) => void calls.push(args)
    assert.equal(await openSettingsTab(tmp), 'Opened Codex Micro settings')
    writeFileSync(file, 'kept')
    await openSettingsTab(tmp)
    const open = ['plugin', 'open', 'local.codex-micro-orca', '--editor', file]
    assert.deepEqual(calls, [open, open])
    assert.equal(readFileSync(file, 'utf8'), 'kept')
    assert.equal(readFileSync(join(tmp, 'config.json'), 'utf8'), '{"brightness":45}')

    // A GitHub install has another key.
    cli.run = async (args: string[]) => {
      if (args[2].startsWith('local.')) throw new Error('not installed')
    }
    assert.equal(await openSettingsTab(tmp), 'Opened Codex Micro settings')

    cli.run = async () => {
      throw new Error('Orca has no window')
    }
    assert.match(await openSettingsTab(tmp), /Could not open.*no window/)

    // The manifests must claim the exact file name the worker opens.
    for (const path of ['../orca-plugin.json', '../../../orca-plugin.json']) {
      const { contributes } = JSON.parse(readFileSync(new URL(path, import.meta.url) as any, 'utf8'))
      assert.deepEqual(contributes.customEditors[0].filenames, ['Codex Micro Settings'])
      assert.equal(contributes.panels, undefined)
    }
  } finally {
    cli.run = realRun
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('patchConfig preserves concurrent disk writes and loadConfig defaults without AGY', () => {
  const tmp = mkdtempSync('/tmp/micro-orca-cfg-')
  try {
    const cfgPath = join(tmp, 'config.json')
    const initial = loadConfig(cfgPath)
    assert.equal(initial.keyBindings.cmd_agy.action, 'focus_orca')
    saveConfig({ brightness: 80, dialMode: 'input_nav' }, cfgPath)

    const external = loadConfig(cfgPath)
    external.brightness = 45
    saveConfig(external, cfgPath)

    const patched = patchConfig({ dialMode: 'slot_switch' }, { configPath: cfgPath })
    assert.equal(patched.brightness, 45)
    assert.equal(patched.dialMode, 'slot_switch')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('owner coordinator preserves sticky ownership and recovers on dead peer', async () => {
  const tmp = mkdtempSync('/tmp/micro-orca-owner-')
  const peer = spawn('node', ['-e', 'setTimeout(() => {}, 10000)'])
  try {
    await new Promise((r) => setTimeout(r, 50))
    const ownerPath = join(tmp, 'owner.json')
    const coord = createOwnerCoordinator({ selfId: 'orca', enabled: true, ownerPath })
    coord.register()
    assert.equal(coord.isOwner(), true)

    const state = JSON.parse(readFileSync(ownerPath, 'utf8'))
    state.peers.agy = { pid: peer.pid, startedAt: Date.now() }
    writeFileSync(ownerPath, JSON.stringify(state, null, 2))

    // Sticky across third-party apps
    assert.equal(coord.handleFrontmostHost(''), true)
    assert.equal(coord.handleFrontmostHost('agy'), false)
    assert.equal(coord.handleFrontmostHost(''), false)
    assert.equal(coord.handoverTo('orca', 'switch_host'), true)

    assert.equal(coord.handoverTo('agy', 'switch_host'), false)
    peer.kill('SIGKILL')
    await new Promise((r) => peer.once('exit', r))
    assert.equal(coord.isOwner(), true)
    coord.unregister()
  } finally {
    try {
      peer.kill('SIGKILL')
    } catch {}
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('yields cleanly to ChatGPT/Codex and auto-reclaims on exit', async () => {
  const tmp = mkdtempSync('/tmp/micro-orca-codex-')
  const codexProc = spawn('node', ['-e', 'setTimeout(() => {}, 10000)'])
  try {
    await new Promise((r) => setTimeout(r, 50))
    const ownerPath = join(tmp, 'owner.json')
    const coord = createOwnerCoordinator({ selfId: 'orca', enabled: true, ownerPath })
    coord.register()
    assert.equal(coord.isOwner(), true)

    assert.equal(coord.handleFrontmostHost('codex', { codexPid: codexProc.pid }), false)
    assert.equal(coord.getStatus().hardwareOwner, 'codex')
    assert.equal(coord.getStatus().codexOnline, true)

    // Third-party window keeps sticky ownership on codex
    assert.equal(coord.handleFrontmostHost(''), false)
    assert.equal(coord.getStatus().hardwareOwner, 'codex')

    // Terminating Codex reclaims cleanly
    codexProc.kill('SIGKILL')
    await new Promise((r) => codexProc.once('exit', r))
    assert.equal(coord.handleExternalTerminated('codex'), true)
    assert.equal(coord.getStatus().hardwareOwner, 'orca')
    assert.equal(coord.getStatus().codexOnline, false)
    coord.unregister()
  } finally {
    try {
      codexProc.kill('SIGKILL')
    } catch {}
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('parses shortcuts for darwin and win32 platforms', () => {
  assert.deepEqual(parseShortcutString('cmd+n', 'darwin'), { keyCode: 45, flags: ['cmd'] })
  assert.deepEqual(parseShortcutString('cmd+n', 'win32'), { keyCode: 0x4E, flags: ['ctrl'] })
  assert.deepEqual(parseShortcutString('enter', 'win32'), { keyCode: 0x0D, flags: [] })
  assert.deepEqual(parseShortcutString('escape', 'win32'), { keyCode: 0x1B, flags: [] })
  assert.deepEqual(parseShortcutString('win+h', 'win32'), { keyCode: 0x48, flags: ['win'] })
})

test('tells the panel which custom shortcuts it cannot read', async () => {
  const worker = await mountWorker(main, { host: mockHost({ results: RESULTS }) })
  const save = (shortcut: string) =>
    worker.request('micro.saveConfig', { patch: { keyBindings: { mic_wide: { action: 'custom_shortcut', shortcut } } } }) as Promise<any>
  assert.deepEqual((await save('f99')).unreadableShortcuts, ['mic_wide'])
  assert.deepEqual((await save('F 18')).unreadableShortcuts, [])
  assert.deepEqual((await save('')).unreadableShortcuts, [])
  await worker.deactivate()
})

test('the wide microphone key holds its shortcut from press to release and never leaves it down', async () => {
  const worker = await mountWorker(main, { host: mockHost({ results: RESULTS }) })
  const { bridge } = main
  let sent: any[] = []
  bridge.attach({ write: (line) => void sent.push(JSON.parse(line)) })
  const rx = (json: any) => bridge.receive({ type: 'rpc_rx', json })
  const key = (k: string, act: number) => rx({ method: 'v.oai.hid', params: { k, act } })
  const keys = () => {
    const out = sent.filter((c) => c.cmd === 'keystroke' || c.cmd === 'release_key').map((c) => (c.cmd === 'release_key' ? 'up' : c.hold ? 'down' : 'tap'))
    sent = []
    return out
  }
  const save = (patch: any) => worker.request('micro.saveConfig', { patch })
  const f18 = { action: 'custom_shortcut', shortcut: 'F18' }
  await save({ keyBindings: { mic_wide: f18, mic_left: f18, stick_left: { action: 'custom_shortcut', shortcut: 'cmd+b' } } })
  keys()

  // Both switches report: one down on the first, one up on the last, and down goes out before Orca is raised.
  key('ACT10', 1)
  assert.deepEqual(sent, [
    { cmd: 'keystroke', ...parseShortcutString('f18'), hold: true },
    { cmd: 'activate_app', name: 'Orca' }
  ])
  key('ACT11', 1)
  assert.deepEqual(keys(), ['down'])
  key('ACT10', 0)
  assert.deepEqual(keys(), [])
  key('ACT11', 0)
  assert.deepEqual(sent, [{ cmd: 'release_key', ...parseShortcutString('f18') }])
  keys()

  // Two clicks are two full presses, whichever switch reports first.
  for (const [a, b] of [['ACT10', 'ACT11'], ['ACT11', 'ACT10']]) {
    key(a, 1), key(b, 1), key(a, 0), key(b, 0)
    assert.deepEqual(keys(), ['down', 'up'])
  }

  // A lost key-up does not leave the key dead.
  key('ACT10', 1), key('ACT11', 1), key('ACT10', 1), key('ACT11', 1)
  assert.deepEqual(keys(), ['down', 'up', 'down'])
  key('ACT10', 0), key('ACT11', 0)
  assert.deepEqual(keys(), ['up'])

  const releases: [string, () => unknown][] = [
    ['device disconnect', () => bridge.receive({ type: 'device_disconnected' })],
    ['device reconnect', () => bridge.receive({ type: 'device_connected', device: { deviceKind: 'codex_micro' } })],
    ['hardware handed over', () => main.ownershipChanged(false)],
    ['layer change', () => rx({ method: 'kb.pl', params: { l: 1 } })],
    ['binding change', () => save({ keyBindings: { mic_wide: f18 } })],
    ['split key change', () => save({ splitMicKey: false })],
    ['layout reset', async () => {
      await worker.request('micro.resetLayout')
      const out = sent
      await save({ keyBindings: { mic_wide: f18, mic_left: f18 } })
      sent = out
    }]
  ]
  for (const [name, stop] of releases) {
    key('ACT10', 1), key('ACT11', 1)
    await stop()
    assert.deepEqual(keys(), ['down', 'up'], name)
    key('ACT10', 0), key('ACT11', 0)
    assert.deepEqual(keys(), [], `${name}: late key-up`)
  }

  // Any other action on the wide key also runs once, and other custom shortcuts stay a tap.
  await save({ keyBindings: { mic_wide: { action: 'scroll_up' }, cmd_1: f18 } })
  sent = []
  key('ACT10', 1), key('ACT11', 1), key('ACT10', 0), key('ACT11', 0)
  assert.equal(sent.filter((c) => c.cmd === 'scroll').length, 1)
  key('ACT06', 1)
  await new Promise((resolve) => setTimeout(resolve, 80))
  key('ACT06', 0)
  assert.deepEqual(keys(), ['tap'])

  // Split keys are two separate keys.
  await save({ splitMicKey: true })
  key('ACT10', 1), key('ACT10', 0)
  assert.deepEqual(keys(), ['down', 'up'])

  // The next helper repeats the key-up, in case the dead one missed it (see the test below).
  key('ACT10', 1)
  main.bridgeExited(1)
  key('ACT10', 0)
  bridge.attach({ write: (line) => void sent.push(JSON.parse(line)) })
  key('ACT10', 1), key('ACT10', 0)
  assert.deepEqual(keys(), ['down', 'up', 'down', 'up'], 'helper exit')

  key('ACT10', 1)
  await worker.deactivate()
  assert.deepEqual(keys(), ['down', 'up'], 'plugin stop')
})

test('a held microphone key is released after the maximum time and after a helper crash', async () => {
  const sent: string[] = []
  const mic = createMicKey((cmd) => sent.push(cmd.cmd), () => {}, 20)
  mic.helperStarted()
  assert.deepEqual(sent, [])
  mic.press('ACT10', 'mic_wide')
  mic.hold('mic_wide', { keyCode: 79, flags: ['fn'] })
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.deepEqual(sent, ['keystroke', 'release_key'])
  mic.up('ACT10')
  assert.equal(sent.length, 2)
  mic.helperStarted()
  assert.deepEqual(sent, ['keystroke', 'release_key', 'release_key'])
  assert.ok(MAX_HOLD_MS >= 5 * 60 * 1000)
})

test('layer 2 only: acts and lights on layer 2, stays silent elsewhere, and never acts on a held key twice', async () => {
  const worker = await mountWorker(main, { host: mockHost({ results: RESULTS }) })
  const { bridge } = main
  let sent: any[] = []
  bridge.attach({ write: (line) => void sent.push(JSON.parse(line)) })
  const rx = (json: any) => bridge.receive({ type: 'rpc_rx', json })
  const layer = (l: number) => rx({ method: 'kb.pl', params: { p: 0, l } })
  const press = (k: string, act = 1) => rx({ method: 'v.oai.hid', params: { k, act } })
  const push = (d: number) => rx({ method: 'v.oai.rad', params: { a: 0, d } })
  const connect = (deviceKind = 'codex_micro') => bridge.receive({ type: 'device_connected', device: { deviceKind } })
  // What the worker sent since the last call: LED frames and scroll steps.
  const take = () => {
    const out = sent.map((c) => c.json?.method ?? c.cmd).filter((m) => m !== 'read_made90_keymap')
    sent = []
    return out
  }
  const FRAMES = ['v.oai.thstatus', 'v.oai.rgbcfg']
  const save = (patch: any) => worker.request('micro.saveConfig', { patch })
  try {
    await worker.request('micro.getState')
    const step = { action: 'scroll_up' }
    await save({ dialMode: 'scroll', keyBindings: { cmd_1: step, stick_right: { action: 'slot_next' } } })

    // Off by default: every layer works as before, and a layer change sends nothing extra.
    connect()
    assert.deepEqual(take(), FRAMES)
    layer(1)
    assert.deepEqual(take(), [])
    press('ACT06')
    assert.deepEqual(take(), ['scroll'])

    // Unknown layer after a reconnect, then layers 1 and 3: nothing leaves the worker.
    await save({ layer2Only: true })
    connect()
    for (const l of [null, 1, 3]) {
      if (l) layer(l)
      press('ACT06')
      press('ENC_CW')
      await worker.request('micro.testLed')
      await worker.request('micro.saveConfig', { patch: { brightness: 50 + (l ?? 0) } })
      assert.deepEqual(take(), [], `layer ${l}`)
    }

    // A key held on layer 1 does nothing when the layer changes; the next press works.
    press('ACT06')
    layer(2)
    assert.deepEqual(take(), FRAMES)
    press('ACT06', 0)
    assert.deepEqual(take(), [])
    press('ACT06')
    assert.deepEqual(take(), ['scroll'])
    // Held on layer 2 across the change back: acted once, the release is ignored.
    layer(1)
    press('ACT06', 0)
    assert.deepEqual(take(), [])

    // A held microphone key is let go when the layer changes, in the shape the device really sends.
    await save({ keyBindings: { mic_wide: { action: 'custom_shortcut', shortcut: 'F18' } } })
    layer(2)
    press('ACT10')
    take()
    rx({ m: 'kb.pl', p: { p: 0, l: 1 } })
    press('ACT10', 0)
    assert.deepEqual(take(), ['release_key'])

    // The same for a joystick push. slot_next moves the focus by one per push.
    const focus = async () => ((await worker.request('micro.getState')) as any).focusedSlotIndex
    const start = await focus()
    push(1)
    layer(2)
    push(1)
    assert.equal(await focus(), start)
    push(0)
    await new Promise((r) => setTimeout(r, 320))
    push(1)
    assert.equal(await focus(), start + 1)
    push(0)

    // device.status corrects a missed change; one without a layer changes nothing.
    rx({ result: { battery: 90, layer_index: 1 } })
    take()
    rx({ result: { battery: 90 } })
    press('ACT06')
    assert.deepEqual(take(), [])

    // The MADE90 has no such layers and ignores the setting.
    connect('made90')
    assert.deepEqual(take(), FRAMES)
    press('ACT06')
    assert.deepEqual(take(), ['scroll'])
  } finally {
    bridge.receive({ type: 'device_disconnected' })
    await worker.deactivate()
  }
})

test('CLI identifier validation rejects option injection while preserving real Orca IDs', async () => {
  // Valid real-world Orca IDs, UUIDs, session IDs, bot targets, and server names
  const sampleUuid = '11111111-2222-4333-8444-555555555555'
  const sampleSessionId = 'orca_session_id:00000000-0000-4000-8000-000000000001'
  assert.equal(isSafeBotId('b1'), true)
  assert.equal(isSafeBotId(sampleUuid), true)
  assert.equal(isSafeChatId(`chat:${sampleSessionId}`), true)
  assert.equal(isSafeServerName('example-server'), true)
  assert.equal(isSafeServerName('relayed-wsl:ubuntu-24.04'), true)
  assert.equal(isSafeAgentId(sampleSessionId), true)
  assert.equal(isSafeAgentId('bot:b1'), true)
  assert.equal(isSafeAgentId(`botchat:b1:chat:${sampleSessionId}`), true)
  assert.deepEqual(parseBotTarget(`botchat:b1:chat:${sampleSessionId}`), {
    botId: 'b1',
    chatId: `chat:${sampleSessionId}`
  })

  // Leading `-`, whitespace, and control characters must be rejected
  for (const bad of ['-x', '--all', '--host=evil', 'a b', 'a\nb', 'a\tb', 'a\x00b', '']) {
    assert.equal(isSafeBotId(bad), false, `botId should reject ${JSON.stringify(bad)}`)
    assert.equal(isSafeChatId(bad), false, `chatId should reject ${JSON.stringify(bad)}`)
    assert.equal(isSafeServerName(bad), false, `server should reject ${JSON.stringify(bad)}`)
    assert.equal(isSafeAgentId(bad), false, `agentId should reject ${JSON.stringify(bad)}`)
  }
  assert.equal(parseBotTarget('bot:--all'), null)
  assert.equal(parseBotTarget('botchat:b1:--focus'), null)
  assert.equal(parseBotTarget('botchat:--bot:c1'), null)
  assert.equal(parseBotTarget('botchat:b1:c1 --focus'), null)
  assert.equal(isSafeAgentId('bot:--all'), false)
  assert.equal(isSafeAgentId('botchat:b1:--focus'), false)

  // loadBotWork refuses to invoke CLI when bot.id or bot.server is unsafe
  const realRun = cli.run
  let cliCalled = false
  cli.run = async () => {
    cliCalled = true
    return {}
  }
  try {
    assert.deepEqual(
      await loadBotWork({ id: '--all', name: 'Bad', server: null, homeChatId: null, chats: [] }),
      { counts: null, state: '' }
    )
    assert.deepEqual(
      await loadBotWork({ id: 'b1', name: 'Bad', server: '--pairing-code', homeChatId: null, chats: [] }),
      { counts: null, state: '' }
    )
    assert.equal(cliCalled, false)

    // openBotTarget refuses an unsafe dynamically fetched Home chat ID before invoking `bot chats open`
    const calls: string[][] = []
    cli.run = async (args: string[]) => {
      calls.push(args)
      return { chats: [{ id: '--all', home: true }] }
    }
    await assert.rejects(() => openBotTarget('bot:b1'), /Invalid chat identifier/)
    assert.equal(calls.length, 1)
  } finally {
    cli.run = realRun
  }

  // micro.setSlotPin rejects invalid identifiers and accepts real Orca IDs
  const host = mockHost({
    results: {
      ...RESULTS,
      'agents.list': {
        agents: [
          ...RESULTS['agents.list'].agents,
          {
            terminalId: null,
            title: 'Session chat',
            agent: 'claude',
            state: 'working',
            stateStartedAt: 500,
            sessionId: sampleSessionId
          }
        ]
      }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    await assert.rejects(() => worker.request('micro.setSlotPin', { index: 0, agentId: '--all' }), /Invalid agent or bot identifier/)
    await assert.rejects(() => worker.request('micro.setSlotPin', { index: 0, agentId: 'bot:--bad' }), /Invalid agent or bot identifier/)
    await assert.rejects(
      () => worker.request('micro.setSlotPin', { index: 0, agentId: 'botchat:b1:--focus' }),
      /Invalid agent or bot identifier/
    )
    const ok: any = await worker.request('micro.setSlotPin', {
      index: 0,
      agentId: sampleSessionId
    })
    assert.equal(ok.slots[0].agentId, sampleSessionId)
    assert.equal(ok.slots[0].pinned, true)
  } finally {
    await worker.deactivate()
  }
})

test('verifyArchiveSha256 validates SHA256SUMS.txt and optional pinned digests', () => {
  const payload = Buffer.from('native-binary-archive-bytes')
  const digest = createHash('sha256').update(payload).digest('hex')
  const asset = 'codex-micro-bridge-darwin.tar.gz'
  const sums = `${digest}  ${asset}\n`

  assert.deepEqual(main.verifyArchiveSha256(payload, asset, sums, '0.2.1', {}), { ok: true, hash: digest })
  assert.equal(main.verifyArchiveSha256(Buffer.from('tampered'), asset, sums, '0.2.1', {}).ok, false)
  assert.equal(main.verifyArchiveSha256(payload, asset, 'deadbeef  other.tar.gz\n', '0.2.1', {}).ok, false)

  // Pinned digest enforced when present for the version + asset
  assert.deepEqual(main.verifyArchiveSha256(payload, asset, sums, '0.2.1', { '0.2.1': { [asset]: digest } }), {
    ok: true,
    hash: digest
  })
  const pinnedMismatch = main.verifyArchiveSha256(payload, asset, sums, '0.2.1', {
    '0.2.1': { [asset]: '0'.repeat(64) }
  })
  assert.equal(pinnedMismatch.ok, false)
})
