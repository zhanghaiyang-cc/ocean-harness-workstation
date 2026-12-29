/**
 * Starred plugins, persisted next to the other user data.
 *
 * A favourite is recorded as the full card snapshot rather than just a name:
 * the community index is fetched daily and a package can be unpublished or
 * renamed, and the 收藏 page must still show what the user starred. Names are
 * the identity — re-starring the same package updates its snapshot in place.
 */
import { join } from 'node:path'
import type { FavoritePlugin } from '../../shared/types.ts'
import { JsonFile } from '../storage/JsonStore.ts'

export class PluginFavorites {
  private readonly file: JsonFile<FavoritePlugin[]>

  constructor(dataDir: string) {
    this.file = new JsonFile<FavoritePlugin[]>(join(dataDir, 'plugin-favorites.json'), [])
  }

  list(): FavoritePlugin[] {
    const rows = this.file.read()
    return Array.isArray(rows) ? rows.filter((row) => typeof row?.name === 'string') : []
  }

  has(name: string): boolean {
    return this.list().some((row) => row.name === name)
  }

  /** Star: insert at the front (newest first), or refresh an existing entry. */
  add(entry: FavoritePlugin): FavoritePlugin[] {
    const next = [entry, ...this.list().filter((row) => row.name !== entry.name)]
    this.file.write(next)
    this.file.flush()
    return next
  }

  remove(name: string): FavoritePlugin[] {
    const next = this.list().filter((row) => row.name !== name)
    this.file.write(next)
    this.file.flush()
    return next
  }

  /** Replace the whole list (used when restoring a cloud config snapshot). */
  replaceAll(entries: readonly FavoritePlugin[]): FavoritePlugin[] {
    const next = entries.filter(
      (row): row is FavoritePlugin => typeof row?.name === 'string' && row.name.length > 0,
    )
    this.file.write(next)
    this.file.flush()
    return next
  }

  toggle(entry: FavoritePlugin): { favorites: FavoritePlugin[]; starred: boolean } {
    if (this.has(entry.name)) return { favorites: this.remove(entry.name), starred: false }
    return { favorites: this.add(entry), starred: true }
  }
}