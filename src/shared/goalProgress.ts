/**
 * Parser for the model's `goal-progress` fenced block. Line format instead of
 * JSON on purpose: models mangle JSON far more often than `key: value` lines.
 * A missing or broken block never blocks execution — the caller keeps the old
 * lists and nudges the model next round.
 */

export interface GoalProgress {
  objective: string | null
  status: 'in-progress' | 'done'
  done: string[]
  todo: string[]
  note: string | null
}

const BLOCK_RE = /```goal-progress\s*\n([\s\S]*?)```/g

/** Parse the LAST goal-progress block in the text, or null when absent. */
export function parseGoalProgress(text: string): GoalProgress | null {
  if (!text) return null
  let last: string | null = null
  for (const match of text.matchAll(BLOCK_RE)) last = match[1]
  if (last === null) {
    // Bare GOAL_DONE line is the fallback completion signal.
    if (/^\s*GOAL_DONE\s*$/m.test(text)) {
      return { objective: null, status: 'done', done: [], todo: [], note: null }
    }
    return null
  }
  const progress: GoalProgress = { objective: null, status: 'in-progress', done: [], todo: [], note: null }
  let list: 'done' | 'todo' | null = null
  for (const rawLine of last.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const item = /^[-*]\s+(.*)$/.exec(line)
    if (item && list) {
      const value = item[1].trim()
      if (value) progress[list].push(value)
      continue
    }
    const kv = /^(objective|status|done|todo|note)\s*[:：]\s*(.*)$/.exec(line)
    if (!kv) continue
    const [, key, valueRaw] = kv
    const value = valueRaw.trim()
    if (key === 'objective') {
      progress.objective = value || null
      list = null
    } else if (key === 'status') {
      progress.status = value.toLowerCase().includes('done') ? 'done' : 'in-progress'
      list = null
    } else if (key === 'note') {
      progress.note = value || null
      list = null
    } else {
      list = key as 'done' | 'todo'
      // Inline single item: `done: 完成了X` counts as one entry.
      if (value) progress[list].push(value)
    }
  }
  if (/^\s*GOAL_DONE\s*$/m.test(text)) progress.status = 'done'
  return progress
}

/** Clamp a user-supplied round count into 1..100. */
export function clampRounds(value: unknown, fallback: number): number {
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n) || n < 1) return Math.min(100, Math.max(1, Math.floor(fallback) || 1))
  return Math.min(100, n)
}