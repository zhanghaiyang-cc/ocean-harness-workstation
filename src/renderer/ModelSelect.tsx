import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { decodeModelValue } from '../main/acp/modelControl.ts'
import type { ModelChoice } from './modelOptions.ts'
import type { PublicSettings } from './store.ts'
import { ModelManagerDialog } from './ModelManagerDialog.tsx'
import { Icon } from './Icons.tsx'

interface Props {
  value: string
  onChange: (value: string) => void
  choices: ModelChoice[]
  disabled?: boolean
  title?: string
  /** Settings for the 模型管理 sheet; without it no manage entry is shown. */
  settings?: PublicSettings | null
  /** Re-fetch pickers after model preferences change. */
  onManaged?: () => Promise<void>
  /** Preferred direction; flips when the viewport has no room on that side. */
  placement?: 'up' | 'down'
  /** Why the model catalog failed to load; shown instead of the login hint. */
  error?: string | null
}

type Tab = 'default' | 'custom'

const PANEL_WIDTH = 300
const GAP = 6
const EDGE = 8

interface Position {
  place: 'up' | 'down'
  left: number
  /** Trigger edge the panel hangs off: its bottom when down, its top when up. */
  anchor: number
}

/**
 * Model picker as a popover (not a native select): 「默认」holds the models the
 * OceanHarness backend pulled for this key, 「自定义」holds the user's own
 * providers. 模型管理 sits at the panel's lower-left, matching the app's flow.
 * No "default" sentinel: a task always runs a concrete model.
 *
 * The panel is portaled to <body> so a scroll container (settings lists) can't
 * clip it; it opens below the trigger and flips above only when the viewport
 * runs out of room.
 */
