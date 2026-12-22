// @author zhongzhaorui
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createConfigCore, DEFAULT_MADE90_MAP } from './config-core.mjs';

export { DEFAULT_MADE90_MAP };

export const DATA_DIR = join(homedir(), '.config', 'codex-micro-orca');
export const CONFIG_PATH = join(DATA_DIR, 'config.json');

export const ACTION_CATALOG = [
  { id: 'focus_orca', label: 'Focus Orca', short: 'Orca' },
  { id: 'switch_host', label: 'Switch Orca ↔ AGY (Hand Over Keyboard)', short: 'Switch IDE' },
  { id: 'focus_agy', label: 'Focus Antigravity (Hand Over Keyboard)', short: 'AGY' },
  { id: 'focus_codex', label: 'Focus ChatGPT / Codex (Yield Keyboard)', short: 'Codex' },
  { id: 'new_conversation', label: 'New Conversation (Cmd+N)', short: 'New' },
  { id: 'toggle_left_sidebar', label: 'Toggle Left Sidebar (Cmd+B)', short: 'Sidebar' },
  { id: 'toggle_panel', label: 'Toggle Side Panel (Cmd+L)', short: 'Panel' },
  { id: 'approve', label: 'Approve / Send (Enter)', short: 'Approve' },
  { id: 'reject_or_stop', label: 'Cancel / Stop (Esc)', short: 'Stop' },
  { id: 'dictation', label: 'Voice Dictation (Fn×2 / F5)', short: 'Dictate' },
  { id: 'slash_plan', label: '/plan (Planning Mode)', short: '/plan' },
  { id: 'slash_compact', label: '/compact (Compact Context)', short: '/cmp' },
  { id: 'slash_review', label: '/review (Code Review)', short: '/review' },
  { id: 'slash_clear', label: '/clear (Clear Session)', short: '/clear' },
  { id: 'slot_prev', label: 'Previous Agent Slot', short: 'Prev' },
  { id: 'slot_next', label: 'Next Agent Slot', short: 'Next' },
  { id: 'scroll_up', label: 'Scroll Up', short: 'Up' },
  { id: 'scroll_down', label: 'Scroll Down', short: 'Down' },
  { id: 'custom_text', label: 'Custom Text / Command', short: 'Text' },
  { id: 'custom_shortcut', label: 'Custom Shortcut', short: 'Hotkey' },
  { id: 'none', label: 'Unbound', short: 'None' },
];

export const DEFAULT_KEY_BINDINGS = {
  top_left: { action: 'slash_review', text: '/review', submit: true },
  agent_0: { action: 'agent_slot', slot: 0 },
  agent_1: { action: 'agent_slot', slot: 1 },
  agent_2: { action: 'agent_slot', slot: 2 },
  agent_3: { action: 'agent_slot', slot: 3 },
  agent_4: { action: 'agent_slot', slot: 4 },
  agent_5: { action: 'agent_slot', slot: 5 },
  dial_press: { action: 'approve' },
  cmd_1: { action: 'slash_plan', text: '/plan', submit: true },
  cmd_2: { action: 'approve' },
  cmd_3: { action: 'reject_or_stop' },
  cmd_4: { action: 'new_conversation' },
  mic_wide: { action: 'dictation' },
  mic_left: { action: 'dictation' },
  mic_right: { action: 'slash_compact', text: '/compact', submit: true },
  cmd_agy: { action: 'focus_orca' },
  stick_up: { action: 'slot_prev' },
  stick_down: { action: 'slot_next' },
  stick_left: { action: 'scroll_up' },
  stick_right: { action: 'scroll_down' },
};

const core = createConfigCore({
  configPath: CONFIG_PATH,
  defaultKeyBindings: DEFAULT_KEY_BINDINGS,
  defaultMade90Map: DEFAULT_MADE90_MAP,
});

export const defaultConfig = core.defaultConfig;
export const mergeConfig = core.mergeConfig;
export const loadConfig = core.loadConfig;
export const saveConfig = core.saveConfig;
export const patchConfig = core.patchConfig;
