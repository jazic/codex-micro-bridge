import dgram from 'node:dgram';
import net from 'node:net';
import { createServer } from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, watch, writeFileSync, watchFile } from 'node:fs';
import { basename, dirname, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyHookPayload } from '../../scripts/hook-bridge.mjs';
import {
  ACTION_CATALOG,
  DATA_DIR,
  DEFAULT_KEY_BINDINGS,
  DEFAULT_MADE90_MAP,
  HOOK_STATE_PATH,
  NODE_PATH_FILE,
  RUNTIME_PATH,
  defaultConfig,
  loadConfig,
  patchConfig,
  saveConfig,
} from './config.mjs';
import {
  buildRgbCfgRequest,
  buildThStatusRequest,
  createAmbientTargetPicker,
  paletteForPreset,
  parseDeviceRpcMessage,
  pickAmbientTargetSlot,
  styleForPhase,
} from './protocol.mjs';
import { ActionExecutor } from './actions.mjs';
import { createOwnerCoordinator } from './owner.mjs';
import { createTopBarPin } from './cdp-pin.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = dirname(dirname(__dirname));
const NATIVE_BIN = join(
  PLUGIN_ROOT,
  'native',
  process.platform === 'win32' ? 'codex-micro-hid.exe' : 'codex-micro-hid'
);
const IS_STANDALONE = process.argv.includes('--standalone');

const PLUGIN_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(PLUGIN_ROOT, 'plugin.json'), 'utf8')).version || '0.2.1';
  } catch {
    return '0.2.1';
  }
})();
const GITHUB_REPO = 'jazic/codex-micro-bridge';

