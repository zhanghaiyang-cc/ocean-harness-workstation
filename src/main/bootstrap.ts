/**
 * Process entry: decides whether to load the built-in `out/main/index.js`
 * (inside app.asar) or an activated hot-update copy under userData/hot.
 *
 * Only packaged macOS builds can hot-load; dev runs, tests and the first
 * baseline installer go straight to the built-in entry. A bad hot copy must
 * never brick the app: failures clear the active marker and relaunch, and a
 * launch that never reaches `index.ts` ready state is rolled back next boot.
 */
import { app } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  canUseHotBoot,
  semverToCode,
  type ActiveHotInfo,
} from '../shared/updateVersion.ts'
import {
  clearActiveHot,
  ensureNodeModulesLink,
  hotEntryFile,
  markHotBooting,
  pruneStaleHot,
  readActiveHot,
} from './services/HotUpdatePackage.ts'

const baseVersion = app.getVersion()
const baseVersionCode = semverToCode(baseVersion) ?? 0

function loadBuiltIn(): Promise<unknown> {
  return import('./index.js')
}

async function loadHot(active: ActiveHotInfo): Promise<void> {
  const userData = app.getPath('userData')
  ensureNodeModulesLink(userData, active.versionCode, join(process.resourcesPath, 'app.asar.unpacked', 'node_modules'))
  markHotBooting(userData)
  await import(pathToFileURL(hotEntryFile(userData, active.versionCode)).href)
}

async function boot(): Promise<void> {
  if (!app.isPackaged || process.platform !== 'darwin') {
    await loadBuiltIn()
    return
  }
  const userData = app.getPath('userData')
  const active = readActiveHot(userData)
  const mainExists = active ? existsSync(hotEntryFile(userData, active.versionCode)) : false
  if (!active) {
    pruneStaleHot(userData, 0)
    await loadBuiltIn()
    return
  }
  if (active.versionCode <= baseVersionCode || active.minBaseVersionCode > baseVersionCode) {
    clearActiveHot(userData)
    pruneStaleHot(userData, 0)
    await loadBuiltIn()
    return
  }
  if (!canUseHotBoot(active, baseVersionCode, mainExists)) {
    // Previous launch of this hot copy never reached ready: roll back to built-in.
    clearActiveHot(userData)
    pruneStaleHot(userData, 0)
    await loadBuiltIn()
    return
  }
  try {
    await loadHot(active)
  } catch (error) {
    console.error('热更代码加载失败，回退内置版本', error instanceof Error ? error.message : String(error))
    clearActiveHot(userData)
    pruneStaleHot(userData, 0)
    app.relaunch()
    app.exit(0)
  }
}

void boot().catch((error) => {
  console.error('启动失败', error instanceof Error ? error.message : String(error))
  app.exit(1)
})
