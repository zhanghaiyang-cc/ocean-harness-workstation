import { flattenOptions } from '../main/acp/modelControl.ts'
import { invoke, CMD } from './store.ts'
import type { ProviderSetting } from '../shared/types.ts'

export interface ModelChoice {
  value: string
  label: string
  /** Provider id (stable key) — used to tell 默认 vs 自定义 apart. */
  group?: string
  /** Provider display name for grouped dropdowns. */
  groupLabel?: string
}

/**
 * Ask DSH which provider/model pairs exist. Costs no tokens: a session that is
 * never prompted still returns its config options.
 */
export async function newTaskModelChoices(): Promise<ModelChoice[]> {
  const options = await invoke<Array<{ id: string; options: unknown[] }>>(CMD.modelChoices)
  const settings = await invoke<{ providers?: ProviderSetting[] }>(CMD.getSettings)
  const model = options.find((option) => option.id === 'model')
  if (!model) return []
  const rows = flattenOptions(model.options as never)
  const hidden = hiddenModels(settings.providers ?? [])
  return rows.filter((row) => !hidden.has(row.value))
}

/** Selector values whose 显示状态 is off; keep them out of the pickers only. */
export function hiddenModels(providers: ProviderSetting[]): Set<string> {
  const hidden = new Set<string>()
  for (const provider of providers) {
    for (const [model, pref] of Object.entries(provider.modelPrefs ?? {})) {
      if (pref.visible === false) hidden.add(JSON.stringify([provider.id, model]))
    }
  }
  return hidden
}

/** Electron wraps thrown IPC errors as `Error invoking remote method 'x': Error: …`. */
export function modelChoicesErrorText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return message.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '')
}