function compareSemver(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

async function checkGithubUpdate() {
  try {
    const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `codex-micro-bridge/${PLUGIN_VERSION}`,
      },
      signal: AbortSignal.timeout(6000),
    });
    if (res.status === 404) {
      return { ok: true, currentVersion: PLUGIN_VERSION, latestVersion: PLUGIN_VERSION, hasUpdate: false, releaseUrl: `https://github.com/${GITHUB_REPO}/releases` };
    }
    if (!res.ok) {
      return { ok: false, currentVersion: PLUGIN_VERSION, error: `HTTP ${res.status}` };
    }
    const data = await res.json();
    const latestVersion = String(data?.tag_name || data?.name || '').replace(/^v/i, '') || PLUGIN_VERSION;
    const releaseUrl = typeof data?.html_url === 'string' && data.html_url
      ? data.html_url
      : `https://github.com/${GITHUB_REPO}/releases`;
    return {
      ok: true,
      currentVersion: PLUGIN_VERSION,
      latestVersion,
      hasUpdate: compareSemver(latestVersion, PLUGIN_VERSION) > 0,
      releaseUrl,
    };
  } catch (err) {
    return { ok: false, currentVersion: PLUGIN_VERSION, error: err?.message || 'Check failed' };
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

let config = loadConfig();
let rpcSeq = 100;
let bridgeProc = null;
let bridgeRestartTimer = null;
let bridgeLineBuf = '';
let nativeConnected = false;
let nativeDevice = null;
let inputMonitoring = 'unknown';
let accessibilityTrusted = false;
let screenLocked = false;
let batteryPct = null;
let isCharging = false;
let firmwareVersion = null;
let liveKeymapSynced = false;
let codexModeActive = null;
let hardwareLayer = null;
let dimmed = false;
let lastActivityAt = Date.now();
let focusedSlotIndex = 0;
let pendingSwitch = { seq: 0, conversationId: null, at: 0 };
let lastKeyEvent = null;
const rpcLogs = [];
const conversationMeta = new Map(); // conversationId -> { title, runState, updatedAt }
const acknowledgedAt = new Map();   // conversationId -> timestamp when user dismissed green unread

function pushLog(dir, summary) {
  rpcLogs.unshift({
    at: Date.now(),
    dir,
    summary: typeof summary === 'string' ? summary : JSON.stringify(summary),
  });
  if (rpcLogs.length > 30) rpcLogs.length = 30;
}

function writeRuntimeMeta(extra = {}) {
  if (IS_STANDALONE) return;
  try {
    mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    if (!process.versions.electron && basename(process.execPath) === 'node') {
      writeFileSync(NODE_PATH_FILE, `${process.execPath}\n`, { mode: 0o600 });
    }
    writeFileSync(RUNTIME_PATH, JSON.stringify({
      pid: process.pid,
      updatedAt: Date.now(),
      ...extra,
    }, null, 2), { mode: 0o600 });
  } catch {}
}

function mapMade90CodexCode(typeByte, code, splitMicKey) {
  if (Number(typeByte) !== 0x84) return null;
  const c = Number(code);
  if (c >= 0x00 && c <= 0x05) return `agent_${c}`;
  switch (c) {
    case 0x06: return 'cmd_1';
    case 0x07: return 'cmd_2';
    case 0x08: return 'cmd_3';
    case 0x09: return 'cmd_4';
    case 0x0A: return splitMicKey ? 'mic_left' : 'mic_wide';
    case 0x0B: return splitMicKey ? 'mic_right' : 'mic_wide';
    case 0x0C: return 'cmd_agy';
    case 0x10: return 'stick_right';
    case 0x12: return 'stick_down';
    case 0x14: return 'stick_left';
    case 0x16: return 'stick_up';
    default: return null;
  }
}

function readHookState() {
  try {
    return JSON.parse(readFileSync(HOOK_STATE_PATH, 'utf8'));
  } catch {
    return { conversations: {} };
  }
}

function mapLsRunState(runState) {
  const s = String(runState || '').toUpperCase();
  if (s.includes('RUNNING')) return 'thinking';
  if (s.includes('CANCELLING') || s.includes('WAIT')) return 'awaiting';
  return 'idle';
}

const STALE_ALERT_MS = 15 * 60_000;
const STALE_RUNNING_MS = 20 * 60_000;
const ACTIVE_PHASE_HOLD_MS = 1000;
const displayedPhaseState = new Map(); // conversationId -> { phase, since }
let phaseHoldTimer = null;

function schedulePhaseHoldRefresh(delayMs) {
  if (phaseHoldTimer) return;
  phaseHoldTimer = setTimeout(() => {
    phaseHoldTimer = null;
    syncHardwareLeds(false);
  }, Math.max(20, delayMs));
  phaseHoldTimer.unref?.();
}

function buildMergedConversationMap() {
  const hook = readHookState();
  const hookConvs = hook?.conversations && typeof hook.conversations === 'object' ? hook.conversations : {};
  const merged = new Map();
  const now = Date.now();
  let minHoldRemaining = 0;

  for (const [id, entry] of Object.entries(hookConvs)) {
    const ack = acknowledgedAt.get(id) ?? 0;
    const lastStopAt = entry.lastStopAt ?? 0;
    const meta = conversationMeta.get(id);
    const updatedAt = Math.max(entry.updatedAt || 0, meta?.updatedAt || 0);
    const ageMs = now - (lastStopAt || entry.updatedAt || 0);
    const unread = Boolean(entry.unread) && lastStopAt > ack && ageMs < STALE_ALERT_MS;
    let phase = entry.phase || 'idle';
    if ((phase === 'done' || phase === 'error') && !unread) {
      phase = 'idle';
    } else if (
      (phase === 'thinking' || phase === 'tool') &&
      (now - (entry.updatedAt || 0)) >= STALE_RUNNING_MS &&
      mapLsRunState(meta?.runState) === 'idle'
    ) {
      phase = 'idle';
    }
    if (phase === 'thinking' || phase === 'tool') {
      const prev = displayedPhaseState.get(id);
      if (prev && (prev.phase === 'thinking' || prev.phase === 'tool') && prev.phase !== phase) {
        const remaining = ACTIVE_PHASE_HOLD_MS - (now - prev.since);
        if (remaining > 0) {
          phase = prev.phase;
          if (!minHoldRemaining || remaining < minHoldRemaining) {
            minHoldRemaining = remaining;
          }
        } else {
          displayedPhaseState.set(id, { phase, since: now });
        }
      } else if (!prev || prev.phase !== phase) {
        displayedPhaseState.set(id, { phase, since: now });
      }
    } else {
      displayedPhaseState.delete(id);
    }
    merged.set(id, {
      conversationId: id,
      title: meta?.title || entry.workspaceName || `Session ${id.slice(0, 6)}`,
      workspaceName: entry.workspaceName || '',
      phase,
      tool: entry.tool || null,
      unread,
      updatedAt,
    });
  }
  if (minHoldRemaining > 0) {
    schedulePhaseHoldRefresh(minHoldRemaining + 20);
  }

  for (const [id, meta] of conversationMeta.entries()) {
    if (!merged.has(id)) {
      merged.set(id, {
        conversationId: id,
        title: meta.title || `Session ${id.slice(0, 6)}`,
        workspaceName: '',
        phase: mapLsRunState(meta.runState),
        tool: null,
        unread: false,
        updatedAt: meta.updatedAt || 0,
      });
    }
  }
  return merged;
}

function getAvailableConversations() {
  const merged = buildMergedConversationMap();
  const list = Array.from(merged.values());
  list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return list.slice(0, 30).map((item) => {
    const st = styleForPhase(item.phase, config.ledSaturation);
    return {
      conversationId: item.conversationId,
      title: item.title,
      phase: item.phase,
      phaseLabel: st.label,
      updatedAt: item.updatedAt || 0,
    };
  });
}

function computeSlots() {
  const merged = buildMergedConversationMap();

  if (config.agentKeyMode === 'manual') {
    const pinned = Array.isArray(config.pinnedSlots) ? config.pinnedSlots : [];
    const slots = [];
    for (let i = 0; i < 6; i++) {
      const pinnedId = typeof pinned[i] === 'string' && pinned[i].trim() ? pinned[i].trim() : null;
      const item = pinnedId
        ? (merged.get(pinnedId) || {
            conversationId: pinnedId,
            title: `Session ${pinnedId.slice(0, 6)}`,
            workspaceName: '',
            phase: 'idle',
            tool: null,
            unread: false,
          })
        : null;
      const phase = item ? item.phase : 'unassigned';
      const st = styleForPhase(phase, config.ledSaturation);
      slots.push({
        slot: i,
        label: `A${i + 1}`,
        conversationId: item?.conversationId || null,
        title: item?.title || 'Unbound conversation',
        workspaceName: item?.workspaceName || '',
        phase,
        phaseLabel: st.label,
        colorHex: st.hex,
        tool: item?.tool || null,
        unread: Boolean(item?.unread),
        focused: i === focusedSlotIndex,
      });
    }
    return slots;
  }

  const list = Array.from(merged.values());
  const priorityScore = (item) => {
    if (config.agentKeyMode === 'active_first') {
      if (item.phase === 'awaiting' || item.phase === 'error') return 4;
      if (item.phase === 'thinking' || item.phase === 'tool') return 3;
      if (item.unread) return 2;
      return 1;
    }
    return 1;
  };

  list.sort((a, b) => {
    const diff = priorityScore(b) - priorityScore(a);
    if (diff !== 0) return diff;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });

  const slots = [];
  for (let i = 0; i < 6; i++) {
    const item = list[i] || null;
    const phase = item ? item.phase : 'unassigned';
    const st = styleForPhase(phase, config.ledSaturation);
    slots.push({
      slot: i,
      label: `A${i + 1}`,
      conversationId: item?.conversationId || null,
      title: item?.title || 'Unassigned conversation',
      workspaceName: item?.workspaceName || '',
      phase,
      phaseLabel: st.label,
      colorHex: st.hex,
      tool: item?.tool || null,
      unread: Boolean(item?.unread),
      focused: i === focusedSlotIndex,
    });
  }
  return slots;
}

function sendBridgeCommand(obj) {
  if (!bridgeProc || !bridgeProc.stdin || bridgeProc.stdin.destroyed) return false;
  try {
    bridgeProc.stdin.write(`${JSON.stringify(obj)}\n`);
    return true;
  } catch {
    return false;
  }
}

function sendRpc(rpcObj) {
  if (!nativeConnected) return false;
  if (rpcObj?.method !== 'v.oai.thstatus' && rpcObj?.method !== 'v.oai.rgbcfg') {
    pushLog('TX', rpcObj);
  }
  return sendBridgeCommand({ cmd: 'send_rpc', json: rpcObj });
}

let lastLedSignature = '';
const ambientPicker = createAmbientTargetPicker({ holdMs: 1400 });
let ambientHoldTimer = null;

function scheduleAmbientHoldRefresh(delayMs) {
  if (ambientHoldTimer) return;
  ambientHoldTimer = setTimeout(() => {
    ambientHoldTimer = null;
    syncHardwareLeds(false);
  }, Math.max(20, delayMs));
  ambientHoldTimer.unref?.();
}

function getEffectiveHiveMirrorSlot() {
  if (Number.isInteger(config.hiveMirrorSlot)) return config.hiveMirrorSlot;
  return config.mirrorAmbientToA1 === false ? -1 : 0;
}

function syncHardwareLeds(force = false) {
  const slots = computeSlots();
  const isLockedOff = Boolean(config.dimOnScreenLock && screenLocked);
  const idleMs = Date.now() - lastActivityAt;
  const autoDimMs = (config.autoDimMinutes || 0) * 60_000;
  const isAutoDimmed = autoDimMs > 0 && idleMs >= autoDimMs;
  const hasBusyOrUnread = slots.some((s) => ['thinking', 'tool', 'awaiting', 'done', 'error'].includes(s.phase));

  // Auto-wake on active AI state change unless screen is locked
  const nextDimmed = isLockedOff || (isAutoDimmed && !hasBusyOrUnread);
  if (hasBusyOrUnread && !isLockedOff) {
    lastActivityAt = Date.now();
  }
  dimmed = nextDimmed;

  const isMade90 = nativeDevice?.deviceKind === 'made90';
  const mirrorSlot = getEffectiveHiveMirrorSlot();
  const picked = ambientPicker.pick(slots, focusedSlotIndex, config.ambientSyncMode);
  const ambientTarget = picked.target;
  if (picked.holdRemainingMs > 0) {
    scheduleAmbientHoldRefresh(picked.holdRemainingMs + 20);
  }
  const sig = JSON.stringify({
    s: slots.map((x) => `${x.phase}:${x.conversationId ? 1 : 0}`),
    b: config.brightness,
    sat: config.ledSaturation,
    d: dimmed,
    amb: config.ambientSync,
    ambMode: config.ambientSyncMode,
    mirrorSlot,
    m90: isMade90,
    at: ambientTarget?.slot ?? -1,
    atp: ambientTarget?.phase ?? 'unassigned',
    fi: focusedSlotIndex,
  });

  if (!force && sig === lastLedSignature) return;
  if (!ownerCoord.isOwner()) {
    lastLedSignature = '';
    return;
  }
  lastLedSignature = sig;

  if (!nativeConnected) return;
  sendRpc(buildThStatusRequest(
    ++rpcSeq,
    slots,
    config.brightness,
    dimmed,
    focusedSlotIndex,
    config.ambientSync,
    isMade90,
    config.ledSaturation,
    {
      ambientTargetSlot: ambientTarget,
      mirrorTargetSlot: isMade90 ? mirrorSlot : -1,
    }
  ));
  sendRpc(buildRgbCfgRequest(++rpcSeq, ambientTarget, config.brightness, dimmed, config.ambientSync, isMade90, config.ledSaturation));
}

function markActivity() {
  const wasDimmed = dimmed;
  lastActivityAt = Date.now();
  if (wasDimmed) syncHardwareLeds(true);
}

let lastCodexPid = 0;

const ownerCoord = createOwnerCoordinator({
  selfId: 'agy',
  enabled: !IS_STANDALONE,
  onOwnershipChange: (isOwn) => {
    lastLedSignature = '';
    if (isOwn) {
      syncHardwareLeds(true);
    }
  },
});

const executor = new ActionExecutor(sendBridgeCommand, (slotIdx, _meta) => {
  const clamped = Math.max(0, Math.min(5, Number(slotIdx) || 0));
  focusedSlotIndex = clamped;
  const slots = computeSlots();
  const target = slots[clamped];
  if (target?.conversationId && target.unread) {
    acknowledgedAt.set(target.conversationId, Date.now());
  }
  if (target?.conversationId) {
    const targetCid = target.conversationId;
    if (config.slotSwitchAuxMode !== 'focus_only' && topBarPin) {
      void topBarPin.switchConversation(targetCid).then((res) => {
        pendingSwitch = {
          seq: pendingSwitch.seq + 1,
          conversationId: targetCid,
          at: Date.now(),
          handledByCdp: Boolean(res?.ok),
        };
      });
    } else {
      pendingSwitch = {
        seq: pendingSwitch.seq + 1,
        conversationId: targetCid,
        at: Date.now(),
        handledByCdp: false,
      };
    }
  }
  markActivity();
  syncHardwareLeds(true);
}, {
  focusOrca: () => {
    ownerCoord.handoverTo('orca', 'focus_orca');
    sendBridgeCommand({ cmd: 'activate_app', name: 'Orca' });
  },
  switchHost: () => {
    ownerCoord.handoverTo('orca', 'switch_host');
    sendBridgeCommand({ cmd: 'activate_app', name: 'Orca' });
  },
  focusCodex: () => {
    ownerCoord.handoverTo('codex', 'focus_codex', { codexPid: lastCodexPid });
    sendBridgeCommand({ cmd: 'activate_app', name: 'ChatGPT' });
  },
});

function handleHardwareMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'status') {
    nativeConnected = Boolean(msg.connected);
    if (msg.device) nativeDevice = msg.device;
    inputMonitoring = msg.inputMonitoring || inputMonitoring;
    accessibilityTrusted = Boolean(msg.accessibility);
    screenLocked = Boolean(msg.screenLocked);
    if (Number.isFinite(Number(msg.codexPid))) {
      lastCodexPid = Math.max(0, Number(msg.codexPid));
    }
    if (typeof msg.frontmostHost === 'string') {
      ownerCoord.handleFrontmostHost(msg.frontmostHost, { codexPid: lastCodexPid });
    }
    return;
  }
  if (msg.type === 'frontmost_changed') {
    if (Number.isFinite(Number(msg.codexPid))) {
      lastCodexPid = Math.max(0, Number(msg.codexPid));
    }
    ownerCoord.handleFrontmostHost(String(msg.host || ''), { codexPid: lastCodexPid });
    return;
  }
  if (msg.type === 'codex_terminated') {
    lastCodexPid = Number.isFinite(Number(msg.codexPid)) ? Math.max(0, Number(msg.codexPid)) : 0;
    ownerCoord.handleExternalTerminated('codex');
    return;
  }
  if (msg.type === 'device_connected') {
    nativeConnected = true;
    nativeDevice = msg.device || null;
    inputMonitoring = msg.inputMonitoring || inputMonitoring;
    pushLog('SYS', `Connected: ${nativeDevice?.product || 'Codex Micro'}`);
    requestDeviceStatus();
    if (ownerCoord.isOwner()) {
      syncHardwareLeds(true);
    }
    return;
  }
  if (msg.type === 'device_disconnected') {
    nativeConnected = false;
    nativeDevice = null;
    batteryPct = null;
    liveKeymapSynced = false;
    codexModeActive = null;
    hardwareLayer = null;
    pushLog('SYS', 'Disconnected');
    return;
  }
  if (msg.type === 'config_battery') {
    if (batteryPct === null && Number.isFinite(Number(msg.battery))) {
      batteryPct = Number(msg.battery);
    }
    return;
  }
  if (msg.type === 'made90_codex_mode') {
    if (typeof msg.codexMode === 'boolean') codexModeActive = msg.codexMode;
    return;
  }
  if (msg.type === 'made90_keymap') {
    if (typeof msg.codexMode === 'boolean') codexModeActive = msg.codexMode;
    if (Number.isFinite(Number(msg.activeLayer))) hardwareLayer = Number(msg.activeLayer);
    const entries = msg.entries && typeof msg.entries === 'object' ? msg.entries : {};
    const nextMap = { ...config.made90PhysicalMap, knob: 'dial_press', num_lock: 'mode_switch' };
    let updatedCount = 0;
    for (const [phys, entry] of Object.entries(entries)) {
      const logical = mapMade90CodexCode(entry?.typeByte, entry?.code, config.splitMicKey);
      if (logical) {
        nextMap[phys] = logical;
        updatedCount++;
      } else if (entry && Number.isFinite(Number(entry.typeByte))) {
        nextMap[phys] = 'none';
      }
    }
    liveKeymapSynced = true;
    const prevJson = JSON.stringify(config.made90PhysicalMap);
    const nextJson = JSON.stringify(nextMap);
    if (prevJson !== nextJson && !IS_STANDALONE) {
      config = patchConfig({ made90PhysicalMap: nextMap });
    } else {
      config = { ...config, made90PhysicalMap: nextMap };
    }
    pushLog('SYS', `Live 0xFF60 keymap synced (${updatedCount} Codex slots, layer=${hardwareLayer}, codex=${codexModeActive})`);
    return;
  }
  if (msg.type === 'device_error' || msg.type === 'manager_error') {
    inputMonitoring = msg.inputMonitoring || inputMonitoring;
    pushLog('ERR', msg);
    return;
  }
  if (msg.type === 'screen_lock') {
    screenLocked = Boolean(msg.locked);
    if (!screenLocked) lastActivityAt = Date.now();
    syncHardwareLeds(true);
    return;
  }
  if (msg.type === 'rpc_rx' && msg.json) {
    const json = msg.json;
    const isEcho = json.result && json.result.ok === 1 && !json.method;
    if (!isEcho) pushLog('RX', json);
    const parsed = parseDeviceRpcMessage(json, config.rawKeyAliases, config.splitMicKey);
    if (!parsed) return;

    if (parsed.kind === 'device_status') {
      if (parsed.battery !== null) batteryPct = parsed.battery;
      isCharging = parsed.isCharging;
      if (parsed.firmwareVersion) firmwareVersion = parsed.firmwareVersion;
      return;
    }

    if (parsed.kind === 'dial_rotate') {
      if (!ownerCoord.isOwner()) return;
      markActivity();
      lastKeyEvent = { logicalKey: parsed.logicalKey, rawKey: parsed.rawKey, at: Date.now() };
      const execRes = executor.executeDialRotate(parsed.delta, config, { focusedSlotIndex });
      pushLog('KEY', { rawKey: parsed.rawKey, logicalKey: parsed.logicalKey, result: execRes });
      return;
    }

    if (parsed.kind === 'key_press' || parsed.kind === 'stick_dir') {
      if (!ownerCoord.isOwner()) return;
      markActivity();
      const logicalKey = parsed.logicalKey || null;
      lastKeyEvent = { logicalKey, rawKey: parsed.rawKey, at: Date.now() };
      if (!logicalKey) {
        pushLog('KEY', { rawKey: parsed.rawKey, logicalKey: null, unmapped: true });
      } else if (config.keyBindings[logicalKey]) {
        const execRes = executor.executeBinding(config.keyBindings[logicalKey], {
          singlePressFocus: config.singlePressFocus,
          slashSubmitMode: config.slashSubmitMode,
          focusedSlotIndex,
        });
        pushLog('KEY', { rawKey: parsed.rawKey, logicalKey, result: execRes });
      } else {
        pushLog('KEY', { rawKey: parsed.rawKey, logicalKey, result: { executed: false, reason: 'no_binding' } });
      }
      return;
    }
    return;
  }
  if (msg.type === 'raw_rx' || msg.type === 'text_rx') {
    pushLog('RAW', msg);
  }
}

