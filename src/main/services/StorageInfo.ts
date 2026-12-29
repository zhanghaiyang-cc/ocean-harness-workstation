/**
 * Report the cache directory footprint and free space so the settings page can
 * show "used / total" without shelling out per render.
 */
import { existsSync, readdirSync, statfsSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

function dirSizeSync(root: string): number {
  let total = 0
  const walk = (dir: string): void => {
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = `${dir}/${entry.name}`
      try {
        if (entry.isDirectory()) walk(full)
        else if (entry.isFile()) total += statSync(full).size
      } catch {
        /* skip unreadable */
      }
    }
  }
  walk(root)
  return total
}

export interface StorageInfo {
  cacheDir: string
  usedBytes: number
  totalBytes: number
  freeBytes: number
}

export function getStorageInfo(cacheDir: string): StorageInfo {
  let usedBytes = 0
  try {
    usedBytes = dirSizeSync(cacheDir)
  } catch {
    usedBytes = 0
  }

  // The cache dir may not exist yet; walk up to a parent that does so the disk
  // totals are still meaningful.
  let probe = cacheDir
  while (probe.length > 1 && !existsSync(probe)) probe = dirname(probe)

  let totalBytes = 0
  let freeBytes = 0
  try {
    const stat = statfsSync(probe)
    totalBytes = Number(stat.blocks) * Number(stat.bsize)
    freeBytes = Number(stat.bavail) * Number(stat.bsize)
  } catch {
    /* unsupported filesystem */
  }
  return { cacheDir, usedBytes, totalBytes, freeBytes }
}
