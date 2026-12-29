/** Chat font steps 1–6: labels for the slider and the multiplier applied to the
 *  conversation area (default = 1, so step 3 is a no-op). */
export const FONT_STEP_LABELS = ['很小', '较小', '默认', '较大', '大', '特大']

const FONT_STEP_SCALES = [0.85, 0.92, 1, 1.08, 1.18, 1.3]

export function chatScaleOf(step: number): number {
  const index = Math.min(6, Math.max(1, Math.round(step))) - 1
  return FONT_STEP_SCALES[index]
}