// Shared module unit tests (node:test). Run: node --test tests/shared.test.mjs
// @author zhongzhaorui
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as protocol from '../packages/shared/protocol.mjs';
import * as orcaConfig from '../packages/orca/src/config.mjs';
import * as agyConfig from '../packages/agy/sidecars/codex_micro/config.mjs';
import { ActionExecutor as OrcaActionExecutor, parseShortcutString } from '../packages/orca/src/actions.mjs';
import { ActionExecutor as AgyActionExecutor } from '../packages/agy/sidecars/codex_micro/actions.mjs';
import { createOwnerCoordinator, isPidAlive } from '../packages/shared/owner.mjs';
import { planLayer2, readKeymap, writeKeymap } from '../scripts/layer2-keys.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'codex-micro-bridge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(check, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return check();
}

test('protocol: bot task colors are solid and pulse only while the chat works', () => {
  const led = (phase, working) => protocol.buildThStatusRequest(1, [{ slot: 0, agentId: 'bot:b', phase, working }], 100, false).params[0];
  assert.deepEqual([led('bot_needs_you').c, led('bot_needs_you').e], [0xFF5500, protocol.LED_EFFECT.SOLID]);
  assert.equal(led('bot_in_progress', true).e, protocol.LED_EFFECT.BREATH);
  assert.equal(led('bot_none').b, 0);
  assert.deepEqual([led('bot_none', true).b, led('bot_none', true).e], [0.3, protocol.LED_EFFECT.BREATH]);
});

test('protocol: one joystick push acts once, however it jitters', () => {
  // Feeds raw device messages; returns the times that triggered an action.
  const replay = (events) => {
    const isNewPush = protocol.createStickLatch();
    return events
      .filter(([at, d, a = 0]) => isNewPush(protocol.parseDeviceRpcMessage({ method: 'v.oai.rad', params: { a, d } }), at))
      .map(([at]) => at);
  };
  // Timings from a real push right: 14:29:43.021 to .245.
  const burst = [[21, 0.5], [43, 0.9], [67, 1], [98, 1], [223, 0.8], [245, 0.4]];
  assert.deepEqual(replay([...burst, [260, 0]]), [21]);
  // The same push if the stick touches the centre and springs back.
  assert.deepEqual(replay([...burst.slice(0, 4), [120, 0], ...burst.slice(4), [260, 0]]), [21]);
  // Wobble around the press level, a spring-back to the other side, and a long silent hold.
  assert.deepEqual(replay([[0, 0.5], [20, 0.3], [40, 0.5], [60, 0], [90, 0.5, 0.5], [110, 0]]), [0]);
  assert.deepEqual(replay([[0, 1], [4000, 0.6], [4020, 0]]), [0]);
  // A second tap half a second later counts, and a lost centre report does not kill the stick.
  assert.deepEqual(replay([[0, 1], [180, 0], [544, 1], [700, 0]]), [0, 544]);
  assert.deepEqual(replay([[0, 1], [6000, 1]]), [0, 6000]);
});

