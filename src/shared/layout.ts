/**
 * Column widths for the three-pane shell. The two side columns are adjustable
 * with no fixed maximum; only the chat column has a hard floor, so widening one
 * side always gives way there instead of letting chat bleed under a neighbour.
 */

export const SIDEBAR_MIN = 160
export const SIDEBAR_DEFAULT = 272
export const PANEL_MIN = 360
export const PANEL_DEFAULT = 460
export const MAIN_MIN = 360
/** Each side of the git split keeps at least this much. */
export const GIT_DETAIL_MIN = 240
/** Dragging the rail narrower than this folds it instead of squeezing. */
export const SIDEBAR_COLLAPSE_AT = 160

export interface WidthInput {
  viewport: number
  sidebarOpen: boolean
  drawerOpen: boolean
  /** The user's saved rail width (preference, may exceed what fits). */
  sidebarWidth: number
  /** The user's saved panel width (preference, may exceed what fits). */
  panelWidth: number
}

export interface Widths {
  /** Rail width actually rendered this frame. */
  sidebar: number
  /** Panel width actually rendered this frame. */
  panel: number
  /** Upper bound the panel drag can reach right now. */
  panelMax: number
  /** Upper bound the rail drag can reach right now. */
  sidebarMax: number
}

/**
 * Resolve displayed widths from the saved preferences and the current window.
 * The rail reserves its budget first, the panel takes what is left, and both
 * are capped so `rail + panel <= viewport - MAIN_MIN`. Saved widths are not
 * mutated: a narrow window just renders them smaller and a wide one restores.
 */
export function resolveWidths(input: WidthInput): Widths {
  const { viewport, sidebarOpen, drawerOpen, sidebarWidth, panelWidth } = input

  // The rail reserves its budget first, capped so a panel-sized hole plus the
  // chat's floor always remain. Then the panel takes what is left.
  const sidebarMaxByPanel = drawerOpen ? viewport - MAIN_MIN - PANEL_MIN : viewport - MAIN_MIN
  const sidebarMax = sidebarOpen ? Math.max(SIDEBAR_MIN, sidebarMaxByPanel) : 0
  const sidebar = sidebarOpen ? Math.min(sidebarWidth, sidebarMax) : 0

  const panelMax = drawerOpen ? Math.max(PANEL_MIN, viewport - sidebar - MAIN_MIN) : 0
  const panel = drawerOpen ? Math.min(panelWidth, panelMax) : 0

  return { sidebar, panel, panelMax, sidebarMax }
}

/** Detail-pane width in the git split: no fixed maximum, the graph keeps
 *  GIT_DETAIL_MIN for itself. */
export function resolveGitDetailWidth(
  saved: number | null,
  splitWidth: number,
): { width: number; max: number } {
  const max = Math.max(GIT_DETAIL_MIN, splitWidth - GIT_DETAIL_MIN)
  const width = saved === null ? Math.min(max, Math.max(GIT_DETAIL_MIN, Math.round(splitWidth * 0.46))) : Math.min(saved, max)
  return { width, max }
}