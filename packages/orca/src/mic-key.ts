type Shortcut = { keyCode: number; flags: string[] }

// Longer than any real dictation, but a lost key-up cannot hold the key forever.
export const MAX_HOLD_MS = 10 * 60 * 1000

/**
 * The microphone keys hold their shortcut down for as long as the key is down, so the dictation app
 * can tell a click from a hold. The wide key sits on two switches and reports every press twice.
 */
export function createMicKey(send: (cmd: any) => unknown, log: (message: string) => void = () => {}, maxHoldMs = MAX_HOLD_MS) {
  const down = new Map<string, string>()
  let held: { logicalKey: string; at: number; timer: any } | null = null
  let lastShortcut: Shortcut | null = null

  const isDown = (logicalKey: string) => [...down.values()].includes(logicalKey)

  function release(reason: string): void {
    if (!held) return
    clearTimeout(held.timer)
    log(`${held.logicalKey} released after ${Date.now() - held.at} ms (${reason})`)
    held = null
    send({ cmd: 'release_key', ...lastShortcut })
  }

  function reset(reason: string): void {
    down.clear()
    release(reason)
  }

  return {
    /** True for a new press, false for the second switch of a key that is already down. */
    press(rawKey: string, logicalKey: string): boolean {
      // The same switch going down twice means its key-up got lost.
      if (down.has(rawKey)) reset('key-up lost')
      const isNew = !isDown(logicalKey)
      down.set(rawKey, logicalKey)
      return isNew
    },
    hold(logicalKey: string, shortcut: Shortcut): void {
      release('another key')
      lastShortcut = { keyCode: shortcut.keyCode, flags: shortcut.flags }
      const timer: any = setTimeout(() => reset('maximum time'), maxHoldMs)
      timer.unref?.()
      held = { logicalKey, at: Date.now(), timer }
      // A helper without release_key ignores `hold` and sends a normal tap.
      send({ cmd: 'keystroke', ...lastShortcut, hold: true })
    },
    up(rawKey: string): void {
      const logicalKey = down.get(rawKey)
      down.delete(rawKey)
      if (held && held.logicalKey === logicalKey && !isDown(logicalKey)) release('key up')
    },
    reset,
    /** A crashed helper may have left the key down; an extra key-up does no harm. */
    helperStarted(): void {
      if (lastShortcut) send({ cmd: 'release_key', ...lastShortcut })
    }
  }
}
