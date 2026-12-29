/**
 * Encrypted-at-rest credential storage.
 *
 * Uses Electron's safeStorage (Keychain-backed on macOS). Plaintext never
 * leaves this module: callers can ask "does a key exist?" but only the child
 * process launcher receives the actual value, and only via its env.
 */
import { app, safeStorage } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

interface SecretsFile {
  /** base64 of the encrypted blob, keyed by env var name. */
  entries: Record<string, string>
}

export class SecretStore {
  private readonly path: string
  private cache: SecretsFile

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true })
    this.path = join(dataDir, 'secrets.bin')
    this.cache = this.load()
  }

  private load(): SecretsFile {
    if (!existsSync(this.path)) return { entries: {} }
    try {
      return JSON.parse(readFileSync(this.path, 'utf8')) as SecretsFile
    } catch {
      return { entries: {} }
    }
  }

  private persist(): void {
    const tmp = join(app.getPath('userData'), `.secrets-${Date.now()}.tmp`)
    writeFileSync(tmp, JSON.stringify(this.cache), 'utf8')
    renameSync(tmp, this.path)
  }

  available(): boolean {
    return safeStorage.isEncryptionAvailable()
  }

  has(key: string): boolean {
    return Boolean(this.cache.entries[key])
  }

  /** Returns the decrypted value. Only call this on the way to a child process. */
  get(key: string): string | undefined {
    const encoded = this.cache.entries[key]
    if (!encoded) return undefined
    try {
      return safeStorage.decryptString(Buffer.from(encoded, 'base64'))
    } catch {
      return undefined
    }
  }

  set(key: string, value: string): void {
    if (!value) {
      delete this.cache.entries[key]
      this.persist()
      return
    }
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('系统安全存储不可用，无法安全保存密钥')
    }
    const encrypted = safeStorage.encryptString(value)
    this.cache.entries[key] = encrypted.toString('base64')
    this.persist()
  }

  delete(key: string): void {
    delete this.cache.entries[key]
    this.persist()
  }

  /** Names only — safe to send to the renderer. */
  listKeys(): string[] {
    return Object.keys(this.cache.entries)
  }
}