export function ModelSelect(props: Props): React.JSX.Element {
  const { value, onChange, choices, disabled, title } = props
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<Position | null>(null)
  const [managing, setManaging] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  // The side the panel actually opened on (flipping may override the preference).
  const placeRef = useRef<'up' | 'down'>(props.placement ?? 'down')

  // Which providers are the managed backend's; everything else is the user's.
  const managedIds = useMemo(() => {
    const ids = new Set<string>()
    for (const provider of props.settings?.providers ?? []) {
      if (provider.managed) ids.add(provider.id)
    }
    return ids
  }, [props.settings])

  const isManagedProvider = (provider: string): boolean =>
    managedIds.size === 0 ? provider === 'ocean-harness' : managedIds.has(provider)

  const isDefault = (choice: ModelChoice): boolean => {
    try {
      const model = decodeModelValue(choice.value)
      // `group` is the provider id from ACP; match it against managed providers.
      const provider = choice.group ?? model.provider
      return isManagedProvider(provider)
    } catch {
      return false
    }
  }

  const defaults = choices.filter(isDefault)
  const customs = choices.filter((choice) => !isDefault(choice))

  // Open on the tab of the model's category even before the catalog arrives
  // (the provider id is encoded in the value); with no selection yet, prefer 默认.
  const initialTab = (): Tab => {
    try {
      if (value) {
        const model = decodeModelValue(value)
        const current = choices.find((choice) => choice.value === value)
        const provider = current?.group ?? model.provider
        return isManagedProvider(provider) ? 'default' : 'custom'
      }
    } catch {
      /* legacy or blank value falls through */
    }
    if (defaults.length > 0 || props.error) return 'default'
    if (customs.length > 0) return 'custom'
    return 'default'
  }
  const [tab, setTab] = useState<Tab>('default')
  const currentLabel = labelOf(value)

  const computePos = (rect: DOMRect): Position => {
    const place = placeRef.current
    const left = Math.min(Math.max(EDGE, rect.right - PANEL_WIDTH), window.innerWidth - PANEL_WIDTH - EDGE)
    return { place, left, anchor: place === 'up' ? rect.top : rect.bottom }
  }

  const openPanel = (): void => {
    const rect = triggerRef.current?.getBoundingClientRect()
    if (!rect) return
    placeRef.current = props.placement ?? 'down'
    setPos(computePos(rect))
    setTab(initialTab())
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
    // the app — including unrelated ones (a transcript streaming behind the
    // settings overlay, trackpad inertia elsewhere) that must not dismiss the
    // panel. Follow the trigger instead, and close only once it is scrolled
    // out of view or clipped away by its scroll container.
    const sync = (event?: Event): void => {
      // Scrolling the panel's own list must not re-anchor it.
      if (event?.target instanceof Node && panelRef.current?.contains(event.target)) return
      const rect = triggerRef.current?.getBoundingClientRect()
      if (!rect) return
      if (!triggerVisible(rect)) {
        setOpen(false)
        return
      }
      setPos(computePos(rect))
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

  // Flip to the other side when the preferred one would overflow the viewport.
  useLayoutEffect(() => {
    if (!open || !pos || !panelRef.current || !triggerRef.current) return
    const panel = panelRef.current.getBoundingClientRect()
    const trigger = triggerRef.current.getBoundingClientRect()
    if (pos.place === 'down') {
      const fitsAbove = trigger.top - GAP - panel.height >= EDGE
      if (panel.bottom > window.innerHeight - EDGE && fitsAbove) {
        placeRef.current = 'up'
        setPos({ place: 'up', left: pos.left, anchor: trigger.top })
      }
    } else {
      const fitsBelow = trigger.bottom + GAP + panel.height <= window.innerHeight - EDGE
      if (panel.top < EDGE && fitsBelow) {
        placeRef.current = 'down'
        setPos({ place: 'down', left: pos.left, anchor: trigger.bottom })
      }
    }
  }, [open, pos])

  const rows = tab === 'default' ? defaults : customs

  const choose = (next: string): void => {
    setOpen(false)
    if (next !== value) onChange(next)
  }

  return (
    <div className="model-picker">
      <button
        ref={triggerRef}
        className="model-picker-trigger"
        title={title ?? '选择模型'}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => {
          if (disabled) return
          if (open) setOpen(false)
          else openPanel()
        }}
      >
        <span className="model-picker-ico"><Icon name="bolt" size={15} /></span>
        <span className="model-picker-name">{currentLabel}</span>
        <span className="model-picker-caret"><Icon name="chevron-down" size={14} /></span>
      </button>

      {open &&
        pos &&
        createPortal(
          <div
            ref={panelRef}
            className="model-picker-panel"
            role="listbox"
            style={
              pos.place === 'down'
                ? { top: pos.anchor + GAP, left: pos.left }
                : { bottom: window.innerHeight - pos.anchor + GAP, left: pos.left }
            }
          >
            <div className="model-picker-tabs">
              <button
                className={`model-picker-tab ${tab === 'default' ? 'active' : ''}`}
                onClick={() => setTab('default')}
              >
                默认
              </button>
              <button
                className={`model-picker-tab ${tab === 'custom' ? 'active' : ''}`}
                onClick={() => setTab('custom')}
              >
                自定义
              </button>
            </div>
            <div className="model-picker-list">
              {rows.length === 0 ? (
                <div className="model-picker-empty">
                  {props.error && tab === 'default'
                    ? `模型列表加载失败：${props.error}`
                    : tab === 'default' ? '登录 OceanHarness 后可选用后台授权的模型。' : '还没有自定义模型，点下方「模型管理」添加。'}
                </div>
              ) : (
                rows.map((choice) => (
                  <button
                    key={choice.value}
                    className={`model-picker-row ${choice.value === value ? 'active' : ''}`}
                    onClick={() => choose(choice.value)}
                  >
                    <span className="model-picker-row-ico"><Icon name="bolt" size={14} /></span>
                    <span className="model-picker-row-name">{choice.label}</span>
                    {choice.value === value && <span className="tick"><Icon name="check" size={15} /></span>}
                  </button>
                ))
              )}
            </div>
            {props.settings !== undefined && (
              <>
                <div className="model-picker-sep" />
                <button
                  className="model-picker-manage"
                  onClick={() => {
                    setOpen(false)
                    setManaging(true)
                  }}
                >
                  <span className="ico"><Icon name="settings" size={16} /></span>
                  模型管理
                </button>
              </>
            )}
          </div>,
          document.body,
        )}

      {managing && (
        <ModelManagerDialog
          settings={props.settings ?? null}
          onClose={() => setManaging(false)}
          onSaved={async () => {
            if (props.onManaged) await props.onManaged()
          }}
        />
      )}
    </div>
  )
}

function labelOf(value: string): string {
  try {
    const model = decodeModelValue(value)
    return model.model
  } catch {
    return value
  }
}

/** Dropdown value for a task's current model; '' only appears for legacy tasks. */
export function valueOfModel(model: { provider: string; model: string } | null): string {
  return model ? JSON.stringify([model.provider, model.model]) : ''
}

export function decodeModelRef(value: string): { provider: string; model: string } {
  return decodeModelValue(value)
}
