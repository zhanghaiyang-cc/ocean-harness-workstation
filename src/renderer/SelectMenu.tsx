import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from './Icons.tsx'

export interface SelectOption<T extends string | number> {
  value: T
  label: string
}

interface Props<T extends string | number> {
  value: T
  options: ReadonlyArray<SelectOption<T>>
  onChange: (value: T) => void
  disabled?: boolean
  title?: string
  /** Extra class on the trigger (e.g. compact variants). */
  className?: string
  /** Trigger width floor; the panel never opens narrower than the trigger. */
  minWidth?: number
  /** Accessible name when the trigger text alone is ambiguous. */
  ariaLabel?: string
}

interface Position {
  top: number
  left: number
  width: number
}

const GAP = 4
const EDGE = 8

/**
 * Dropdown in place of a native <select>. macOS draws the native option list
 * on top of the control itself, so it covers the trigger; this panel is portaled
 * to <body> (immune to scroll clipping) and opens below, flipping above only
 * when the viewport runs out of room.
 */
export function SelectMenu<T extends string | number>(props: Props<T>): React.JSX.Element {
  const { value, options, onChange, disabled, title, minWidth, ariaLabel } = props
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<Position | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  // Whether the panel is currently drawn above the trigger (flip result).
  const flippedRef = useRef(false)
  const current = options.find((option) => option.value === value)

  const place = (): void => {
    const rect = triggerRef.current?.getBoundingClientRect()
    if (!rect) return
    const width = Math.max(minWidth ?? rect.width, rect.width)
    const left = Math.min(rect.left, window.innerWidth - width - EDGE)
    // Keep the side the panel is currently on (flipping may have moved it above).
    const top = flippedRef.current ? rect.top - GAP - (panelRef.current?.offsetHeight ?? 0) : rect.bottom + GAP
    setPos({ top, left: Math.max(EDGE, left), width })
  }

  const openPanel = (): void => {
    flippedRef.current = false
    place()
    setOpen(true)
  }

  /** True when the trigger is still visible: inside the viewport and not clipped by a scroll ancestor. */
  const triggerVisible = (rect: DOMRect): boolean => {
    if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) {
      return false
    }
    let node = triggerRef.current?.parentElement ?? null
    while (node && node !== document.body) {
      const style = getComputedStyle(node)
      if (/(auto|scroll|hidden)/.test(style.overflowY) || /(auto|scroll|hidden)/.test(style.overflowX)) {
        const box = node.getBoundingClientRect()
        if (rect.bottom < box.top || rect.top > box.bottom || rect.right < box.left || rect.left > box.right) {
          return false
        }
      }
      node = node.parentElement
    }
    return true
  }

  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent): void => {
      const target = event.target as Node
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    // Scroll events don't bubble, so a capture listener hears every scroll in
    // the app — including unrelated ones that must not dismiss the panel.
    // Follow the trigger instead, and close only once it is scrolled out of
    // view or clipped away by its scroll container.
    const sync = (event?: Event): void => {
      // Scrolling the panel's own list must not re-anchor it.
      if (event?.target instanceof Node && panelRef.current?.contains(event.target)) return
      const rect = triggerRef.current?.getBoundingClientRect()
      if (!rect) return
      if (!triggerVisible(rect)) {
        setOpen(false)
        return
      }
      place()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', sync)
    window.addEventListener('scroll', sync, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', sync)
      window.removeEventListener('scroll', sync, true)
    }
  }, [open])

  // Flip above the trigger if the panel would overflow the viewport bottom.
  useLayoutEffect(() => {
    if (!open || !pos || !panelRef.current || !triggerRef.current) return
    const panel = panelRef.current.getBoundingClientRect()
    const trigger = triggerRef.current.getBoundingClientRect()
    if (!flippedRef.current && panel.bottom > window.innerHeight - EDGE && trigger.top - GAP - panel.height >= EDGE) {
      flippedRef.current = true
      setPos({ ...pos, top: trigger.top - GAP - panel.height })
    } else if (flippedRef.current && trigger.bottom + GAP + panel.height <= window.innerHeight - EDGE) {
      flippedRef.current = false
      setPos({ ...pos, top: trigger.bottom + GAP })
    }
  }, [open, pos])

  const choose = (next: T): void => {
    setOpen(false)
    if (next !== value) onChange(next)
  }

  return (
    <div className="select-field">
      <button
        ref={triggerRef}
        type="button"
        className={`select-trigger ${props.className ?? ''}`}
        title={title ?? current?.label}
        aria-label={ariaLabel ?? title}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => (open ? setOpen(false) : openPanel())}
      >
        <span className="select-trigger-name">{current?.label ?? String(value)}</span>
        <span className="select-trigger-caret"><Icon name="chevron-down" size={14} /></span>
      </button>

      {open &&
        pos &&
        createPortal(
          <div
            ref={panelRef}
            className="select-panel"
            role="listbox"
            style={{ top: pos.top, left: pos.left, minWidth: pos.width }}
          >
            {options.map((option) => (
              <button
                key={String(option.value)}
                type="button"
                role="option"
                aria-selected={option.value === value}
                className={`select-option ${option.value === value ? 'active' : ''}`}
                onClick={() => choose(option.value)}
              >
                <span>{option.label}</span>
                {option.value === value && <span className="tick"><Icon name="check" size={15} /></span>}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </div>
  )
}