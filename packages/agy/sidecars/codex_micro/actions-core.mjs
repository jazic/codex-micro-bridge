// Shared source of truth: packages/shared/actions-core.mjs. Synced to
// packages/agy/sidecars/codex_micro/actions-core.mjs and packages/orca/src/actions-core.mjs.
// @author zhongzhaorui
// macOS US virtual keycodes used by CGEventCreateKeyboardEvent
const MAC_KEYCODES = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9,
  b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17,
  '1': 18, '2': 19, '3': 20, '4': 21, '6': 22, '5': 23, '=': 24,
  '9': 25, '7': 26, '-': 27, '8': 28, '0': 29,
  ']': 30, o: 31, u: 32, '[': 33, i: 34, p: 35,
  enter: 36, return: 36, l: 37, j: 38, "'": 39, k: 40, ';': 41, '\\': 42,
  ',': 43, '/': 44, n: 45, m: 46, '.': 47, tab: 48, space: 49, '`': 50,
  backspace: 51, delete: 51, esc: 53, escape: 53,
  f5: 96, f6: 97, f7: 98, f3: 99, f8: 100, f9: 101, f11: 103, f13: 105,
  f14: 107, f10: 109, f12: 111, f15: 113, home: 115, pageup: 116,
  forwarddelete: 117, f4: 118, end: 119, f2: 120, pagedown: 121, f1: 122,
  left: 123, right: 124, down: 125, up: 126,
  f16: 106, f17: 64, f18: 79, f19: 80, f20: 90,
};

const WIN_KEYCODES = {
  a: 0x41, b: 0x42, c: 0x43, d: 0x44, e: 0x45, f: 0x46, g: 0x47, h: 0x48,
  i: 0x49, j: 0x4A, k: 0x4B, l: 0x4C, m: 0x4D, n: 0x4E, o: 0x4F, p: 0x50,
  q: 0x51, r: 0x52, s: 0x53, t: 0x54, u: 0x55, v: 0x56, w: 0x57, x: 0x58,
  y: 0x59, z: 0x5A,
  '0': 0x30, '1': 0x31, '2': 0x32, '3': 0x33, '4': 0x34,
  '5': 0x35, '6': 0x36, '7': 0x37, '8': 0x38, '9': 0x39,
  backspace: 0x08, tab: 0x09, enter: 0x0D, return: 0x0D,
  esc: 0x1B, escape: 0x1B, space: 0x20,
  pageup: 0x21, pagedown: 0x22, end: 0x23, home: 0x24,
  left: 0x25, up: 0x26, right: 0x27, down: 0x28,
  delete: 0x2E, forwarddelete: 0x2E,
  f1: 0x70, f2: 0x71, f3: 0x72, f4: 0x73, f5: 0x74, f6: 0x75,
  f7: 0x76, f8: 0x77, f9: 0x78, f10: 0x79, f11: 0x7A, f12: 0x7B,
  f13: 0x7C, f14: 0x7D, f15: 0x7E, f16: 0x7F, f17: 0x80, f18: 0x81, f19: 0x82, f20: 0x83,
  ';': 0xBA, '=': 0xBB, ',': 0xBC, '-': 0xBD, '.': 0xBE, '/': 0xBF,
  '`': 0xC0, '[': 0xDB, '\\': 0xDC, ']': 0xDD, "'": 0xDE,
};

export function parseShortcutString(spec, platform = process.platform) {
  if (!spec || typeof spec !== 'string') return null;
  const parts = spec.split('+').map((s) => s.replace(/\s+/g, '').toLowerCase()).filter(Boolean);
  if (!parts.length) return null;
  const key = parts[parts.length - 1];
  const isWin = platform === 'win32';
  const keyCode = (isWin ? WIN_KEYCODES : MAC_KEYCODES)[key];
  if (keyCode === undefined) return null;
  const flags = [];
  for (const mod of parts.slice(0, -1)) {
    if (isWin) {
      if (['cmd', 'command', 'meta', 'ctrl', 'control'].includes(mod)) flags.push('ctrl');
      else if (['win', 'super'].includes(mod)) flags.push('win');
      else if (mod === 'shift') flags.push('shift');
      else if (['alt', 'option', 'opt'].includes(mod)) flags.push('alt');
    } else {
      if (['cmd', 'command', 'meta', 'super'].includes(mod)) flags.push('cmd');
      else if (mod === 'shift') flags.push('shift');
      else if (['alt', 'option', 'opt'].includes(mod)) flags.push('alt');
      else if (['ctrl', 'control'].includes(mod)) flags.push('ctrl');
    }
  }
  // A real F-key carries the macOS fn flag, and apps such as Fluid Voice match on it exactly.
  // F1 to F12 keep being sent without it, as before.
  if (!isWin && /^f(1[3-9]|20)$/.test(key)) flags.push('fn');
  return { keyCode, flags };
}

export const SLASH_ACTION_COMMANDS = {
  slash_plan: '/plan',
  slash_boost: '/boost',
  slash_grill_me: '/grill-me',
  slash_teamwork: '/teamwork',
  slash_swarm: '/swarm',
  slash_goal: '/goal',
  slash_learn: '/learn',
  slash_browser: '/browser',
  slash_schedule: '/schedule',
  slash_compact: '/compact',
  slash_review: '/review',
  slash_clear: '/clear',
};

