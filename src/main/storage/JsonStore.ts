/**
 * Atomic JSON persistence. A crash mid-write must never leave a truncated file,
 * so every write goes to a sibling temp file and is renamed into place.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

export class JsonFile<T> {
  private timer: NodeJS.Timeout | null = null
  private pending: T | null = null
  private readonly path: string
  private readonly fallback: T

  constructor(path: string, fallback: T) {
    this.path = path
    this.fallback = fallback
    mkdirSync(dirname(path), { recursive: true })
  }

  read(): T {
    if (!existsSync(this.path)) return this.fallback
    try {
      return JSON.parse(readFileSync(this.path, 'utf8')) as T
    } catch {
      // A corrupt file must not brick the app; keep a copy for inspection.
      const backup = `${this.path}.corrupt-${Date.now()}`
      try {
        renameSync(this.path, backup)
      } catch {
        /* ignore */
      }
      return this.fallback
    }
  }

  write(value: T): void {
    this.pending = value
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush()
    }, 200)
  }

  flush(): void {
    if (this.pending === null) return
    const value = this.pending
    this.pending = null
    const tmp = join(dirname(this.path), `.${Date.now()}.tmp`)
    writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
    renameSync(tmp, this.path)
  }
}

/** Append-only JSONL, used for timelines so history survives app restarts. */
export class JsonlFile {
  private readonly path: string

  constructor(path: string) {
    this.path = path
    mkdirSync(dirname(path), { recursive: true })
  }

  append(record: unknown): void {
    writeFileSync(this.path, `${JSON.stringify(record)}\n`, { flag: 'a' })
  }

  /** Replace the whole log. Only for an explicit rewind that drops a tail. */
  rewrite(records: readonly unknown[]): void {
    writeFileSync(this.path, records.map((record) => `${JSON.stringify(record)}\n`).join(''))
  }

  readAll<T>(): T[] {
    if (!existsSync(this.path)) return []
    const text = readFileSync(this.path, 'utf8')
    const rows: T[] = []
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        rows.push(JSON.parse(line) as T)
      } catch {
        // Skip a torn tail line rather than losing the whole timeline.
      }
    }
    return rows
  }
}