/**
 * One stroke-icon family for the whole workstation.
 *
 * Every glyph shares the same grid (24×24), stroke width, and cap/join style so
 * the rail, menus, message actions and footer read as a single set instead of a
 * mix of unicode characters and hand-drawn SVGs at different weights.
 */
import type { JSX } from 'react'

export type IconName =
  | 'plus'
  | 'minus'
  | 'chat'
  | 'assistant'
  | 'tools'
  | 'plugins'
  | 'clock'
  | 'library'
  | 'archive'
  | 'pin'
  | 'trash'
  | 'pencil'
  | 'settings'
  | 'logout'
  | 'login'
  | 'copy'
  | 'branch'
  | 'download'
  | 'search'
  | 'filter'
  | 'more'
  | 'chevron-left'
  | 'chevron-right'
  | 'chevron-down'
  | 'chevron-up'
  | 'close'
  | 'globe'
  | 'terminal'
  | 'info'
  | 'theme'
  | 'check'
  | 'warning'
  | 'arrow-right'
  | 'arrow-up'
  | 'arrow-down'
  | 'stop'
  | 'bolt'
  | 'shield'
  | 'folder'
  | 'grip'
  | 'target'
  | 'calendar'
  | 'refresh'
  | 'smartphone'
  | 'rotate'

interface IconProps {
  name: IconName
  size?: number
  className?: string
  strokeWidth?: number
}

/** Shared frame: a 24-unit grid keeps every glyph optically the same size. */
export function Icon({ name, size = 18, className, strokeWidth = 1.75 }: IconProps): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      {glyph(name)}
    </svg>
  )
}

