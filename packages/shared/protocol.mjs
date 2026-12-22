// Shared source of truth: packages/shared/protocol.mjs. Synced to
// packages/agy/sidecars/codex_micro/protocol.mjs and packages/orca/src/device-protocol.mjs.
// @author zhongzhaorui
// Codex Micro & MelGeek MADE90 (Codex Mode) 0xFF00 JSON-RPC protocol helpers.

export const LED_EFFECT = {
  OFF: 0,
  SOLID: 1,
  SNAKE: 2,
  RAINBOW: 3,
  BREATH: 4,
  GRADIENT: 5,
  SHALLOW_BREATH: 6,
};

// Open tasks of a bot (Orca bot keys only). Solid, so a pulse can mean "chat is working".
const BOT_TASK_STYLES = {
  bot_needs_you:   { hex: '#FF5500', colorInt: 0xFF5500, brightnessMul: 1.0, effect: LED_EFFECT.SOLID, speed: 0.65, label: 'Needs you' },
  bot_in_progress: { hex: '#0044FF', colorInt: 0x0044FF, brightnessMul: 1.0, effect: LED_EFFECT.SOLID, speed: 0.65, label: 'In progress' },
  bot_waiting:     { hex: '#D1D5DB', colorInt: 0xFFFFFF, brightnessMul: 0.3, effect: LED_EFFECT.SOLID, speed: 0.65, label: 'Waiting' },
  bot_none:        { hex: '#1F2937', colorInt: 0xFFFFFF, brightnessMul: 0.0, effect: LED_EFFECT.OFF, speed: 0.65, label: 'No tasks' },
  bot_unknown:     { hex: '#9900FF', colorInt: 0x9900FF, brightnessMul: 0.3, effect: LED_EFFECT.SOLID, speed: 0.65, label: 'Unknown' },
};

export const LED_PALETTES = {
  high: {
    unassigned: { hex: '#1F2937', colorInt: 0x000000, brightnessMul: 0.0, effect: LED_EFFECT.OFF, speed: 0.5, label: 'Unassigned' },
    idle:       { hex: '#FFFFFF', colorInt: 0xFFFFFF, brightnessMul: 0.4, effect: LED_EFFECT.SOLID, speed: 0.5, label: 'Idle' },
    thinking:   { hex: '#0044FF', colorInt: 0x0044FF, brightnessMul: 1.0, effect: LED_EFFECT.BREATH, speed: 0.65, label: 'Thinking' },
    tool:       { hex: '#9900FF', colorInt: 0x9900FF, brightnessMul: 1.0, effect: LED_EFFECT.BREATH, speed: 0.85, label: 'Tool' },
    awaiting:   { hex: '#FF5500', colorInt: 0xFF5500, brightnessMul: 1.0, effect: LED_EFFECT.BREATH, speed: 0.9, label: 'Waiting' },
    done:       { hex: '#00FF33', colorInt: 0x00FF33, brightnessMul: 1.0, effect: LED_EFFECT.SOLID, speed: 0.5, label: 'Done' },
    error:      { hex: '#FF0011', colorInt: 0xFF0011, brightnessMul: 1.0, effect: LED_EFFECT.BREATH, speed: 1.0, label: 'Error' },
    ...BOT_TASK_STYLES,
  },
  soft: {
    unassigned: { hex: '#1F2937', colorInt: 0x000000, brightnessMul: 0.0, effect: LED_EFFECT.OFF, speed: 0.5, label: 'Unassigned' },
    idle:       { hex: '#F3F4F6', colorInt: 0xFFFFFF, brightnessMul: 0.45, effect: LED_EFFECT.SOLID, speed: 0.5, label: 'Idle' },
    thinking:   { hex: '#3B82F6', colorInt: 0x3B82F6, brightnessMul: 0.95, effect: LED_EFFECT.BREATH, speed: 0.65, label: 'Thinking' },
    tool:       { hex: '#8B5CF6', colorInt: 0x8B5CF6, brightnessMul: 0.95, effect: LED_EFFECT.BREATH, speed: 0.85, label: 'Tool' },
    awaiting:   { hex: '#F59E0B', colorInt: 0xF59E0B, brightnessMul: 1.0, effect: LED_EFFECT.BREATH, speed: 0.9, label: 'Waiting' },
    done:       { hex: '#22C55E', colorInt: 0x22C55E, brightnessMul: 0.9, effect: LED_EFFECT.SOLID, speed: 0.5, label: 'Done' },
    error:      { hex: '#EF4444', colorInt: 0xEF4444, brightnessMul: 1.0, effect: LED_EFFECT.BREATH, speed: 1.0, label: 'Error' },
    ...BOT_TASK_STYLES,
    bot_needs_you:   { ...BOT_TASK_STYLES.bot_needs_you, hex: '#F59E0B', colorInt: 0xF59E0B },
    bot_in_progress: { ...BOT_TASK_STYLES.bot_in_progress, hex: '#3B82F6', colorInt: 0x3B82F6 },
    bot_unknown:     { ...BOT_TASK_STYLES.bot_unknown, hex: '#8B5CF6', colorInt: 0x8B5CF6 },
  },
};

