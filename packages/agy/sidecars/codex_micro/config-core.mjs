// Shared source of truth: packages/shared/config-core.mjs. Synced to
// packages/agy/sidecars/codex_micro/config-core.mjs and packages/orca/src/config-core.mjs.
// Package config.mjs files supply host-specific paths, catalogs, and default bindings.
// @author zhongzhaorui
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

// Default MADE90 numpad physical slot -> Codex Micro logical key mapping
// matching MelGeek Hive factory Codex Mode layout.
export const DEFAULT_MADE90_MAP = {
  knob: 'dial_press',
  num_lock: 'mode_switch',
  num_div: 'stick_up',
  num_mul: 'cmd_2',
  num_minus: 'cmd_3',
  num_7: 'stick_left',
  num_8: 'stick_down',
  num_9: 'stick_right',
  num_plus: 'cmd_4',
  num_4: 'agent_3',
  num_5: 'agent_4',
  num_6: 'agent_5',
  num_1: 'agent_0',
  num_2: 'agent_1',
  num_3: 'agent_2',
  num_enter: 'cmd_agy',
  num_0: 'mic_wide',
  num_dot: 'cmd_1',
};

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const isSafeKey = (k) => typeof k === 'string' && k.length > 0 && !FORBIDDEN_KEYS.has(k);

function sanitizePlainObject(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj)) {
    if (!isSafeKey(k)) continue;
    out[k] = v;
  }
  return out;
}