function requestDeviceStatus() {
  if (!nativeConnected) return;
  sendRpc({ id: ++rpcSeq, method: 'device.status' });
}

function startNativeBridge() {
  if (!existsSync(NATIVE_BIN)) {
    pushLog('ERR', 'Native binary missing: native/codex-micro-hid');
    return;
  }
  bridgeLineBuf = '';
  bridgeProc = spawn(NATIVE_BIN, [], { stdio: ['pipe', 'pipe', 'pipe'] });
  bridgeProc.stdout.on('data', (chunk) => {
    bridgeLineBuf += chunk.toString('utf8');
    let nl;
    while ((nl = bridgeLineBuf.indexOf('\n')) !== -1) {
      const line = bridgeLineBuf.slice(0, nl).trim();
      bridgeLineBuf = bridgeLineBuf.slice(nl + 1);
      if (!line) continue;
      try {
        handleHardwareMessage(JSON.parse(line));
      } catch {}
    }
  });
  bridgeProc.stderr.on('data', (chunk) => {
    const s = chunk.toString('utf8').trim();
    if (s) pushLog('ERR', s);
  });
  bridgeProc.on('exit', (code) => {
    nativeConnected = false;
    bridgeProc = null;
    pushLog('SYS', `HID helper exited (${code})`);
    clearTimeout(bridgeRestartTimer);
    bridgeRestartTimer = setTimeout(startNativeBridge, 2500);
    bridgeRestartTimer.unref?.();
  });
}

