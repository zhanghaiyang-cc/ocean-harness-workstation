/**
 * Workspace icon + color palettes. Icons are solid shapes (24px grid) whose
 * fill carries the workspace color: the color never paints a backing chip.
 * Some icons have a paired state (folder closed/open, pac-man shut/open)
 * chosen by the caller from UI state, e.g. whether the group is folded.
 */

import { useId } from 'react'

export type WorkspaceIconKey = 'folder' | 'pacman' | 'chip'

export interface WorkspaceIcon {
  key: WorkspaceIconKey
  label: string
}

export const WORKSPACE_ICONS: WorkspaceIcon[] = [
  { key: 'folder', label: '文件夹' },
  { key: 'pacman', label: '吃豆人' },
  { key: 'chip', label: '芯片' },
]

export const WORKSPACE_COLORS: string[] = [
  '#356a43', '#4f8a5b', '#2f7dd1', '#e0a63c', '#e0573c', '#d1479a',
  '#4b52d6', '#e8c63a', '#e07a3a', '#3aa696', '#5b8de0', '#7b8493',
  '#2b3140', '#b07be0', '#4f9a6a', '#c2453f',
]

interface PairedPaths {
  base: string[]
  alt: string[]
}
type IconPaths = string[] | PairedPaths

/**
 * Solid shapes on a 24×24 grid, matching the reference art: filled folder with
 * a tab, filled pac-man with an eye and a mouth opening to the right. A paired
 * `alt` is the open state (folder flap lifted, mouth wide open).
 */
const PATHS: Record<WorkspaceIconKey, IconPaths> = {
  folder: {
    // Closed: tab on the top-left, body below. Open: the lid is lifted and the
    // front panel drops, leaving a clear gap so the two states read apart even
    // at 20px.
    base: [
      'M3 7.5A1.5 1.5 0 0 1 4.5 6h4.3a1.5 1.5 0 0 1 1.06.44L11.5 8H19.5A1.5 1.5 0 0 1 21 9.5v8A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5z',
    ],
    alt: [
      // Lifted lid (back panel + tab) ...
      'M3 6.6A1.4 1.4 0 0 1 4.4 5.2h4.2a1.4 1.4 0 0 1 1 .42L11.2 7.2h7.4a1.4 1.4 0 0 1 1.4 1.4v1.1H3z',
      // ... and the front tray, dropped and slightly wider.
      'M3.2 10.6h17.6l-1.5 7.1a1.5 1.5 0 0 1-1.47 1.2H6.17a1.5 1.5 0 0 1-1.47-1.2z',
    ],
  },
  pacman: {
    // Mouth shut: a narrow wedge notch (~20°) that still reads at 20px. Mouth
    // open: a wide wedge (~70°). Both open to the right; the eye is a separate
    // hole punched out of the body.
    base: ['M21.5 9.9A9.5 9.5 0 1 0 21.5 14.1L12 12Z'],
    alt: ['M21.5 6.5A9.5 9.5 0 1 0 21.5 17.5L12 12Z'],
  },
  chip: [
    'M7 7h10v10H7z',
    'M10 10h4v4h-4z',
    'M9.5 3.5V7M14.5 3.5V7M9.5 17v3.5M14.5 17v3.5M3.5 9.5H7M3.5 14.5H7M17 9.5h3.5M17 14.5h3.5',
  ],
}

/** Pac-man's eye, punched out of the filled body (drawn in the page color). */
const PACMAN_EYE = { cx: 13.2, cy: 8.6, rx: 1.15, ry: 1.7 }

// Legacy keys from the old emoji palette (or removed line icons) map onto the
// surviving set so old workspaces keep a sensible glyph.
const ALIASES: Record<string, WorkspaceIconKey> = {
  cup: 'chip',
  flask: 'chip',
  gear: 'chip',
  cube: 'chip',
  spark: 'folder',
  star: 'folder',
  book: 'folder',
  leaf: 'folder',
  fish: 'pacman',
  bolt: 'pacman',
  rocket: 'pacman',
}

function resolveKey(key: string | undefined): WorkspaceIconKey {
  if (!key) return 'folder'
  if (key in PATHS) return key as WorkspaceIconKey
  return ALIASES[key] ?? 'folder'
}

/** Renders a workspace icon as colored line art; `open` picks the paired state. */
export function WorkspaceIcon({
  icon,
  color,
  open = true,
  size = 20,
}: {
  icon: string | undefined
  color: string
  open?: boolean
  size?: number
}): React.JSX.Element {
  const key = resolveKey(icon)
  const spec = PATHS[key]
  const paths = Array.isArray(spec) ? spec : open ? spec.alt : spec.base
  // Folder and pac-man are solid shapes; the chip stays line art. Colors ride
  // on `style` (not presentation attrs) so a CSS variable such as var(--accent)
  // resolves the same as a hex value.
  const solid = key === 'folder' || key === 'pacman'
  const style = solid
    ? { fill: color, stroke: 'none' }
    : { fill: 'none', stroke: color }
  // Pac-man's eye is punched out with a mask so it shows the page behind it,
  // whatever the theme background is.
  const maskId = key === 'pacman' ? `ws-eye-${useId().replace(/:/g, '')}` : undefined
  return (
    <svg
      className="ws-glyph"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      style={style}
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {maskId && (
        <mask id={maskId}>
          <rect x="0" y="0" width="24" height="24" fill="#fff" />
          <ellipse
            cx={PACMAN_EYE.cx}
            cy={PACMAN_EYE.cy}
            rx={PACMAN_EYE.rx}
            ry={PACMAN_EYE.ry}
            fill="#000"
          />
        </mask>
      )}
      <g mask={maskId ? `url(#${maskId})` : undefined}>
        {paths.map((d) => (
          <path key={d} d={d} />
        ))}
      </g>
    </svg>
  )
}

/** Fallback color when a workspace predates the color field. */
export function workspaceColor(workspace: { color?: string }): string {
  return workspace.color ?? 'var(--accent)'
}