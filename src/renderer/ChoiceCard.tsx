import { useState } from 'react'
import { Icon } from './Icons.tsx'

export interface Choice {
  id: string
  label: string
  /** Selecting this option completes the prompt (e.g. "取消"). */
  terminal?: boolean
}

interface Props {
  warning?: string
  options: Choice[]
  multiple?: boolean
  onConfirm: (selected: string[]) => void
  onDismiss?: () => void
}

/**
 * Inline choice prompt (image 4): the decision appears in the message area
 * above the composer, never off to the side. Supports single or multi select.
 */
export function ChoiceCard({ warning, options, multiple, onConfirm, onDismiss }: Props): React.JSX.Element {
  const [selected, setSelected] = useState<string[]>([])

  const toggle = (choice: Choice): void => {
    if (choice.terminal) {
      onConfirm([choice.id])
      return
    }
    if (!multiple) {
      setSelected([choice.id])
      return
    }
    setSelected((prev) =>
      prev.includes(choice.id) ? prev.filter((id) => id !== choice.id) : [...prev, choice.id],
    )
  }

  return (
    <div className="choice-card">
      <div className="choice-head">
        {warning && <span><Icon name="warning" size={15} /></span>}
        <span>{warning ?? '请选择'}</span>
        {onDismiss && (
          <button className="ghost small" style={{ marginLeft: 8 }} onClick={onDismiss} title="关闭">
            <Icon name="close" size={15} />
          </button>
        )}
      </div>
      <div className="choice-list">
        {options.map((option, index) => (
          <button
            key={option.id}
            className={`choice-option ${selected.includes(option.id) ? 'selected' : ''}`}
            onClick={() => toggle(option)}
          >
            <span className="idx">{index + 1}</span>
            <span>{option.label}</span>
            <span className="arrow"><Icon name="arrow-right" size={15} /></span>
          </button>
        ))}
      </div>
      {multiple && selected.length > 0 && (
        <div className="sheet-actions">
          <button className="primary small" onClick={() => onConfirm(selected)}>
            确认（{selected.length}）
          </button>
        </div>
      )}
    </div>
  )
}