async function pollConversations() {
  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddr || !csrf) return;
  try {
    const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/ListConversations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify({ pageSize: 30 }),
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return;
    const data = await res.json();
    const convs = data?.conversations || data?.items || [];
    for (const c of convs) {
      const id = c.conversationId || c.id;
      if (!id) continue;
      const rawTime = c.state?.updateTime || c.updateTime || c.metadata?.createTime;
      const updatedMs = rawTime ? Date.parse(rawTime) : Date.now();
      conversationMeta.set(id, {
        title: c.annotations?.title || c.state?.summary || c.title || c.summary || c.workspaceName || `Session ${id.slice(0, 6)}`,
        runState: c.state?.runState || '',
        updatedAt: Number.isFinite(updatedMs) ? updatedMs : Date.now(),
      });
    }
    syncHardwareLeds(false);
  } catch {}
}

function getEffectiveLayoutView() {
  if (config.layoutView === 'made90' || config.layoutView === 'codex_micro') {
    return config.layoutView;
  }
  return nativeDevice?.deviceKind === 'codex_micro' ? 'codex_micro' : 'made90';
}

function snapshotState() {
  const slots = computeSlots();
  const ambientTarget = pickAmbientTargetSlot(slots, focusedSlotIndex, config.ambientSyncMode);
  const ownerStatus = ownerCoord.getStatus();
  return {
    pluginVersion: PLUGIN_VERSION,
    connected: nativeConnected,
    device: nativeDevice,
    effectiveLayoutView: getEffectiveLayoutView(),
    battery: batteryPct,
    isCharging,
    firmwareVersion,
    liveKeymapSynced,
    codexModeActive,
    hardwareLayer,
    inputMonitoring,
    accessibilityTrusted,
    screenLocked,
    dimmed,
    ...ownerStatus,
    focusedSlotIndex,
    pendingSwitch,
    slots,
    ambientTarget: ambientTarget
      ? (() => {
          const mirrorSlot = getEffectiveHiveMirrorSlot();
          const mirroredToSlot = (
            config.ambientSync &&
            nativeDevice?.deviceKind === 'made90' &&
            mirrorSlot >= 0 &&
            ambientTarget.slot !== mirrorSlot
          ) ? mirrorSlot : null;
          return {
            slot: ambientTarget.slot,
            label: ambientTarget.label,
            title: ambientTarget.title,
            phase: ambientTarget.phase,
            phaseLabel: ambientTarget.phaseLabel,
            colorHex: ambientTarget.colorHex,
            mirroredToSlot,
            mirroredToA1: mirroredToSlot === 0,
          };
        })()
      : null,
    availableConversations: getAvailableConversations(),
    config,
    actionCatalog: ACTION_CATALOG,
    phasePalette: paletteForPreset(config.ledSaturation),
    lastKeyEvent,
    rpcLogs: rpcLogs.slice(0, 20),
  };
}