export const PHASE_LED_STYLE = LED_PALETTES.high;

export function paletteForPreset(preset = 'high') {
  return LED_PALETTES[preset] ?? LED_PALETTES.high;
}

export function styleForPhase(phase, preset = 'high') {
  const pal = paletteForPreset(preset);
  return pal[phase] ?? pal.unassigned;
}

export function scaleRgbColor(colorInt, factor) {
  const f = Math.max(0, Math.min(1, Number(factor ?? 1)));
  if (f <= 0) return 0;
  const r = Math.min(255, Math.round(((colorInt >> 16) & 0xFF) * f));
  const g = Math.min(255, Math.round(((colorInt >> 8) & 0xFF) * f));
  const b = Math.min(255, Math.round((colorInt & 0xFF) * f));
  return (r << 16) | (g << 8) | b;
}

const AMBIENT_PRIORITY = {
  error: 5,
  awaiting: 4,
  tool: 3,
  thinking: 2,
  done: 1,
  idle: 0,
  unassigned: -1,
};

function hasSlotTarget(slot) {
  return Boolean(slot?.conversationId || slot?.agentId);
}

function slotTargetId(slot) {
  return slot?.conversationId || slot?.agentId || '';
}

function ambientRank(slot) {
  if (!hasSlotTarget(slot)) return -1;
  return Math.max(AMBIENT_PRIORITY[slot.phase] ?? 0, slot.unread ? 1 : 0);
}

export function pickAmbientTargetSlot(slots, focusedSlotIndex = 0, mode = 'smart_all') {
  const list = Array.isArray(slots) ? slots : [];
  const fixedMatch = typeof mode === 'string' && mode.match(/^slot_([0-5])$/);
  if (fixedMatch) {
    return list[Number(fixedMatch[1])] || list[0] || null;
  }
  const focused = list[focusedSlotIndex] || list[0] || null;
  if (mode === 'focused') {
    return focused;
  }
  let best = null;
  let bestRank = 0;
  for (let i = 0; i < list.length; i++) {
    const slot = list[i];
    if (!hasSlotTarget(slot)) continue;
    const rank = ambientRank(slot);
    if (rank <= 0) continue;
    if (rank > bestRank || (rank === bestRank && i === focusedSlotIndex)) {
      bestRank = rank;
      best = slot;
    }
  }
  return best || focused;
}

export function createAmbientTargetPicker({ holdMs = 1400 } = {}) {
  let lastSlotIdx = -1;
  let lastTargetId = '';
  let switchedAt = 0;

  return {
    pick(slots, focusedSlotIndex = 0, mode = 'smart_all', now = Date.now()) {
      const candidate = pickAmbientTargetSlot(slots, focusedSlotIndex, mode);
      if (mode !== 'smart_all' || !candidate) {
        lastSlotIdx = candidate?.slot ?? -1;
        lastTargetId = slotTargetId(candidate);
        switchedAt = now;
        return { target: candidate, holdRemainingMs: 0 };
      }

      const list = Array.isArray(slots) ? slots : [];
      const prevSlot = lastTargetId
        ? list.find((s) => slotTargetId(s) === lastTargetId)
        : (lastSlotIdx >= 0 ? list[lastSlotIdx] : null);
      const prevRank = ambientRank(prevSlot);
      const candRank = ambientRank(candidate);
      const sameTarget = Boolean(prevSlot && slotTargetId(prevSlot) === slotTargetId(candidate) && prevSlot.slot === candidate.slot);

      if (prevSlot && prevRank > 0 && !sameTarget) {
        const isUrgentPreempt = candRank >= AMBIENT_PRIORITY.awaiting && candRank > prevRank;
        const elapsed = now - switchedAt;
        if (!isUrgentPreempt && elapsed < holdMs) {
          return { target: prevSlot, holdRemainingMs: holdMs - elapsed };
        }
      }

      if (!sameTarget || !switchedAt) {
        lastSlotIdx = candidate.slot ?? -1;
        lastTargetId = slotTargetId(candidate);
        switchedAt = now;
      }
      return { target: candidate, holdRemainingMs: 0 };
    },
    reset() {
      lastSlotIdx = -1;
      lastTargetId = '';
      switchedAt = 0;
    },
  };
}

