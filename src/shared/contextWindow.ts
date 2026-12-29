/**
 * Allowed context-window sizes. The picker and the stored settings both snap to
 * these, so a value can never sit between ticks (an old free-drag 350K would
 * silently differ from 400K on every other model).
 */
export const CTX_TICKS = [200_000, 400_000, 1_000_000] as const

export const CTX_MARKS: ReadonlyArray<{ label: string; value: number }> = [
  { label: '200K', value: CTX_TICKS[0] },
  { label: '400K', value: CTX_TICKS[1] },
  { label: '1M', value: CTX_TICKS[2] },
]

/** Nearest tick; a legacy value (e.g. 350K) migrates to it on read. */
export function snapContext(value: number): number {
  return CTX_TICKS.reduce((best, tick) => (Math.abs(tick - value) < Math.abs(best - value) ? tick : best))
}