const staticCache = new Map();
function staticResponse(filename) {
  let cached = staticCache.get(filename);
  if (!cached) {
    const full = join(__dirname, filename);
    const content = readFileSync(full);
    const contentType = MIME[extname(filename)] || 'application/octet-stream';
    cached = { contentType, body: content };
    staticCache.set(filename, cached);
  }
  return cached;
}

function registerRoutes(registerPage, registerApi) {
  registerPage('/', () => staticResponse('index.html'));
  registerApi('/styles.css', () => staticResponse('styles.css'), 'GET');
  registerApi('/app.js', () => staticResponse('app.js'), 'GET');
  registerApi('/api/state', () => snapshotState(), 'GET');
  registerApi('/api/update/check', () => checkGithubUpdate(), 'GET');

  registerApi('/api/config', (data) => {
    const patch = {};
    for (const k of [
      'layoutView',
      'brightness',
      'ledSaturation',
      'autoDimMinutes',
      'dimOnScreenLock',
      'agentKeyMode',
      'pinnedSlots',
      'dialMode',
      'slashSubmitMode',
      'splitMicKey',
      'singlePressFocus',
      'slotSwitchAuxMode',
      'ambientSync',
      'ambientSyncMode',
      'mirrorAmbientToA1',
      'hiveMirrorSlot',
      'pinTopBar',
    ]) {
      if (k in (data || {})) patch[k] = data[k];
    }
    const latest = loadConfig();
    const mergedPinned = 'pinnedSlots' in patch ? patch.pinnedSlots : latest.pinnedSlots;
    if (
      data?.agentKeyMode === 'manual' &&
      !('pinnedSlots' in (data || {})) &&
      !(Array.isArray(mergedPinned) && mergedPinned.some(Boolean))
    ) {
      patch.pinnedSlots = computeSlots().map((s) => s.conversationId || null);
    }
    config = patchConfig(patch);
    if ('pinTopBar' in patch) {
      if (config.pinTopBar !== false) topBarPin?.start();
      else void topBarPin?.unmount();
    }
    markActivity();
    syncHardwareLeds(true);
    return snapshotState();
  }, 'POST');

  registerApi('/api/binding', (data) => {
    const patch = {};
    if (data?.logicalKey && data?.binding) {
      patch.keyBindings = { [data.logicalKey]: data.binding };
    }
    if (data?.physicalKey && data?.logicalTarget) {
      patch.made90PhysicalMap = { [data.physicalKey]: String(data.logicalTarget) };
    }
    if (data?.rawKeyAlias && data?.logicalTarget) {
      patch.rawKeyAliases = { [String(data.rawKeyAlias).toUpperCase()]: String(data.logicalTarget) };
    }
    config = patchConfig(patch);
    return snapshotState();
  }, 'POST');

  registerApi('/api/reset-layout', () => {
    config = patchConfig(
      {
        keyBindings: structuredClone(DEFAULT_KEY_BINDINGS),
        made90PhysicalMap: structuredClone(DEFAULT_MADE90_MAP),
        rawKeyAliases: {},
      },
      { replaceMaps: true }
    );
    return snapshotState();
  }, 'POST');

  registerApi('/api/test-led', () => {
    markActivity();
    if (!nativeConnected) {
      return { ok: false, error: 'device_not_connected', state: snapshotState() };
    }
    const pal = paletteForPreset(config.ledSaturation);
    const testColors = [
      pal.thinking.colorInt,
      pal.tool.colorInt,
      pal.done.colorInt,
      pal.awaiting.colorInt,
      pal.error.colorInt,
      pal.idle.colorInt,
    ];
    sendRpc({
      id: ++rpcSeq,
      method: 'v.oai.thstatus',
      params: testColors.map((c, id) => ({ id, c, b: 1.0, e: 1, s: 0.5, sk: 0, sa: 0 })),
    });
    sendRpc({
      id: ++rpcSeq,
      method: 'v.oai.rgbcfg',
      params: {
        keys: { e: 1, b: 0.9, s: 0.5, m: 1, c: 0xFFFFFF },
        ambient: { e: 4, b: 1.0, s: 0.65, m: 1, c: config.ledSaturation === 'soft' ? 0x38BDF8 : 0x00E5FF },
      },
    });
    setTimeout(() => syncHardwareLeds(true), 3000);
    return { ok: true, state: snapshotState() };
  }, 'POST');

  registerApi('/api/refresh', () => {
    requestDeviceStatus();
    sendBridgeCommand({ cmd: 'read_made90_keymap' });
    syncHardwareLeds(true);
    return snapshotState();
  }, 'POST');

  registerApi('/api/open-privacy', () => {
    if (process.platform === 'darwin') {
      execFile('/usr/bin/open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent']);
    }
    return { ok: true };
  }, 'POST');

  registerApi('/api/simulate-key', (data) => {
    const key = data?.logicalKey;
    if (key && config.keyBindings[key]) {
      const result = executor.executeBinding(config.keyBindings[key], {
        singlePressFocus: config.singlePressFocus,
        slashSubmitMode: config.slashSubmitMode,
        focusedSlotIndex,
      });
      return { ok: true, result, state: snapshotState() };
    }
    return { ok: false, state: snapshotState() };
  }, 'POST');
}