export function buildThStatusRequest(
  rpcId,
  slots,
  brightnessPct,
  dimmed,
  focusedSlotIndex = 0,
  ambientSync = false,
  scaleColorByBrightness = false,
  saturation = 'high',
  options = {}
) {
  const { ambientTargetSlot = null, mirrorAmbientToA1 = false, mirrorTargetSlot = null } = options || {};
  const ambientSlotIdx = Number.isInteger(ambientTargetSlot?.slot) ? ambientTargetSlot.slot : focusedSlotIndex;
  const mirrorSlot = Number.isInteger(mirrorTargetSlot)
    ? mirrorTargetSlot
    : (mirrorAmbientToA1 ? 0 : -1);
  const mirroring = Boolean(
    ambientSync &&
    mirrorSlot >= 0 &&
    mirrorSlot <= 5 &&
    hasSlotTarget(ambientTargetSlot) &&
    ambientTargetSlot.slot !== mirrorSlot
  );
  const saSlotIdx = mirroring ? mirrorSlot : ambientSlotIdx;
  const master = dimmed ? 0 : Math.max(0, Math.min(1, Number(brightnessPct ?? 100) / 100));
  const params = [];
  for (let i = 0; i < 6; i++) {
    const slot = slots[i];
    const sourceSlot = (i === mirrorSlot && mirroring)
      ? ambientTargetSlot
      : slot;
    if (!hasSlotTarget(sourceSlot)) {
      params.push({
        id: i,
        c: 0,
        b: 0,
        e: LED_EFFECT.OFF,
        s: 0.5,
        sk: 0,
        sa: 0,
      });
      continue;
    }
    if (dimmed || master <= 0) {
      params.push({
        id: i,
        c: 0,
        b: 0,
        e: scaleColorByBrightness ? LED_EFFECT.SOLID : LED_EFFECT.OFF,
        s: 0.5,
        sk: 0,
        sa: 0,
      });
      continue;
    }
    const phase = sourceSlot.phase || 'idle';
    const st = styleForPhase(phase, saturation);
    // A working bot without tasks still needs some light to pulse.
    const b = Number((master * (st.brightnessMul || (sourceSlot.working ? 0.3 : 0))).toFixed(2));
    const c = scaleColorByBrightness ? scaleRgbColor(st.colorInt, b) : (b > 0 ? st.colorInt : 0);
    params.push({
      id: i,
      c,
      b,
      e: b > 0 ? (sourceSlot.working ? LED_EFFECT.BREATH : st.effect) : (scaleColorByBrightness ? LED_EFFECT.SOLID : LED_EFFECT.OFF),
      s: st.speed,
      sk: 0,
      sa: (ambientSync && i === saSlotIdx) ? 1 : 0,
    });
  }
  return {
    id: rpcId,
    method: 'v.oai.thstatus',
    params,
  };
}

