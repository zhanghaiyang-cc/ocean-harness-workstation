/**
 * Model / reasoning selection over ACP session config options.
 *
 * Verified against dsh 0.2.2-rc.5:
 * - `model` values are opaque selectors encoded as JSON `[provider, model]`.
 * - `model` options are grouped by provider; `reasoning_effort` options are flat.
 * - Changing the model re-computes the option set: a target that does not
 *   support reasoning drops the `reasoning_effort` option entirely. Callers must
 *   therefore re-read the returned options instead of reusing the previous value.
 */
import type { ConfigOption, ConfigOptionEntry, ModelRef } from '../../shared/types.ts'

const MODEL_ID = 'model'
const REASONING_ID = 'reasoning_effort'

export function encodeModelValue(provider: string, model: string): string {
  return JSON.stringify([provider, model])
}

export function decodeModelValue(value: string): ModelRef {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new Error(`非法的模型选项值: ${value}`)
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) {
    throw new Error(`非法的模型选项值: ${value}`)
  }
  return { provider: String(parsed[0]), model: String(parsed[1]) }
}

/**
 * Flatten either option shape into `{ value, label, group?, groupLabel? }` rows.
 * `group` keeps the provider id (the stable key callers match providers by);
 * `groupLabel` carries the human display name shown in grouped pickers.
 */
export function flattenOptions(
  entries: ConfigOptionEntry[],
): Array<{ value: string; label: string; group?: string; groupLabel?: string; description?: string }> {
  const rows: Array<{ value: string; label: string; group?: string; groupLabel?: string; description?: string }> = []
  for (const entry of entries) {
    if ('group' in entry) {
      for (const child of entry.options) {
        rows.push({
          value: child.value,
          label: child.name ?? child.value,
          group: entry.group,
          groupLabel: entry.name ?? entry.group,
          description: child.description,
        })
      }
    } else {
      rows.push({ value: entry.value, label: entry.name ?? entry.value, description: entry.description })
    }
  }
  return rows
}

export function findModelOption(options: ConfigOption[]): ConfigOption | undefined {
  return options.find((opt) => opt.id === MODEL_ID)
}

export function findReasoningOption(options: ConfigOption[]): ConfigOption | undefined {
  return options.find((opt) => opt.id === REASONING_ID)
}

/** All provider/model pairs the session currently advertises. */
export function listModelChoices(options: ConfigOption[]): ModelRef[] {
  const modelOption = findModelOption(options)
  if (!modelOption) return []
  return flattenOptions(modelOption.options)
    .map((row) => {
      try {
        return decodeModelValue(row.value)
      } catch {
        return null
      }
    })
    .filter((ref): ref is ModelRef => ref !== null)
}

/** True when the reasoning value is selectable for the current model. */
export function isReasoningValueAllowed(options: ConfigOption[], value: string): boolean {
  const reasoning = findReasoningOption(options)
  if (!reasoning) return false
  return flattenOptions(reasoning.options).some((row) => row.value === value)
}

/**
 * Drop model entries whose provider is not in `allowed`.
 *
 * DSH composes its own built-in routes (e.g. `deepseek-official`) and always
 * prepends the session's current model, so its option list is wider than what
 * the user configured. The workstation only offers providers it can actually
 * serve — the backend's authorized models plus the user's own providers.
 */
export function filterModelProviders(option: ConfigOption, allowed: Set<string>): ConfigOption {
  const kept = option.options.filter((entry) => {
    if ('group' in entry) return allowed.has(entry.group)
    try {
      return allowed.has(decodeModelValue(entry.value).provider)
    } catch {
      return false
    }
  })
  return { ...option, options: kept }
}