async function bootServer() {
  if (IS_STANDALONE) {
    const portArg = Number(process.argv[process.argv.indexOf('--port') + 1] || 0);
    const pages = new Map();
    const apis = new Map();
    registerRoutes(
      (p, fn) => pages.set(p, fn),
      (p, fn, m = 'POST') => {
        if (!apis.has(p)) apis.set(p, new Map());
        apis.get(p).set(m.toUpperCase(), fn);
      }
    );
    pages.set('/preload.js', () => ({ contentType: MIME['.js'], body: '' }));
    const srv = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && pages.has(url.pathname)) {
        const out = await pages.get(url.pathname)();
        res.writeHead(200, { 'Content-Type': out.contentType });
        res.end(out.body);
        return;
      }
      if (apis.has(url.pathname) && apis.get(url.pathname).has(req.method)) {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', async () => {
          try {
            const payload = body ? JSON.parse(body) : {};
            const out = await apis.get(url.pathname).get(req.method)(payload);
            if (out?.contentType && out?.body !== undefined) {
              res.writeHead(200, { 'Content-Type': out.contentType });
              res.end(out.body);
            } else {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(out));
            }
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
    await new Promise((resolve) => srv.listen(portArg, '127.0.0.1', resolve));
    const addr = srv.address();
    console.log(JSON.stringify({ standalonePort: addr.port }));
    return;
  }

  const { SidecarApp, Response } = await import('sidecar_sdk');
  const app = new SidecarApp();
  const wrapStatic = (resObj) => new Response(resObj.body, {
    contentType: resObj.contentType,
    headers: { 'Cache-Control': 'no-store' },
  });
  registerRoutes(
    (p, fn) => app.page(p, async () => wrapStatic(await fn())),
    (p, fn, m = 'POST') => app.api(p, async (data) => {
      const out = await fn(data);
      if (out?.contentType && out?.body !== undefined) return wrapStatic(out);
      return out;
    }, m)
  );
  await app.run();
}