export function buildRgbCfgRequest(
  rpcId,
  focusedSlot,
  brightnessPct,
  dimmed,
  ambientSync,
  scaleColorByBrightness = false,
  saturation = 'high'
) {
  const master = dimmed ? 0 : Math.max(0, Math.min(1, Number(brightnessPct ?? 100) / 100));
  const offEffect = scaleColorByBrightness ? LED_EFFECT.SOLID : LED_EFFECT.OFF;
  if (dimmed || master <= 0) {
    return {
      id: rpcId,
      method: 'v.oai.rgbcfg',
      params: {
        keys: { e: offEffect, b: 0, s: 0.5, m: 1, c: 0 },
        ambient: { e: offEffect, b: 0, s: 0.5, m: 1, c: 0 },
      },
    };
  }
  const phase = hasSlotTarget(focusedSlot) ? (focusedSlot.phase || 'idle') : 'idle';
  const st = styleForPhase(phase, saturation);
  const ambientColorRaw = ambientSync ? st.colorInt : 0xFFFFFF;
  const ambientBright = ambientSync
    ? Number((master * (phase === 'idle' ? 0.35 : phase.startsWith('bot_') ? st.brightnessMul : 1.0)).toFixed(2))
    : Number((master * 0.35).toFixed(2));
  const ambientEffect = ambientSync && (phase === 'thinking' || phase === 'tool' || phase === 'awaiting' || phase === 'error')
    ? LED_EFFECT.BREATH
    : LED_EFFECT.SOLID;
  const keyBright = Number((master * 0.45).toFixed(2));
  const keyColor = scaleColorByBrightness ? scaleRgbColor(0xEAEAEA, keyBright) : (keyBright > 0 ? 0xEAEAEA : 0);
  const ambientColor = scaleColorByBrightness ? scaleRgbColor(ambientColorRaw, ambientBright) : (ambientBright > 0 ? ambientColorRaw : 0);
  return {
    id: rpcId,
    method: 'v.oai.rgbcfg',
    params: {
      keys: {
        e: keyBright > 0 ? LED_EFFECT.SOLID : offEffect,
        b: keyBright,
        s: 0.5,
        m: 1,
        c: keyColor,
      },
      ambient: {
        e: ambientBright > 0 ? ambientEffect : offEffect,
        b: ambientBright,
        s: st.speed,
        m: 1,
        c: ambientColor,
      },
    },
  };
}

const KNOWN_KEY_TOKEN_MAP = {
  AG00: 'agent_0', AG0: 'agent_0', AGENT_0: 'agent_0', AGENT0: 'agent_0', AGENT_1: 'agent_0', A1: 'agent_0',
  AG01: 'agent_1', AG1: 'agent_1', AGENT_2: 'agent_1', A2: 'agent_1',
  AG02: 'agent_2', AG2: 'agent_2', AGENT_3: 'agent_2', A3: 'agent_2',
  AG03: 'agent_3', AG3: 'agent_3', AGENT_4: 'agent_3', A4: 'agent_3',
  AG04: 'agent_4', AG4: 'agent_4', AGENT_5: 'agent_4', A5: 'agent_4',
  AG05: 'agent_5', AG5: 'agent_5', AGENT_6: 'agent_5', A6: 'agent_5',

  D: 'dial_press',
  ENC: 'dial_press',
  ENC_CLK: 'dial_press',
  ENC_PRESS: 'dial_press',
  DIAL_PRESS: 'dial_press',
  DIAL_CLK: 'dial_press',
  ENC00: 'dial_press',
  DIAL00: 'dial_press',
  ENC_BTN: 'dial_press',
  KNOB: 'dial_press',
  KNOB_PRESS: 'dial_press',
  ENC_CW: 'dial_cw',
  DIAL_CW: 'dial_cw',
  ENC_CC: 'dial_cc',
  ENC_CCW: 'dial_cc',
  DIAL_CCW: 'dial_cc',

  C1: 'cmd_1', SC00: 'cmd_1', SK00: 'cmd_1', SH00: 'cmd_1', BTN0: 'cmd_1',
  CMD_0: 'cmd_1', CMD0: 'cmd_1', CMD_1: 'cmd_1', CMD1: 'cmd_1',
  ACT06: 'cmd_1', ACT_06: 'cmd_1', ACT6: 'cmd_1', ACT_6: 'cmd_1', FAST: 'cmd_1',

  C2: 'cmd_2', SC01: 'cmd_2', SK01: 'cmd_2', SH01: 'cmd_2', BTN1: 'cmd_2',
  CMD_2: 'cmd_2', CMD2: 'cmd_2',
  ACT07: 'cmd_2', ACT_07: 'cmd_2', ACT7: 'cmd_2', ACT_7: 'cmd_2', APPROVE: 'cmd_2', ACCEPT: 'cmd_2',

  C3: 'cmd_3', SC02: 'cmd_3', SK02: 'cmd_3', SH02: 'cmd_3', BTN2: 'cmd_3',
  CMD_3: 'cmd_3', CMD3: 'cmd_3',
  ACT08: 'cmd_3', ACT_08: 'cmd_3', ACT8: 'cmd_3', ACT_8: 'cmd_3', DECLINE: 'cmd_3', REJECT: 'cmd_3',

  C4: 'cmd_4', SC03: 'cmd_4', SK03: 'cmd_4', SH03: 'cmd_4', BTN3: 'cmd_4',
  CMD_4: 'cmd_4', CMD4: 'cmd_4',
  ACT09: 'cmd_4', ACT_09: 'cmd_4', ACT9: 'cmd_4', ACT_9: 'cmd_4', BRANCH: 'cmd_4', NEW_CHAT: 'cmd_4',

  C5: 'mic_left', SC04: 'mic_left', SK04: 'mic_left', SH04: 'mic_left', BTN4: 'mic_left',
  ACT10: 'mic_left', ACT_10: 'mic_left',
  PTT: 'mic_wide',
  MIC: 'mic_wide',
  MIC_LEFT: 'mic_left',
  PTT_LEFT: 'mic_left',

  C6: 'mic_right', SC05: 'mic_right', SK05: 'mic_right', SH05: 'mic_right', BTN5: 'mic_right',
  ACT11: 'mic_right', ACT_11: 'mic_right',
  MIC_RIGHT: 'mic_right',
  PTT_RIGHT: 'mic_right',

  C7: 'cmd_agy', SC06: 'cmd_agy', SK06: 'cmd_agy', SH06: 'cmd_agy', BTN6: 'cmd_agy',
  ACT12: 'cmd_agy', ACT_12: 'cmd_agy',
  CMD_AGY: 'cmd_agy',
  CODEX: 'cmd_agy',
  CHATGPT: 'cmd_agy',

  JU: 'stick_up', STICK_UP: 'stick_up', JOY_UP: 'stick_up', JS_UP: 'stick_up', RAD_UP: 'stick_up', DIR_UP: 'stick_up', NAV_UP: 'stick_up', UP: 'stick_up',
  JD: 'stick_down', STICK_DOWN: 'stick_down', JOY_DOWN: 'stick_down', JS_DOWN: 'stick_down', RAD_DOWN: 'stick_down', DIR_DOWN: 'stick_down', NAV_DOWN: 'stick_down', DOWN: 'stick_down',
  JL: 'stick_left', STICK_LEFT: 'stick_left', JOY_LEFT: 'stick_left', JS_LEFT: 'stick_left', RAD_LEFT: 'stick_left', DIR_LEFT: 'stick_left', NAV_LEFT: 'stick_left', LEFT: 'stick_left',
  JR: 'stick_right', STICK_RIGHT: 'stick_right', JOY_RIGHT: 'stick_right', JS_RIGHT: 'stick_right', RAD_RIGHT: 'stick_right', DIR_RIGHT: 'stick_right', NAV_RIGHT: 'stick_right', RIGHT: 'stick_right',

  TOP_LEFT: 'top_left',
  LAYER: 'top_left',
};

