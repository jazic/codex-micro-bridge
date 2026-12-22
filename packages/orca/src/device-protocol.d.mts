export const LED_EFFECT: Record<string, number>
export const LED_PALETTES: Record<string, any>
export function styleForPhase(phase: string, preset?: string): any
export function paletteForPreset(preset?: string): any
export function pickAmbientTargetSlot(slots: any[], focusedSlotIndex?: number, mode?: string): any
export function createAmbientTargetPicker(opts?: { holdMs?: number }): {
  pick(slots: any[], focusedSlotIndex?: number, mode?: string, now?: number): { target: any; holdRemainingMs: number }
  reset(): void
}
export function buildThStatusRequest(...args: any[]): any
export function buildRgbCfgRequest(...args: any[]): any
export function parseDeviceRpcMessage(...args: any[]): any
export function createStickLatch(): (parsed: any, now?: number) => boolean