function startUdpNotifier() {
  const sock = dgram.createSocket('udp4');
  sock.on('message', () => {
    markActivity();
    syncHardwareLeds(false);
  });
  sock.bind(0, '127.0.0.1', () => {
    const addr = sock.address();
    writeRuntimeMeta({ udpPort: addr.port });
  });
  sock.unref?.();
}

function startHookSocketServer() {
  if (IS_STANDALONE) return;
  const isWin = process.platform === 'win32';
  const sockPath = join(DATA_DIR, 'hook.sock');
  try {
    mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    if (!isWin) unlinkSync(sockPath);
  } catch {}

  const srv = net.createServer((socket) => {
    const chunks = [];
    let total = 0;
    let overflow = false;
    socket.on('data', (chunk) => {
      total += chunk.length;
      if (total > 2 * 1024 * 1024) {
        overflow = true;
        return;
      }
      chunks.push(chunk);
    });
    socket.on('end', () => {
      try {
        if (!overflow) {
          const raw = Buffer.concat(chunks).toString('utf8').trim();
          if (raw) {
            const payload = JSON.parse(raw);
            const res = applyHookPayload(payload);
            if (res.updated) {
              markActivity();
              syncHardwareLeds(false);
            }
          }
        }
      } catch {}
      socket.end();
    });
    socket.on('error', () => {});
  });

  srv.on('error', () => {});
  if (isWin) {
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr && typeof addr === 'object') {
        writeRuntimeMeta({ hookTcpPort: addr.port });
      }
    });
  } else {
    srv.listen(sockPath, () => {
      try {
        chmodSync(sockPath, 0o600);
      } catch {}
    });
  }
  srv.unref?.();

  const cleanup = () => {
    topBarPin?.stop();
    ownerCoord.unregister();
    try { srv.close(); } catch {}
    if (!isWin) {
      try { unlinkSync(sockPath); } catch {}
    }
    process.exit(0);
  };
  process.once('SIGINT', cleanup);
  process.once('SIGTERM', cleanup);
}