export function mapRawKeyToLogical(rawKey, userAliases = {}, splitMicKey = false) {
  if (!rawKey) return null;
  const upper = String(rawKey).trim().toUpperCase();
  if (userAliases[rawKey]) return userAliases[rawKey];
  if (userAliases[upper]) return userAliases[upper];
  let mapped = KNOWN_KEY_TOKEN_MAP[upper] ?? null;
  if (!splitMicKey && (mapped === 'mic_left' || mapped === 'mic_right')) {
    mapped = 'mic_wide';
  }
  return mapped;
}

export function directionFromRadAngle(angle) {
  const a = Number(angle);
  if (!Number.isFinite(a)) return null;
  let turns;
  const abs = Math.abs(a);
  if (abs > 2 * Math.PI + 0.05) {
    turns = a / 360;
  } else if (abs > 1.001) {
    turns = a / (2 * Math.PI);
  } else {
    turns = a;
  }
  // Normalize into [0, 1)
  const norm = ((turns % 1) + 1) % 1;
  if (norm < 0.125 || norm >= 0.875) return 'stick_right';
  if (norm >= 0.125 && norm < 0.375) return 'stick_down';
  if (norm >= 0.375 && norm < 0.625) return 'stick_left';
  return 'stick_up';
}

const STICK_PRESS = 0.35;
// Lower than the press level, so a stick wobbling around one threshold does not count as let go.
const STICK_RELEASE = 0.25;
const STICK_SETTLE_MS = 300;
const STICK_LOST_RELEASE_MS = 5000;

/**
 * One push = one action. The stick reports its position in bursts, both on the way out and on the
 * way back (up to 280 ms later on a real device), so a push stays latched until the stick is back
 * in the centre, and a bounce shortly after that is ignored. Returns true when a push should act.
 */