test('protocol: LED palettes, ambient selection, RPC requests and parsing', () => {
  assert.equal(protocol.LED_EFFECT.OFF, 0);
  assert.equal(protocol.styleForPhase('thinking', 'high').effect, protocol.LED_EFFECT.BREATH);
  assert.equal(protocol.styleForPhase('tool', 'soft').hex, '#8B5CF6');
  assert.equal(protocol.styleForPhase('unknown-phase').label, 'Unassigned');
  assert.equal(protocol.paletteForPreset('missing'), protocol.LED_PALETTES.high);
  assert.equal(protocol.scaleRgbColor(0xFFFFFF, 0.5), 0x808080);
  assert.equal(protocol.scaleRgbColor(0xFF0000, 0), 0);

  const slots = [
    { slot: 0, conversationId: 'a', phase: 'idle', unread: false },
    { slot: 1, conversationId: 'b', phase: 'done', unread: false },
    { slot: 2, conversationId: 'c', phase: 'awaiting', unread: false },
  ];
  assert.equal(protocol.pickAmbientTargetSlot(slots, 0, 'smart_all').slot, 2);
  assert.equal(protocol.pickAmbientTargetSlot(slots, 0, 'focused').slot, 0);
  assert.equal(protocol.pickAmbientTargetSlot(slots, 0, 'slot_1').slot, 1);
  assert.equal(protocol.pickAmbientTargetSlot(slots, 0, 'slot_5').slot, 0);
  assert.equal(protocol.pickAmbientTargetSlot([{ slot: 0 }], 0, 'smart_all').slot, 0);

  const th = protocol.buildThStatusRequest(
    7,
    slots,
    80,
    false,
    0,
    true,
    true,
    'high',
    { ambientTargetSlot: slots[2], mirrorAmbientToA1: true }
  );
  assert.equal(th.method, 'v.oai.thstatus');
  assert.equal(th.id, 7);
  assert.equal(th.params.length, 6);
  assert.equal(th.params[0].sa, 1);
  assert.equal(th.params[0].e, protocol.LED_EFFECT.BREATH);
  assert.equal(th.params[2].sa, 0);
  assert.deepEqual(th.params[3], { id: 3, c: 0, b: 0, e: protocol.LED_EFFECT.OFF, s: 0.5, sk: 0, sa: 0 });

  const thDim = protocol.buildThStatusRequest(8, slots, 100, true);
  assert.equal(thDim.params[0].b, 0);
  assert.equal(thDim.params[0].e, protocol.LED_EFFECT.OFF);

  const rgb = protocol.buildRgbCfgRequest(9, slots[2], 100, false, true, false, 'high');
  assert.equal(rgb.method, 'v.oai.rgbcfg');
  assert.equal(rgb.params.ambient.e, protocol.LED_EFFECT.BREATH);
  const rgbDim = protocol.buildRgbCfgRequest(10, slots[2], 100, true, true);
  assert.equal(rgbDim.params.keys.b, 0);
  assert.equal(rgbDim.params.ambient.e, protocol.LED_EFFECT.OFF);

  assert.equal(protocol.mapRawKeyToLogical('C5'), 'mic_wide');
  assert.equal(protocol.mapRawKeyToLogical('C5', {}, true), 'mic_left');
  assert.equal(protocol.mapRawKeyToLogical('A2'), 'agent_1');
  assert.equal(protocol.mapRawKeyToLogical('TOP_LEFT'), 'top_left');
  assert.equal(protocol.mapRawKeyToLogical('custom', { custom: 'cmd_2' }), 'cmd_2');
  assert.equal(protocol.mapRawKeyToLogical(''), null);

  assert.equal(protocol.directionFromRadAngle(0), 'stick_right');
  assert.equal(protocol.directionFromRadAngle(Math.PI / 2), 'stick_down');
  assert.equal(protocol.directionFromRadAngle(Math.PI), 'stick_left');
  assert.equal(protocol.directionFromRadAngle(Number.NaN), null);

  assert.deepEqual(
    protocol.parseDeviceRpcMessage({ method: 'v.oai.hid', params: { k: 'A2', act: 'tap' } }),
    { kind: 'key_press', rawKey: 'A2', logicalKey: 'agent_1', act: 2 }
  );
  assert.deepEqual(
    protocol.parseDeviceRpcMessage({ method: 'v.oai.hid', params: { k: 'C5', act: 'up' } }),
    { kind: 'key_up', rawKey: 'C5', logicalKey: 'mic_wide' }
  );
  assert.deepEqual(
    protocol.parseDeviceRpcMessage({ method: 'v.oai.hid', params: { k: 'ENC_CW' } }),
    { kind: 'dial_rotate', delta: 1, rawKey: 'ENC_CW', logicalKey: 'dial_cw' }
  );
  assert.deepEqual(
    protocol.parseDeviceRpcMessage({ method: 'v.oai.rad', params: { dir: 'UP' } }),
    { kind: 'stick_dir', logicalKey: 'stick_up', rawKey: 'UP' }
  );
  assert.deepEqual(
    protocol.parseDeviceRpcMessage({ method: 'v.oai.rad', params: { d: 0.1 } }),
    { kind: 'stick_release', distance: 0.1 }
  );
  assert.equal(
    protocol.parseDeviceRpcMessage({ method: 'v.oai.rad', params: { a: 0, d: 1 } }).logicalKey,
    'stick_right'
  );
  assert.deepEqual(
    protocol.parseDeviceRpcMessage({ result: { battery: 88, is_charging: true, version: '1.2', layer_index: 1, profile_index: 0 } }),
    { kind: 'device_status', battery: 88, isCharging: true, firmwareVersion: '1.2', layerIndex: 1, profileIndex: 0 }
  );
  assert.deepEqual(
    protocol.parseDeviceRpcMessage({ id: 3, result: { ok: true } }),
    { kind: 'rpc_ok', id: 3, result: { ok: true } }
  );
  assert.deepEqual(protocol.parseDeviceRpcMessage({ m: 'kb.pl', p: { p: 0, l: 2 } }), { kind: 'layer_changed', layerIndex: 2 });
  assert.deepEqual(protocol.parseDeviceRpcMessage({ method: 'kb.pl' }), { kind: 'layer_changed', layerIndex: null });
  assert.equal(protocol.parseDeviceRpcMessage(null), null);
  assert.equal(protocol.parseDeviceRpcMessage({ method: 'unknown' }), null);
});