export function createConfigCore({
  configPath = '',
  defaultKeyBindings = {},
  defaultMade90Map = DEFAULT_MADE90_MAP,
} = {}) {
  function defaultConfig() {
    return {
      version: 1,
      made90MapVersion: 2,
      layoutView: 'auto', // auto | made90 | codex_micro
      brightness: 100,
      ledSaturation: 'high', // high | soft
      autoDimMinutes: 3,
      dimOnScreenLock: true,
      agentKeyMode: 'recent', // recent | active_first | manual
      pinnedSlots: [null, null, null, null, null, null],
      dialMode: 'input_nav', // input_nav | scroll | slot_switch
      slashSubmitMode: 'enter', // enter | space
      splitMicKey: false,
      singlePressFocus: false,
      layer2Only: false, // Orca plugin, Codex Micro only: act and light keys on hardware layer 2 only
      slotSwitchAuxMode: 'keep', // keep | auto_close | focus_only
      ambientSync: true,
      ambientSyncMode: 'smart_all', // smart_all | focused | slot_0..slot_5
      mirrorAmbientToA1: true,
      hiveMirrorSlot: 0, // -1 = off, 0..5 = A1..A6
      pinTopBar: true,
      keyBindings: structuredClone(defaultKeyBindings),
      made90PhysicalMap: structuredClone(defaultMade90Map),
      rawKeyAliases: {},
    };
  }

  function mergeConfig(raw) {
    const base = defaultConfig();
    if (!raw || typeof raw !== 'object') return base;

    if (['auto', 'made90', 'codex_micro'].includes(raw.layoutView)) base.layoutView = raw.layoutView;
    if (Number.isFinite(Number(raw.brightness))) {
      base.brightness = Math.max(0, Math.min(100, Math.round(Number(raw.brightness))));
    }
    if (['high', 'soft'].includes(raw.ledSaturation)) base.ledSaturation = raw.ledSaturation;
    if ([0, 1, 3, 5, 10].includes(Number(raw.autoDimMinutes))) {
      base.autoDimMinutes = Number(raw.autoDimMinutes);
    }
    if (typeof raw.dimOnScreenLock === 'boolean') base.dimOnScreenLock = raw.dimOnScreenLock;
    if (['recent', 'active_first', 'manual'].includes(raw.agentKeyMode)) base.agentKeyMode = raw.agentKeyMode;
    if (Array.isArray(raw.pinnedSlots)) {
      base.pinnedSlots = Array.from({ length: 6 }, (_, i) => {
        const v = raw.pinnedSlots[i];
        return typeof v === 'string' && v.trim() ? v.trim() : null;
      });
    }
    if (['input_nav', 'scroll', 'slot_switch'].includes(raw.dialMode)) base.dialMode = raw.dialMode;
    if (['enter', 'space'].includes(raw.slashSubmitMode)) base.slashSubmitMode = raw.slashSubmitMode;
    if (typeof raw.splitMicKey === 'boolean') base.splitMicKey = raw.splitMicKey;
    if (typeof raw.singlePressFocus === 'boolean') base.singlePressFocus = raw.singlePressFocus;
    if (typeof raw.layer2Only === 'boolean') base.layer2Only = raw.layer2Only;
    if (['keep', 'auto_close', 'focus_only'].includes(raw.slotSwitchAuxMode)) {
      base.slotSwitchAuxMode = raw.slotSwitchAuxMode;
    }
    if (typeof raw.ambientSync === 'boolean') base.ambientSync = raw.ambientSync;
    if (['smart_all', 'focused', 'slot_0', 'slot_1', 'slot_2', 'slot_3', 'slot_4', 'slot_5'].includes(raw.ambientSyncMode)) {
      base.ambientSyncMode = raw.ambientSyncMode;
    }
    if (raw.hiveMirrorSlot !== undefined && [-1, 0, 1, 2, 3, 4, 5].includes(Number(raw.hiveMirrorSlot))) {
      base.hiveMirrorSlot = Number(raw.hiveMirrorSlot);
      base.mirrorAmbientToA1 = base.hiveMirrorSlot >= 0;
    } else if (typeof raw.mirrorAmbientToA1 === 'boolean') {
      base.mirrorAmbientToA1 = raw.mirrorAmbientToA1;
      base.hiveMirrorSlot = raw.mirrorAmbientToA1 ? 0 : -1;
    }

    if (typeof raw.pinTopBar === 'boolean') base.pinTopBar = raw.pinTopBar;

    if (raw.keyBindings && typeof raw.keyBindings === 'object') {
      for (const [k, v] of Object.entries(raw.keyBindings)) {
        if (!isSafeKey(k)) continue;
        if (v && typeof v === 'object' && typeof v.action === 'string') {
          base.keyBindings[k] = { ...base.keyBindings[k], ...sanitizePlainObject(v) };
        }
      }
    }
    if (Number(raw.made90MapVersion || 1) >= 2 && raw.made90PhysicalMap && typeof raw.made90PhysicalMap === 'object') {
      for (const [k, v] of Object.entries(raw.made90PhysicalMap)) {
        if (!isSafeKey(k)) continue;
        if (typeof v === 'string' && v) base.made90PhysicalMap[k] = v;
      }
    }
    base.made90MapVersion = 2;
    if (raw.rawKeyAliases && typeof raw.rawKeyAliases === 'object') {
      for (const [k, v] of Object.entries(raw.rawKeyAliases)) {
        if (!isSafeKey(k)) continue;
        if (typeof v === 'string' && v) base.rawKeyAliases[k] = v;
      }
    }
    return base;
  }

  function loadConfig(path = configPath) {
    try {
      return mergeConfig(JSON.parse(readFileSync(path, 'utf8')));
    } catch {
      return defaultConfig();
    }
  }

  function saveConfig(cfg, path = configPath) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const normalized = mergeConfig(cfg);
    const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(normalized, null, 2), { mode: 0o600 });
    renameSync(tmp, path);
    return normalized;
  }

  function patchConfig(patch, opts = {}) {
    const path = opts.configPath || configPath;
    const replaceMaps = Boolean(opts.replaceMaps);
    const current = loadConfig(path);
    if (!patch || typeof patch !== 'object') {
      return saveConfig(current, path);
    }
    const next = {
      ...current,
      keyBindings: structuredClone(current.keyBindings || {}),
      made90PhysicalMap: structuredClone(current.made90PhysicalMap || {}),
      rawKeyAliases: structuredClone(current.rawKeyAliases || {}),
    };
    for (const [k, v] of Object.entries(patch)) {
      if (!isSafeKey(k)) continue;
      if (k === 'keyBindings' || k === 'made90PhysicalMap' || k === 'rawKeyAliases') continue;
      if (v !== undefined) next[k] = v;
    }
    if (patch.keyBindings && typeof patch.keyBindings === 'object') {
      if (replaceMaps) {
        const cleanBindings = {};
        for (const [k, v] of Object.entries(patch.keyBindings)) {
          if (!isSafeKey(k) || !v || typeof v !== 'object') continue;
          cleanBindings[k] = structuredClone(sanitizePlainObject(v));
        }
        next.keyBindings = cleanBindings;
      } else {
        for (const [k, v] of Object.entries(patch.keyBindings)) {
          if (!isSafeKey(k)) continue;
          if (v && typeof v === 'object') {
            next.keyBindings[k] = { ...(next.keyBindings[k] || {}), ...sanitizePlainObject(v) };
          }
        }
      }
    }
    if (patch.made90PhysicalMap && typeof patch.made90PhysicalMap === 'object') {
      if (replaceMaps) {
        const cleanPhys = {};
        for (const [k, v] of Object.entries(patch.made90PhysicalMap)) {
          if (!isSafeKey(k)) continue;
          if (typeof v === 'string' && v) cleanPhys[k] = v;
        }
        next.made90PhysicalMap = cleanPhys;
      } else {
        for (const [k, v] of Object.entries(patch.made90PhysicalMap)) {
          if (!isSafeKey(k)) continue;
          if (typeof v === 'string' && v) next.made90PhysicalMap[k] = v;
        }
      }
    }
    if (patch.rawKeyAliases && typeof patch.rawKeyAliases === 'object') {
      if (replaceMaps) {
        const cleanAliases = {};
        for (const [k, v] of Object.entries(patch.rawKeyAliases)) {
          if (!isSafeKey(k)) continue;
          if (typeof v === 'string' && v) cleanAliases[k] = v;
        }
        next.rawKeyAliases = cleanAliases;
      } else {
        for (const [k, v] of Object.entries(patch.rawKeyAliases)) {
          if (!isSafeKey(k)) continue;
          if (typeof v === 'string' && v) next.rawKeyAliases[k] = v;
        }
      }
    }
    return saveConfig(next, path);
  }

  return { defaultConfig, mergeConfig, loadConfig, saveConfig, patchConfig };
}
