import type { PromptCapability } from '../shared/types.ts'
import { Icon } from './Icons.tsx'

/**
 * Chips for capabilities pinned to the message being composed. They are the
 * visible statement of "this turn should use that skill/tool", so they sit right
 * above the textarea next to file attachments.
 */
export function CapabilityChips(props: {
  capabilities: PromptCapability[]
  onRemove?: (key: string) => void
}): React.JSX.Element | null {
  if (props.capabilities.length === 0) return null
  return (
    <div className="capability-chips">
      {props.capabilities.map((item) => {
        const key = `${item.kind}:${item.id}`
        return (
          <span
            key={key}
            className={`capability-chip ${item.kind}`}
            title={item.description || item.name}
          >
            <Icon name={item.kind === 'skill' ? 'assistant' : 'tools'} size={13} />
            <span className="capability-chip-name">{item.name}</span>
            {props.onRemove && (
              <button
                type="button"
                className="capability-chip-remove"
                title="移除"
                aria-label={`移除 ${item.name}`}
                onClick={() => props.onRemove?.(key)}
              >
                ×
              </button>
            )}
          </span>
        )
      })}
    </div>
  )
}

/** Keys of the pinned set, for the「+」menu to grey out what is already chosen. */
export function capabilityKeys(capabilities: PromptCapability[]): Set<string> {
  return new Set(capabilities.map((item) => `${item.kind}:${item.id}`))
}
