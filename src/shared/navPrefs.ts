/**
 * Rail menu preferences: item order, hidden items and section toggles.
 * Persisted by the renderer in localStorage; this module stays pure so the
 * normalizer can be unit-tested without a DOM.
 */
export const NAV_ITEM_IDS = [
  'new-task',
  'ohchat',
  'assistant',
  'skills',
  'plugins',
  'scheduled',
  'library',
] as const

export type NavItemId = (typeof NAV_ITEM_IDS)[number]

export interface NavPrefs {
  order: NavItemId[]
  hidden: NavItemId[]
  hideRecent: boolean
  hideWorkspaces: boolean
}

export const DEFAULT_NAV_PREFS: NavPrefs = {
  order: [...NAV_ITEM_IDS],
  hidden: [],
  hideRecent: false,
  hideWorkspaces: false,
}

function isNavItemId(value: unknown): value is NavItemId {
  return typeof value === 'string' && (NAV_ITEM_IDS as readonly string[]).includes(value)
}

/**
 * Coerce stored JSON into a complete preference set: unknown ids are dropped,
 * duplicates collapse, and ids added by a later build are appended so a user
 * who reordered the menu still sees new entries.
 */
export function normalizeNavPrefs(raw: unknown): NavPrefs {
  const source = raw && typeof raw === 'object' ? (raw as Partial<NavPrefs>) : {}
  const order: NavItemId[] = []
  const seen = new Set<NavItemId>()
  for (const id of Array.isArray(source.order) ? source.order : []) {
    if (isNavItemId(id) && !seen.has(id)) {
      seen.add(id)
      order.push(id)
    }
  }
  for (const id of NAV_ITEM_IDS) {
    if (!seen.has(id)) {
      seen.add(id)
      order.push(id)
    }
  }
  const hidden = new Set<NavItemId>()
  for (const id of Array.isArray(source.hidden) ? source.hidden : []) {
    if (isNavItemId(id)) hidden.add(id)
  }
  return {
    order,
    hidden: [...hidden],
    hideRecent: source.hideRecent === true,
    hideWorkspaces: source.hideWorkspaces === true,
  }
}