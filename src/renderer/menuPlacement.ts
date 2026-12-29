/**
 * Placement for the fixed-position popovers anchored to a sidebar row.
 *
 * Both the session and workspace menus render at a fixed coordinate derived from
 * their trigger's rect. Near the bottom of the window a downward menu would be
 * clipped, so it flips above the trigger. If neither side can hold it, it pins to
 * the roomier side and is clamped to the viewport; CSS caps the height as a last
 * resort. Pure math lives in `menuTop` so it can be tested without a DOM.
 */
import { useLayoutEffect, useRef, useState } from 'react'

export interface MenuAnchor {
  top: number
  bottom: number
  right: number
}

/** Menu width, mirrored by `.session-menu` in tokens.css. */
export const MENU_WIDTH = 168
const EDGE = 8
const GAP = 4

/**
 * Vertical top for a menu of `height` anchored to `anchor`.
 * @returns the preferred top: below the trigger, flipped above when the bottom
 *   would overflow, else clamped into `[EDGE, viewportHeight - EDGE - height]`.
 */
export function menuTop(
  anchor: Pick<MenuAnchor, 'top' | 'bottom'>,
  height: number,
  viewportHeight: number,
): number {
  const down = anchor.bottom + GAP
  const up = anchor.top - GAP - height
  const fitsDown = down + height <= viewportHeight - EDGE
  const fitsUp = up >= EDGE
  let top: number
  if (fitsDown) top = down
  else if (fitsUp) top = up
  // Neither side fits: pick the side with more room, then clamp.
  else top = anchor.bottom <= viewportHeight / 2 ? down : up
  return Math.max(EDGE, Math.min(top, viewportHeight - EDGE - height))
}

/** Horizontal left for a right-aligned row: grow leftwards from the trigger edge. */
export function menuLeft(right: number, viewportWidth: number): number {
  return Math.max(EDGE, Math.min(right - MENU_WIDTH, viewportWidth - MENU_WIDTH - EDGE))
}

export function useAnchoredMenu(anchor: MenuAnchor): {
  menuRef: React.RefObject<HTMLDivElement | null>
  style: { top: number; left: number }
} {
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [top, setTop] = useState(anchor.bottom + GAP)

  useLayoutEffect(() => {
    const menu = menuRef.current
    if (!menu) return
    const next = menuTop(anchor, menu.offsetHeight, window.innerHeight)
    if (next !== top) setTop(next)
  }, [anchor.top, anchor.bottom, top])

  return { menuRef, style: { top, left: menuLeft(anchor.right, window.innerWidth) } }
}