test('config: host wrappers share core merge/load/save/patch behavior', (t) => {
  const dir = tempDir(t);
  const configPath = join(dir, 'nested', 'config.json');

  const orcaDefault = orcaConfig.defaultConfig();
  assert.equal(orcaDefault.brightness, 100);
  assert.equal(orcaDefault.keyBindings.top_left.action, 'slash_review');
  assert.equal(orcaDefault.keyBindings.cmd_1.action, 'slash_plan');
  assert.ok(orcaConfig.DATA_DIR.includes('codex-micro-orca'));

  const agyDefault = agyConfig.defaultConfig();
  assert.equal(agyDefault.keyBindings.top_left.action, 'slash_plan');
  assert.equal(agyDefault.keyBindings.cmd_1.action, 'slash_boost');
  assert.ok(agyConfig.DATA_DIR.includes('codex-micro-agy'));

  assert.deepEqual(orcaConfig.loadConfig(configPath), orcaDefault);

  const merged = orcaConfig.mergeConfig({
    brightness: 250,
    autoDimMinutes: 4,
    layoutView: 'bogus',
    slashSubmitMode: 'space',
    pinnedSlots: [' a ', '', 5],
    made90MapVersion: 1,
    made90PhysicalMap: { knob: 'cmd_1' },
    rawKeyAliases: { x: 'y' },
    keyBindings: { top_left: { action: 'approve' }, bad: { text: 'no-action' } },
  });
  assert.equal(merged.brightness, 100);
  assert.equal(merged.autoDimMinutes, 3);
  assert.equal(merged.layoutView, 'auto');
  assert.equal(merged.slashSubmitMode, 'space');
  assert.deepEqual(merged.pinnedSlots, ['a', null, null, null, null, null]);
  assert.equal(merged.made90PhysicalMap.knob, 'dial_press');
  assert.equal(merged.rawKeyAliases.x, 'y');
  assert.equal(merged.keyBindings.top_left.action, 'approve');
  assert.equal(merged.keyBindings.bad, undefined);

  const saved = orcaConfig.saveConfig({ brightness: 40, keyBindings: { cmd_2: { action: 'approve' } } }, configPath);
  assert.equal(saved.brightness, 40);
  assert.equal(orcaConfig.loadConfig(configPath).brightness, 40);

  const patched = orcaConfig.patchConfig(
    { brightness: 42, keyBindings: { cmd_1: { action: 'approve' }, extra: { action: 'approve' } }, rawKeyAliases: { A: 'cmd_1' } },
    { configPath }
  );
  assert.equal(patched.brightness, 42);
  assert.equal(patched.keyBindings.cmd_2.action, 'approve');
  assert.equal(patched.keyBindings.cmd_1.action, 'approve');
  assert.equal(patched.keyBindings.extra.action, 'approve');
  assert.ok(patched.keyBindings.top_left);
  assert.equal(patched.rawKeyAliases.A, 'cmd_1');

  const replaced = orcaConfig.patchConfig(
    { keyBindings: { only: { action: 'approve' } }, rawKeyAliases: { B: 'cmd_2' } },
    { configPath, replaceMaps: true }
  );
  assert.equal(replaced.keyBindings.only.action, 'approve');
  assert.equal(replaced.keyBindings.extra, undefined);
  assert.equal(replaced.keyBindings.cmd_1.action, 'slash_plan');
  assert.deepEqual(replaced.rawKeyAliases, { B: 'cmd_2' });
  assert.equal(orcaConfig.loadConfig(configPath).keyBindings.only.action, 'approve');
});