export class ActionExecutor {
  constructor(sendBridgeCommand, driver = {}) {
    this.sendBridgeCommand = sendBridgeCommand;
    this.driver = driver || {};
    this.slashCommands = this.driver.slashCommands || SLASH_ACTION_COMMANDS;
    this.lastAgentTap = { slot: -1, at: 0 };
  }

  sendShortcut(spec) {
    const parsed = parseShortcutString(spec);
    if (!parsed) return false;
    this.sendBridgeCommand({
      cmd: 'keystroke',
      keyCode: parsed.keyCode,
      flags: parsed.flags,
    });
    return true;
  }

  executeWithPrimary(spec, delay) {
    this.driver.focusPrimary?.();
    setTimeout(() => this.sendShortcut(spec), delay);
  }

  executeBinding(binding, ctx) {
    if (!binding || !binding.action || binding.action === 'none') {
      return { executed: false, reason: 'unbound' };
    }

    const action = binding.action;
    if (action === 'agent_slot') {
      const slot = Number(binding.slot ?? 0);
      const now = Date.now();
      const isDoubleTap = this.lastAgentTap.slot === slot && (now - this.lastAgentTap.at) < 480;
      this.lastAgentTap = { slot, at: now };
      this.driver.onSlotFocusChange?.(slot, { doubleTap: isDoubleTap });
      if (ctx?.singlePressFocus || isDoubleTap) {
        this.driver.focusSlotByIndex?.(slot);
      }
      return { executed: true, action: 'agent_slot', slot, doubleTap: isDoubleTap };
    }

    const slashCmd = this.slashCommands[action];
    if (slashCmd) {
      const useSpace = ctx?.slashSubmitMode === 'space';
      this.driver.sendFocusedText?.(useSpace ? `${slashCmd} ` : slashCmd, !useSpace);
      return { executed: true, action, command: slashCmd };
    }

    switch (action) {
      case 'focus_orca':
        this.driver.focusOrca?.();
        return { executed: true, action };
      case 'focus_agy':
        this.driver.focusAgy?.();
        return { executed: true, action };
      case 'switch_host':
        this.driver.switchHost?.();
        return { executed: true, action };
      case 'focus_codex':
        this.driver.focusCodex?.();
        return { executed: true, action };
      case 'new_conversation':
        if (this.driver.newConversation) this.driver.newConversation();
        else this.executeWithPrimary('cmd+n', 60);
        return { executed: true, action };
      case 'toggle_panel':
        if (this.driver.togglePanel) this.driver.togglePanel();
        else this.executeWithPrimary('cmd+l', 60);
        return { executed: true, action };
      case 'toggle_left_sidebar':
        this.executeWithPrimary('cmd+b', 60);
        return { executed: true, action };
      case 'approve':
        if (this.driver.approve) this.driver.approve();
        else this.executeWithPrimary('enter', 40);
        return { executed: true, action };
      case 'reject_or_stop':
        if (this.driver.rejectOrStop) this.driver.rejectOrStop();
        else this.executeWithPrimary('escape', 40);
        return { executed: true, action };
      case 'dictation':
        this.driver.focusPrimary?.();
        setTimeout(() => this.sendShortcut(process.platform === 'win32' ? 'win+h' : 'f5'), 50);
        return { executed: true, action };
      case 'slot_prev': {
        const nextSlot = Math.max(0, (ctx?.focusedSlotIndex ?? 0) - 1);
        this.driver.onSlotFocusChange?.(nextSlot, { doubleTap: false });
        return { executed: true, action, slot: nextSlot };
      }
      case 'slot_next': {
        const nextSlot = Math.min(5, (ctx?.focusedSlotIndex ?? 0) + 1);
        this.driver.onSlotFocusChange?.(nextSlot, { doubleTap: false });
        return { executed: true, action, slot: nextSlot };
      }
      case 'scroll_up':
        this.sendBridgeCommand({ cmd: 'scroll', deltaY: 4, deltaX: 0 });
        return { executed: true, action };
      case 'scroll_down':
        this.sendBridgeCommand({ cmd: 'scroll', deltaY: -4, deltaX: 0 });
        return { executed: true, action };
      case 'custom_text':
        if (binding.text) {
          this.driver.sendFocusedText?.(String(binding.text), Boolean(binding.submit));
          return { executed: true, action };
        }
        return { executed: false, reason: 'empty_text' };
      case 'custom_shortcut':
        if (parseShortcutString(binding.shortcut)) {
          this.driver.focusPrimary?.();
          setTimeout(() => this.sendShortcut(String(binding.shortcut)), 50);
          return { executed: true, action };
        }
        return { executed: false, reason: 'invalid_shortcut' };
      default:
        return { executed: false, reason: 'unknown_action' };
    }
  }

  executeDialRotate(delta, config, ctx) {
    const mode = config?.dialMode || 'input_nav';
    if (mode === 'slot_switch') {
      const current = ctx?.focusedSlotIndex ?? 0;
      const next = delta > 0 ? (current + 1) % 6 : (current + 5) % 6;
      this.driver.onSlotFocusChange?.(next, { doubleTap: false });
      return { executed: true, action: 'slot_switch', slot: next };
    }
    if (mode === 'input_nav') {
      this.sendShortcut(delta > 0 ? 'down' : 'up');
      return { executed: true, action: 'input_nav', delta };
    }
    this.sendBridgeCommand({ cmd: 'scroll', deltaY: delta > 0 ? -3 : 3, deltaX: 0 });
    return { executed: true, action: 'scroll', delta };
  }
}