function glyph(name: IconName): JSX.Element {
  switch (name) {
    case 'plus':
      return (
        <>
          <line x1="12" y1="5" x2="12" y2="19" />
          <line x1="5" y1="12" x2="19" y2="12" />
        </>
      )
    case 'minus':
      return <line x1="5" y1="12" x2="19" y2="12" />
    case 'chat':
      return (
        <>
          <path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5c-1.5 0-3-.4-4.2-1.1L3 20l1.1-5.3A8.5 8.5 0 1 1 21 11.5z" />
        </>
      )
    case 'assistant':
      return (
        <>
          <path d="M12 3.5l1.7 4.3L18 9.5l-4.3 1.7L12 15.5l-1.7-4.3L6 9.5l4.3-1.7z" />
          <path d="M18.5 14.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z" />
        </>
      )
    case 'tools':
      return (
        <path d="M14.7 6.3a4 4 0 0 0-5.3 5.1l-6 6a1.5 1.5 0 0 0 2.1 2.1l6-6a4 4 0 0 0 5.1-5.3l-2.3 2.3-1.9-1.9z" />
      )
    case 'plugins':
      return (
        <>
          <rect x="4" y="4" width="6" height="6" rx="1.4" />
          <rect x="14" y="4" width="6" height="6" rx="1.4" />
          <rect x="4" y="14" width="6" height="6" rx="1.4" />
          <rect x="14" y="14" width="6" height="6" rx="1.4" />
        </>
      )
    case 'clock':
      return (
        <>
          <circle cx="12" cy="12" r="8" />
          <path d="M12 7.5V12l3 2" />
        </>
      )
    case 'library':
      return (
        <>
          <path d="M12 3l9 5-9 5-9-5z" />
          <path d="M3 13l9 5 9-5" />
          <path d="M3 17.5l9 5 9-5" />
        </>
      )
    case 'archive':
      return (
        <>
          <rect x="3.5" y="4" width="17" height="4" rx="1" />
          <path d="M5 8v10.5a1.5 1.5 0 0 0 1.5 1.5h11a1.5 1.5 0 0 0 1.5-1.5V8" />
          <path d="M10 12h4" />
        </>
      )
    case 'pin':
      return (
        <>
          <path d="M12 17v5" />
          <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
        </>
      )
    case 'trash':
      return (
        <>
          <path d="M4 7h16" />
          <path d="M9 7V5.5A1.5 1.5 0 0 1 10.5 4h3A1.5 1.5 0 0 1 15 5.5V7" />
          <path d="M6 7l1 12a1.5 1.5 0 0 0 1.5 1.4h7A1.5 1.5 0 0 0 17 19l1-12" />
          <path d="M10 11v5" />
          <path d="M14 11v5" />
        </>
      )
    case 'pencil':
      return (
        <>
          <path d="M5 20h3L19.5 8.5a2.1 2.1 0 0 0-3-3L5 17z" />
          <path d="M13.5 8.5l3 3" />
        </>
      )
    case 'settings':
      return (
        <>
          <circle cx="12" cy="12" r="3" />
          <path d="M12 3v2.5 M12 18.5V21 M3 12h2.5 M18.5 12H21 M5.6 5.6l1.8 1.8 M16.6 16.6l1.8 1.8 M18.4 5.6l-1.8 1.8 M7.4 16.6l-1.8 1.8" />
        </>
      )
    case 'logout':
      return (
        <>
          <path d="M12 3v9" />
          <path d="M6.5 6.5a7.5 7.5 0 1 0 11 0" />
        </>
      )
    case 'login':
      return (
        <>
          <path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4" />
          <path d="M10 16l4-4-4-4" />
          <path d="M14 12H4.5" />
        </>
      )
    case 'copy':
      return (
        <>
          <rect x="8.5" y="8.5" width="10" height="10" rx="2" />
          <path d="M15.5 8.5V6.5A1.5 1.5 0 0 0 14 5H6.5A1.5 1.5 0 0 0 5 6.5V14a1.5 1.5 0 0 0 1.5 1.5h2" />
        </>
      )
    case 'branch':
      return (
        <>
          <circle cx="7" cy="5.5" r="2" />
          <circle cx="7" cy="18.5" r="2" />
          <circle cx="17" cy="7.5" r="2" />
          <path d="M7 7.5v9" />
          <path d="M17 9.5c0 4.5-5 3.5-5 9" />
        </>
      )
    case 'download':
      return (
        <>
          <path d="M12 4v11" />
          <path d="M7.5 10.5L12 15l4.5-4.5" />
          <path d="M5 20h14" />
        </>
      )
    case 'search':
      return (
        <>
          <circle cx="11" cy="11" r="7" />
          <line x1="16.5" y1="16.5" x2="21" y2="21" />
        </>
      )
    case 'filter':
      return <path d="M4 5h16l-6 7.2V19l-4-2.2v-4.6z" />
    case 'more':
      return (
        <>
          <circle cx="5.5" cy="12" r="1.3" fill="currentColor" stroke="none" />
          <circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none" />
          <circle cx="18.5" cy="12" r="1.3" fill="currentColor" stroke="none" />
        </>
      )
    case 'chevron-left':
      return <path d="M15 6l-6 6 6 6" />
    case 'chevron-right':
      return <path d="M9 6l6 6-6 6" />
    case 'chevron-down':
      return <path d="M6 9l6 6 6-6" />
    case 'chevron-up':
      return <path d="M6 15l6-6 6 6" />
    case 'close':
      return (
        <>
          <line x1="6" y1="6" x2="18" y2="18" />
          <line x1="18" y1="6" x2="6" y2="18" />
        </>
      )
    case 'globe':
      return (
        <>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M3.5 12h17" />
          <path d="M12 3.5c2.6 2.4 2.6 14.6 0 17c-2.6-2.4-2.6-14.6 0-17z" />
        </>
      )
    case 'terminal':
      return (
        <>
          <rect x="3" y="4.5" width="18" height="15" rx="2" />
          <path d="M7 9.5l3 3-3 3" />
          <path d="M13 15.5h4" />
        </>
      )
    case 'info':
      return (
        <>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M12 11v5" />
          <circle cx="12" cy="7.8" r="0.9" fill="currentColor" stroke="none" />
        </>
      )
    case 'theme':
      return (
        <>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M12 3.5a8.5 8.5 0 0 0 0 17z" fill="currentColor" stroke="none" />
        </>
      )
    case 'check':
      return <path d="M5 12.5l4.5 4.5L19 7" />
    case 'warning':
      return (
        <>
          <path d="M12 3.5l9 16H3z" />
          <path d="M12 10v4" />
          <circle cx="12" cy="16.6" r="0.9" fill="currentColor" stroke="none" />
        </>
      )
    case 'arrow-right':
      return (
        <>
          <path d="M4 12h15" />
          <path d="M13 6l6 6-6 6" />
        </>
      )
    case 'arrow-up':
      return (
        <>
          <path d="M12 19V5" />
          <path d="M6 11l6-6 6 6" />
        </>
      )
    case 'arrow-down':
      return (
        <>
          <path d="M12 5v14" />
          <path d="M6 13l6 6 6-6" />
        </>
      )
    case 'stop':
      return <rect x="6.5" y="6.5" width="11" height="11" rx="2.2" fill="currentColor" stroke="none" />
    case 'bolt':
      return <path d="M13 2.5L5 13.5h5.5L10 21.5l8-11h-5.5z" />
    case 'shield':
      return (
        <>
          <path d="M12 3l7 2.5v5.5c0 4.4-3 7.6-7 9-4-1.4-7-4.6-7-9V5.5z" />
          <path d="M9 12l2 2 4-4" />
        </>
      )
    case 'folder':
      return <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4l2 2.5h7A1.5 1.5 0 0 1 19 9v8.5A1.5 1.5 0 0 1 17.5 19h-13A1.5 1.5 0 0 1 3 17.5z" />
    case 'grip':
      return (
        <>
          <circle cx="9" cy="6" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="15" cy="6" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="9" cy="12" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="15" cy="12" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="9" cy="18" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="15" cy="18" r="1.2" fill="currentColor" stroke="none" />
        </>
      )
    case 'target':
      return (
        <>
          <circle cx="12" cy="12" r="8.5" />
          <circle cx="12" cy="12" r="4.5" />
          <circle cx="12" cy="12" r="1" fill="currentColor" stroke="none" />
        </>
      )
    case 'calendar':
      return (
        <>
          <rect x="3.5" y="5" width="17" height="15.5" rx="2" />
          <path d="M3.5 9.5h17" />
          <path d="M8 3.5V6.5" />
          <path d="M16 3.5V6.5" />
        </>
      )
    case 'refresh':
      return (
        <>
          <path d="M20 11.5a8 8 0 1 0-2.3 6.2" />
          <path d="M20 4.5v6h-6" />
        </>
      )
    case 'smartphone':
      return (
        <>
          <rect x="6.5" y="2.5" width="11" height="19" rx="2.2" />
          <path d="M10.5 18.5h3" />
        </>
      )
    case 'rotate':
      return (
        <>
          <rect x="7.5" y="7" width="9" height="13" rx="1.8" />
          <path d="M4.5 9.5a8 8 0 0 1 13.5-4.2" />
          <path d="M18 2.5v3.8h-3.8" />
          <path d="M19.5 14.5a8 8 0 0 1-13.5 4.2" />
          <path d="M6 21.5v-3.8h3.8" />
        </>
      )
  }
}