export function createStickLatch() {
  let away = false;
  let fired = false;
  let lastAt = -Infinity;
  let centredAt = -Infinity;
  return (parsed, now = Date.now()) => {
    if (parsed.kind === 'stick_release') {
      if (away && !(parsed.distance > STICK_RELEASE)) {
        away = false;
        fired = false;
        centredAt = now;
      }
      return false;
    }
    // Long silence means the centre report got lost; do not leave the stick dead.
    if (now - lastAt > STICK_LOST_RELEASE_MS) fired = false;
    away = true;
    lastAt = now;
    if (fired || now - centredAt < STICK_SETTLE_MS) return false;
    fired = true;
    return true;
  };
}

export function parseDeviceRpcMessage(msg, userAliases = {}, splitMicKey = false) {
  if (!msg || typeof msg !== 'object') return null;

  // Standard RPC result (e.g. device.status)
  if (msg.result && typeof msg.result === 'object') {
    if ('battery' in msg.result || 'is_charging' in msg.result) {
      return {
        kind: 'device_status',
        battery: Number.isFinite(Number(msg.result.battery)) ? Number(msg.result.battery) : null,
        isCharging: Boolean(msg.result.is_charging),
        firmwareVersion: typeof msg.result.version === 'string' ? msg.result.version : null,
        layerIndex: Number.isFinite(Number(msg.result.layer_index)) ? Number(msg.result.layer_index) : null,
        profileIndex: Number.isFinite(Number(msg.result.profile_index)) ? Number(msg.result.profile_index) : null,
      };
    }
    return { kind: 'rpc_ok', id: msg.id, result: msg.result };
  }

  const method = msg.method ?? msg.m;
  const params = msg.params ?? msg.p ?? {};
  if (!method) return null;

  if (method === 'v.oai.hid' || method === 'hid.event' || method === 'input.key') {
    const rawKey = params.k ?? params.key ?? params.code ?? '';
    const rawAct = params.act ?? params.action;
    let act = 1;
    if (typeof rawAct === 'string') {
      const low = rawAct.trim().toLowerCase();
      if (['0', 'up', 'release', 'released'].includes(low)) act = 0;
      else if (['2', 'tick', 'tap', 'click'].includes(low)) act = 2;
      else if (['1', 'down', 'press', 'pressed'].includes(low)) act = 1;
      else {
        const n = Number(low);
        act = Number.isFinite(n) ? n : 1;
      }
    } else if (rawAct !== undefined && rawAct !== null) {
      const n = Number(rawAct);
      act = Number.isFinite(n) ? n : 1;
    }
    const upper = String(rawKey).trim().toUpperCase();

    if (upper === 'ENC_CW' || upper === 'DIAL_CW' || (upper === 'DIAL' && Number(params.delta) > 0)) {
      return { kind: 'dial_rotate', delta: 1, rawKey: upper, logicalKey: 'dial_cw' };
    }
    if (upper === 'ENC_CC' || upper === 'ENC_CCW' || upper === 'DIAL_CCW' || (upper === 'DIAL' && Number(params.delta) < 0)) {
      return { kind: 'dial_rotate', delta: -1, rawKey: upper, logicalKey: 'dial_cc' };
    }

    const logicalKey = mapRawKeyToLogical(rawKey, userAliases, splitMicKey);
    if (act === 0) {
      return { kind: 'key_up', rawKey: String(rawKey), logicalKey };
    }
    if (act === 2) {
      // Discrete tick notification
      return { kind: 'key_press', rawKey: String(rawKey), logicalKey, act };
    }
    return { kind: 'key_press', rawKey: String(rawKey), logicalKey, act: 1 };
  }

  // The Codex Micro announces every layer change, whether an app or the user made it.
  if (method === 'kb.pl') {
    return { kind: 'layer_changed', layerIndex: Number.isFinite(params.l) ? params.l : null };
  }

  if (method === 'v.oai.rad' || method === 'input.stick') {
    if (params.dir !== undefined && params.dir !== null) {
      const rawDir = String(params.dir);
      const mappedDir = mapRawKeyToLogical(rawDir, userAliases, splitMicKey);
      if (mappedDir) {
        return { kind: 'stick_dir', logicalKey: mappedDir, rawKey: rawDir.toUpperCase() };
      }
    }
    const d = Number(params.d ?? params.distance ?? 0);
    if (Number.isFinite(d) && d <= STICK_PRESS) {
      return { kind: 'stick_release', distance: d };
    }
    const dir = directionFromRadAngle(params.a ?? params.angle);
    return dir ? { kind: 'stick_dir', logicalKey: dir, rawKey: dir.toUpperCase(), distance: d } : null;
  }

  return null;
}