test('actions: shortcut parsing and shared executor preserve host behavior', async () => {
  assert.deepEqual(parseShortcutString('cmd+n', 'darwin'), { keyCode: 45, flags: ['cmd'] });
  assert.deepEqual(parseShortcutString('cmd+n', 'win32'), { keyCode: 0x4E, flags: ['ctrl'] });
  assert.deepEqual(parseShortcutString('win+h', 'win32'), { keyCode: 0x48, flags: ['win'] });
  assert.deepEqual(parseShortcutString('shift+alt+f5', 'darwin'), { keyCode: 96, flags: ['shift', 'alt'] });
  assert.deepEqual(parseShortcutString('enter', 'win32'), { keyCode: 0x0D, flags: [] });
  assert.equal(parseShortcutString('cmd+unknown', 'darwin'), null);
  // Codes from Carbon's kVK_F13...kVK_F20.
  [105, 107, 113, 106, 64, 79, 80, 90].forEach((keyCode, i) => {
    assert.deepEqual(parseShortcutString(`f${13 + i}`, 'darwin'), { keyCode, flags: ['fn'] });
    assert.deepEqual(parseShortcutString(`f${13 + i}`, 'win32'), { keyCode: 0x7C + i, flags: [] });
  });
  assert.deepEqual(parseShortcutString('F 18', 'darwin'), { keyCode: 79, flags: ['fn'] });
  assert.deepEqual(parseShortcutString(' Cmd + F18 ', 'darwin'), { keyCode: 79, flags: ['cmd', 'fn'] });
  for (let n = 1; n <= 12; n++) assert.deepEqual(parseShortcutString(`f${n}`, 'darwin').flags, []);
  assert.equal(parseShortcutString('f21', 'darwin'), null);
  assert.equal(parseShortcutString('', 'darwin'), null);

  const calls = [];
  const handlers = {
    focusApp: () => calls.push(['focusApp']),
    onSlotFocusChange: (slot, meta) => calls.push(['slot', slot, meta]),
    focusSlotByIndex: (slot) => calls.push(['focusSlot', slot]),
    sendTextToFocused: (text, submit) => calls.push(['sendText', text, submit]),
    newConversation: () => calls.push(['newConversation']),
    togglePanel: () => calls.push(['togglePanel']),
    approve: () => calls.push(['approve']),
    rejectOrStop: () => calls.push(['rejectOrStop']),
    focusAgy: () => calls.push(['focusAgy']),
    switchHost: () => calls.push(['switchHost']),
    focusCodex: () => calls.push(['focusCodex']),
  };
  const orca = new OrcaActionExecutor((cmd) => calls.push(['bridge', cmd]), handlers);

  assert.deepEqual(orca.executeBinding({ action: 'slash_plan' }), {
    executed: true,
    action: 'slash_plan',
    command: '/plan',
  });
  assert.deepEqual(calls.at(-1), ['sendText', '/plan', true]);
  orca.executeBinding({ action: 'slash_plan' }, { slashSubmitMode: 'space' });
  assert.deepEqual(calls.at(-1), ['sendText', '/plan ', false]);
  assert.deepEqual(orca.executeBinding({ action: 'custom_text', text: 'hello', submit: true }), {
    executed: true,
    action: 'custom_text',
  });
  assert.deepEqual(calls.at(-1), ['sendText', 'hello', true]);
  assert.deepEqual(orca.executeBinding({ action: 'custom_text', text: '' }), {
    executed: false,
    reason: 'empty_text',
  });

  assert.deepEqual(orca.executeBinding({ action: 'custom_shortcut', shortcut: 'f99' }), {
    executed: false,
    reason: 'invalid_shortcut',
  });

  const slotResult = orca.executeBinding({ action: 'agent_slot', slot: 3 }, { singlePressFocus: true });
  assert.equal(slotResult.slot, 3);
  assert.equal(slotResult.doubleTap, false);
  assert.deepEqual(calls.slice(-2), [
    ['slot', 3, { doubleTap: false }],
    ['focusSlot', 3],
  ]);
  const doubleTapResult = orca.executeBinding({ action: 'agent_slot', slot: 3 }, {});
  assert.equal(doubleTapResult.doubleTap, true);
  assert.deepEqual(calls.at(-1), ['focusSlot', 3]);

  for (const action of ['new_conversation', 'toggle_panel', 'approve', 'reject_or_stop']) {
    calls.length = 0;
    orca.executeBinding({ action });
    assert.equal(calls.length, 1);
  }
  calls.length = 0;
  orca.executeBinding({ action: 'focus_orca' });
  assert.deepEqual(calls, [['focusApp']]);
  calls.length = 0;
  orca.executeBinding({ action: 'focus_agy' });
  assert.deepEqual(calls, [['focusAgy']]);
  calls.length = 0;
  orca.executeBinding({ action: 'switch_host' });
  assert.deepEqual(calls, [['switchHost']]);
  calls.length = 0;
  orca.executeBinding({ action: 'focus_codex' });
  assert.deepEqual(calls, [['focusCodex']]);

  calls.length = 0;
  orca.executeBinding({ action: 'dictation' });
  assert.deepEqual(calls, [['focusApp']]);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(calls.at(-1), [
    'bridge',
    { cmd: 'keystroke', keyCode: parseShortcutString('f5').keyCode, flags: [] },
  ]);

  calls.length = 0;
  orca.executeBinding({ action: 'scroll_up' });
  assert.deepEqual(calls.at(-1), ['bridge', { cmd: 'scroll', deltaY: 4, deltaX: 0 }]);
  calls.length = 0;
  const nav = orca.executeDialRotate(1, { dialMode: 'input_nav' }, { focusedSlotIndex: 0 });
  assert.equal(nav.action, 'input_nav');
  assert.deepEqual(calls.at(-1), [
    'bridge',
    { cmd: 'keystroke', keyCode: parseShortcutString('down').keyCode, flags: [] },
  ]);
  calls.length = 0;
  const slotSwitch = orca.executeDialRotate(-1, { dialMode: 'slot_switch' }, { focusedSlotIndex: 0 });
  assert.equal(slotSwitch.slot, 5);
  assert.deepEqual(calls.at(-1), ['slot', 5, { doubleTap: false }]);
  calls.length = 0;
  orca.executeDialRotate(1, { dialMode: 'scroll' }, {});
  assert.deepEqual(calls.at(-1), ['bridge', { cmd: 'scroll', deltaY: -3, deltaX: 0 }]);

  assert.deepEqual(orca.executeBinding(null), { executed: false, reason: 'unbound' });
  assert.deepEqual(orca.executeBinding({ action: 'nope' }), { executed: false, reason: 'unknown_action' });

  const fallbackCalls = [];
  const orcaFallback = new OrcaActionExecutor((cmd) => fallbackCalls.push(cmd), {});
  orcaFallback.executeBinding({ action: 'focus_agy' });
  assert.deepEqual(fallbackCalls.at(-1), { cmd: 'activate_app', name: 'Antigravity' });
  orcaFallback.executeBinding({ action: 'switch_host' });
  assert.deepEqual(fallbackCalls.at(-1), { cmd: 'activate_app', name: 'Antigravity' });
  orcaFallback.executeBinding({ action: 'focus_codex' });
  assert.deepEqual(fallbackCalls.at(-1), { cmd: 'activate_app', name: 'ChatGPT' });

  const agyCalls = [];
  const agy = new AgyActionExecutor(
    (cmd) => agyCalls.push(cmd),
    (slot, meta) => agyCalls.push({ slot, meta }),
    {}
  );
  assert.deepEqual(agy.executeBinding({ action: 'slash_plan' }), {
    executed: true,
    action: 'slash_plan',
    command: '/plan',
  });
  assert.deepEqual(agyCalls[0], { cmd: 'activate_app', name: 'Antigravity' });
  agy.executeBinding({ action: 'custom_text', text: 123, submit: false });
  assert.deepEqual(agyCalls[1], { cmd: 'activate_app', name: 'Antigravity' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(agyCalls[2], { cmd: 'paste_text', text: '/plan', submit: true });
  assert.deepEqual(agyCalls[3], { cmd: 'paste_text', text: '123', submit: false });
  agy.executeBinding({ action: 'agent_slot', slot: 2 }, { singlePressFocus: true });
  assert.deepEqual(agyCalls.at(-2), { slot: 2, meta: { doubleTap: false } });
  assert.deepEqual(agyCalls.at(-1), { cmd: 'activate_app', name: 'Antigravity' });
  assert.deepEqual(agy.executeBinding({ action: 'slash_review' }), {
    executed: false,
    reason: 'unknown_action',
  });

  const agyHostCalls = [];
  const agyHost = new AgyActionExecutor(
    (cmd) => agyHostCalls.push(['bridge', cmd]),
    () => {},
    {
      focusOrca: () => agyHostCalls.push(['focusOrca']),
      switchHost: () => agyHostCalls.push(['switchHost']),
      focusCodex: () => agyHostCalls.push(['focusCodex']),
    }
  );
  agyHost.executeBinding({ action: 'focus_orca' });
  agyHost.executeBinding({ action: 'switch_host' });
  agyHost.executeBinding({ action: 'focus_codex' });
  assert.deepEqual(agyHostCalls, [['focusOrca'], ['switchHost'], ['focusCodex']]);
});

test('actions: toggle left sidebar sends Cmd+B', async () => {
  const sent = [];
  new OrcaActionExecutor((cmd) => sent.push(cmd), {}).executeBinding({ action: 'toggle_left_sidebar' });
  await waitFor(() => sent.length);
  assert.deepEqual(sent, [{ cmd: 'keystroke', ...parseShortcutString('cmd+b') }]);
});

test('owner coordinator: registers peers, hands over, watches disk, and unregisters', async (t) => {
  const dir = tempDir(t);
  const ownerPath = join(dir, 'owner.json');
  const agyChanges = [];
  const orcaChanges = [];

  assert.equal(isPidAlive(process.pid), true);
  assert.equal(isPidAlive(0), false);
  assert.equal(isPidAlive(-1), false);

  const agy = createOwnerCoordinator({
    selfId: 'agy',
    ownerPath,
    onOwnershipChange: (isOwner) => agyChanges.push(isOwner),
  });
  const orca = createOwnerCoordinator({
    selfId: 'orca',
    ownerPath,
    onOwnershipChange: (isOwner) => orcaChanges.push(isOwner),
  });
  t.after(() => {
    try { agy.unregister(); } catch {}
    try { orca.unregister(); } catch {}
  });

  const agyStatus = agy.register();
  assert.equal(agyStatus.hardwareOwner, 'agy');
  assert.equal(agyStatus.isHardwareOwner, true);
  const orcaStatus = orca.register();
  assert.equal(orcaStatus.hardwareOwner, 'agy');
  assert.equal(orcaStatus.isHardwareOwner, false);
  assert.equal(orcaStatus.peerOnline, true);

  let disk = JSON.parse(readFileSync(ownerPath, 'utf8'));
  assert.equal(disk.owner, 'agy');
  assert.equal(disk.peers.agy.pid, process.pid);
  assert.equal(disk.peers.orca.pid, process.pid);

  await new Promise((resolve) => setTimeout(resolve, 60));
  disk = { ...disk, owner: 'orca', reason: 'external', updatedAt: Date.now() };
  writeFileSync(ownerPath, JSON.stringify(disk, null, 2));
  assert.equal(await waitFor(() => agyChanges.includes(false) && orcaChanges.includes(true)), true);
  assert.equal(agy.isOwner(), false);
  assert.equal(orca.isOwner(), true);
  assert.equal(agy.getStatus().hardwareOwner, 'orca');

  assert.equal(agy.handleFrontmostHost('codex', { codexPid: process.pid }), false);
  assert.equal(agy.getStatus().hardwareOwner, 'codex');
  assert.equal(agy.getStatus().codexOnline, true);
  assert.equal(agy.handleExternalTerminated('codex'), true);
  assert.equal(agy.getStatus().hardwareOwner, 'agy');
  assert.equal(agy.getStatus().codexOnline, false);

  assert.equal(agy.handoverTo('orca', 'switch_host'), false);
  assert.equal(agy.isOwner(), false);
  assert.equal(orca.syncFromDisk(), true);
  assert.equal(orca.isOwner(), true);

  disk = JSON.parse(readFileSync(ownerPath, 'utf8'));
  assert.equal(disk.owner, 'orca');
  assert.equal(disk.reason, 'switch_host');

  orca.unregister();
  disk = JSON.parse(readFileSync(ownerPath, 'utf8'));
  assert.equal(disk.owner, 'agy');
  assert.equal(disk.reason, 'unregister');
  assert.equal(disk.peers.orca, undefined);
  assert.equal(agy.syncFromDisk(), true);

  agy.unregister();
  disk = JSON.parse(readFileSync(ownerPath, 'utf8'));
  assert.equal(disk.peers.agy, undefined);
  assert.equal(disk.peers.orca, undefined);
});

test('owner coordinator: disabled mode always owns without touching disk', (t) => {
  const dir = tempDir(t);
  const ownerPath = join(dir, 'owner.json');
  const coordinator = createOwnerCoordinator({ selfId: 'orca', enabled: false, ownerPath });
  const status = coordinator.register();
  assert.deepEqual(status, {
    hardwareOwner: 'orca',
    isHardwareOwner: true,
    peerOnline: false,
    codexOnline: false,
  });
  assert.equal(coordinator.handleFrontmostHost('agy'), true);
  assert.equal(coordinator.handoverTo('agy'), true);
  assert.equal(coordinator.handleExternalTerminated('codex'), true);
  coordinator.unregister();
  assert.equal(existsSync(ownerPath), false);
});

test('hook-bridge: applyHookPayload distinguishes cancellation from errors', async (t) => {
  const fakeHome = tempDir(t);
  const previousHome = process.env.HOME;
  process.env.HOME = fakeHome;
  t.after(() => {
    process.env.HOME = previousHome;
  });

  const hookPath = join(REPO_ROOT, 'packages', 'agy', 'scripts', 'hook-bridge.mjs');
  const bridge = await import(`${pathToFileURL(hookPath).href}?test=${Date.now()}-${Math.random()}`);
  const statePath = join(fakeHome, '.gemini', 'config', 'plugin_data', 'codex-micro-agy', 'hook-state.json');

  assert.deepEqual(bridge.applyHookPayload({ hookEventName: 'UnknownEvent', conversationId: 'c1' }), {
    updated: false,
  });
  assert.deepEqual(bridge.applyHookPayload({ hookEventName: 'Stop' }), { updated: false });

  let res = bridge.applyHookPayload({
    hookEventName: 'PreInvocation',
    conversationId: 'c1',
    cwd: '/tmp/demo',
    modelName: 'demo-model',
  });
  assert.equal(res.updated, true);
  assert.equal(res.entry.phase, 'thinking');
  assert.equal(res.entry.unread, false);

  res = bridge.applyHookPayload({
    hookEventName: 'PreToolUse',
    conversationId: 'c1',
    toolCall: { name: 'mcp:fs:Read' },
  });
  assert.equal(res.entry.phase, 'tool');
  assert.equal(res.entry.tool, 'read');

  res = bridge.applyHookPayload({
    hookEventName: 'Stop',
    conversationId: 'c1',
    terminationReason: 'EXECUTOR_TERMINATION_REASON_CANCELED',
  });
  assert.equal(res.entry.phase, 'idle');
  assert.equal(res.entry.unread, false);
  assert.ok(res.entry.lastStopAt > 0);

  res = bridge.applyHookPayload({
    hookEventName: 'Stop',
    conversationId: 'c1',
    terminationReason: 'EXECUTOR_TERMINATION_REASON_ERROR',
  });
  assert.equal(res.entry.phase, 'error');
  assert.equal(res.entry.unread, true);

  res = bridge.applyHookPayload({ hookEventName: 'Stop', conversationId: 'c1', canceled: true });
  assert.equal(res.entry.phase, 'idle');
  assert.equal(res.entry.unread, false);

  res = bridge.applyHookPayload({ hookEventName: 'Stop', conversationId: 'c1', exitCode: 2 });
  assert.equal(res.entry.phase, 'error');
  assert.equal(res.entry.unread, true);

  res = bridge.applyHookPayload({ hookEventName: 'Stop', conversationId: 'c1' });
  assert.equal(res.entry.phase, 'done');
  assert.equal(res.entry.unread, true);

  res = bridge.applyHookPayload({
    hookEventName: 'PostToolUse',
    conversationId: 'c1',
    toolResult: { error: 'tool failed' },
  });
  assert.equal(res.entry.phase, 'error');

  res = bridge.applyHookPayload({
    hookEventName: 'PostToolUse',
    conversationId: 'c1',
    canceled: true,
  });
  assert.equal(res.entry.phase, 'thinking');

  const persisted = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.equal(persisted.conversations.c1.phase, 'thinking');
  assert.equal(persisted.activeConversationId, 'c1');
});

test('protocol: supports Orca agentId slots and aligns sa=1 on A1 when mirroring', () => {
  const orcaSlots = [
    { slot: 0, agentId: 'agent-1', phase: 'idle', unread: false },
    { slot: 1, agentId: 'agent-2', phase: 'awaiting', unread: false },
    { slot: 2, agentId: null, phase: 'unassigned', unread: false },
    { slot: 3, agentId: null, phase: 'unassigned', unread: false },
    { slot: 4, agentId: null, phase: 'unassigned', unread: false },
    { slot: 5, agentId: null, phase: 'unassigned', unread: false },
  ];

  const target = protocol.pickAmbientTargetSlot(orcaSlots, 0, 'smart_all');
  assert.equal(target.slot, 1);
  assert.equal(target.agentId, 'agent-2');

  const th = protocol.buildThStatusRequest(10, orcaSlots, 100, false, 0, true, true, 'high', {
    ambientTargetSlot: target,
    mirrorAmbientToA1: true,
  });
  assert.equal(th.params[0].c, 0xFF5500);
  assert.equal(th.params[0].sa, 1);
  assert.equal(th.params[1].c, 0xFF5500);
  assert.equal(th.params[1].sa, 0);
  assert.equal(th.params[2].e, 0);

  const rgb = protocol.buildRgbCfgRequest(11, target, 100, false, true, true, 'high');
  assert.equal(rgb.params.ambient.c, 0xFF5500);
  assert.equal(rgb.params.ambient.e, 4);
});

test('protocol: mirrorTargetSlot=5 mirrors to A6 without touching A1 and smart_all picker debounces non-urgent switches', () => {
  const slots = [
    { slot: 0, conversationId: 'c1', phase: 'thinking', unread: false },
    { slot: 1, conversationId: 'c2', phase: 'tool', unread: false },
    { slot: 2, conversationId: null, phase: 'unassigned', unread: false },
    { slot: 3, conversationId: null, phase: 'unassigned', unread: false },
    { slot: 4, conversationId: null, phase: 'unassigned', unread: false },
    { slot: 5, conversationId: null, phase: 'unassigned', unread: false },
  ];

  // Mirror A2 (tool, #9900FF) into A6 (id: 5) while leaving A1 (thinking, #0044FF) untouched
  const th = protocol.buildThStatusRequest(20, slots, 100, false, 0, true, true, 'high', {
    ambientTargetSlot: slots[1],
    mirrorTargetSlot: 5,
  });
  assert.equal(th.params[0].c, 0x0044FF);
  assert.equal(th.params[0].sa, 0);
  assert.equal(th.params[5].c, 0x9900FF);
  assert.equal(th.params[5].sa, 1);

  // smart_all hysteresis: holds A1 thinking against A2 tool within holdMs, switches after holdMs, preempts immediately on awaiting
  const picker = protocol.createAmbientTargetPicker({ holdMs: 1400 });
  const initialSlots = [
    { slot: 0, conversationId: 'c1', phase: 'thinking', unread: false },
    { slot: 1, conversationId: 'c2', phase: 'idle', unread: false },
  ];
  const r1 = picker.pick(initialSlots, 0, 'smart_all', 1000);
  assert.equal(r1.target.slot, 0);
  assert.equal(r1.holdRemainingMs, 0);

  // 500ms later, c2 enters tool (non-urgent) -> should hold c1 for remaining 900ms
  const r2 = picker.pick(slots.slice(0, 2), 0, 'smart_all', 1500);
  assert.equal(r2.target.slot, 0);
  assert.equal(r2.holdRemainingMs, 900);

  // 1500ms later -> now switches to c2
  const r3 = picker.pick(slots.slice(0, 2), 0, 'smart_all', 2500);
  assert.equal(r3.target.slot, 1);
  assert.equal(r3.holdRemainingMs, 0);

  // 200ms later, c1 enters awaiting (urgent) -> immediate preemption
  const urgentSlots = [
    { slot: 0, conversationId: 'c1', phase: 'awaiting', unread: false },
    { slot: 1, conversationId: 'c2', phase: 'tool', unread: false },
  ];
  const r4 = picker.pick(urgentSlots, 0, 'smart_all', 2700);
  assert.equal(r4.target.slot, 0);
  assert.equal(r4.holdRemainingMs, 0);

  // Config backward compatibility: mirrorAmbientToA1=false -> hiveMirrorSlot=-1, hiveMirrorSlot=5 -> mirrorAmbientToA1=true
  assert.equal(agyConfig.mergeConfig({ mirrorAmbientToA1: false }).hiveMirrorSlot, -1);
  assert.equal(agyConfig.mergeConfig({ hiveMirrorSlot: 5 }).mirrorAmbientToA1, true);
  assert.equal(agyConfig.mergeConfig({ hiveMirrorSlot: -1 }).mirrorAmbientToA1, false);
});

function sampleKeymap() {
  const oai = (...names) => names.map((n) => `KV_OAI_${n}`);
  const blank = (id, linkedAppId = null) => ({
    id,
    name: 'Layer',
    layout: {
      keymap: [2, 4, 4, 3].map((n) => Array(n).fill('KC_NONE')),
      encoders: [['KC_NONE', 'KC_UP', 'KC_NONE']],
      joystick: { type: 'RADIAL', sectors: [{ k: 'KI_X', a1: 0.1875, a2: 0.3125 }] },
    },
    lights: { backlight: { effect: 'rainbow', brightness: 0.37 } },
    linkedAppId,
  });
  const codex = {
    keymap: [oai('AG00', 'AG01'), oai('AG02', 'AG03', 'AG04', 'AG05'), oai('ACT06', 'ACT07', 'ACT08', 'ACT09'), oai('ACT10', 'ACT11', 'ACT12')],
    encoders: [oai('ENC_CC', 'ENC_CW', 'ENC_CLK')],
    joystick: { type: 'VENDOR', sectors: [] },
  };
  // Padding pushes the file over one write chunk, like the real one.
  return { activeProfileId: 0, profiles: [{ id: 0, name: 'P', layers: [{ ...blank(0, 0), layout: codex }, blank(2, 1), blank(3)] }], macros: ['x'.repeat(3000)] };
}

test('layer2-keys: copies only keys, dial and joystick to layer 2', () => {
  const before = sampleKeymap();
  const { data, changes } = planLayer2(Buffer.from(JSON.stringify(before)));
  const expected = sampleKeymap();
  expected.profiles[0].layers[1].layout = expected.profiles[0].layers[0].layout;
  assert.deepEqual(JSON.parse(data), expected);
  assert.equal(changes.length, 3);
  assert.equal(planLayer2(data).changes.length, 0);

  assert.throws(() => planLayer2(Buffer.from(JSON.stringify(before, null, 2))), /unchanged/);
  before.profiles[0].layers[0].layout.keymap[0][0] = 'KC_A';
  assert.throws(() => planLayer2(Buffer.from(JSON.stringify(before))), /Layer 1/);
});

test('layer2-keys: checks every read, writes in one message, and undo leaves no bytes over', async () => {
  const old = Buffer.from(JSON.stringify(sampleKeymap()));
  let stored = old;
  let write = (next) => next;
  let checksums = true;
  const sent = [];
  // Like firmware 0.7.0: a checksum only when asked for.
  const call = async (method, params) => {
    sent.push(method);
    if (method === 'fs.list') {
      return [{ name: 'keymap.json', size: stored.length, dir: false, ...(checksums && params?.checksum && { checksum: createHash('sha1').update(stored).digest('hex') }) }];
    }
    if (method === 'fs.readbin') return { data: stored.subarray(params.offset, params.offset + params.len).toString('base64') };
    assert.equal(method, 'fs.write');
    stored = write(Buffer.from(params.data));
  };
  const { data } = planLayer2(await readKeymap(call));
  assert.ok(data.length > old.length);
  await writeKeymap(call, data);
  assert.deepEqual(stored, data);
  assert.equal(sent.filter((m) => m === 'fs.write').length, 1);

  // Undo: the old file is shorter. A device that keeps the tail of the longer one is caught.
  write = (next) => Buffer.concat([next, stored.subarray(next.length)]);
  await assert.rejects(writeKeymap(call, old), /does not hold/);
  write = (next) => next;
  await writeKeymap(call, old);
  assert.deepEqual(stored, old);

  // A lost answer is not a failed write; a refused write is, and the old file is still there.
  write = (next) => { stored = next; throw new Error('no answer'); };
  await writeKeymap(call, data);
  write = () => { throw new Error('too long'); };
  await assert.rejects(writeKeymap(call, old), /too long.*It holds/);
  assert.deepEqual(stored, data);

  await assert.rejects(writeKeymap(call, Buffer.from('{"name":"a/b"}')), /Nothing was written/);
  checksums = false;
  await assert.rejects(readKeymap(call), /no checksum/);
});