const topBarPin = IS_STANDALONE
  ? null
  : createTopBarPin({
      port: process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.SIDECAR_WEB_PORT,
      token: process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || process.env.ANTIGRAVITY_SIDECAR_WEB_UI_TOKEN || process.env.SIDECAR_UI_TOKEN || '',
    });

await bootServer();
ownerCoord.register();
startUdpNotifier();
startHookSocketServer();
startNativeBridge();
if (config.pinTopBar !== false) {
  topBarPin?.start();
}
if (ownerCoord.isOwner()) {
  syncHardwareLeds(true);
}

function watchHookStateFile() {
  const onHookChange = () => {
    markActivity();
    syncHardwareLeds(false);
  };
  try {
    mkdirSync(dirname(HOOK_STATE_PATH), { recursive: true, mode: 0o700 });
    const targetName = basename(HOOK_STATE_PATH);
    const watcher = watch(dirname(HOOK_STATE_PATH), { persistent: false }, (_eventType, filename) => {
      if (!filename || String(filename) === targetName) {
        onHookChange();
      }
    });
    watcher.unref?.();
    return;
  } catch {}
  watchFile(HOOK_STATE_PATH, { interval: 2000, persistent: false }, onHookChange);
}
watchHookStateFile();
setInterval(() => requestDeviceStatus(), 60_000).unref();
setInterval(() => pollConversations(), 5_000).unref();
setInterval(() => syncHardwareLeds(false), 10_000).unref();
void pollConversations();
