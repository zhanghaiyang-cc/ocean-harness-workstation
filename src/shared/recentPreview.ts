/**
 * How many of the 最近 (recent) sessions the rail shows before folding the rest
 * behind a 查看更多 control.
 *
 * `0..6` sessions all show: a six-item list is not worth a fold toggle. From 7
 * on, five show and the remainder folds — so 7 shows 5 (+2 hidden) and 10 shows 5
 * (+5 hidden).
 */
export const RECENT_PREVIEW_LIMIT = 5
const RECENT_FOLD_THRESHOLD = 6

export function recentPreviewCount(total: number): number {
  return total > RECENT_FOLD_THRESHOLD ? RECENT_PREVIEW_LIMIT : total
}
