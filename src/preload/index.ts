import { contextBridge, ipcRenderer, webUtils } from 'electron'

type Unsubscribe = () => void

const invoke = (channel: string, ...args: unknown[]): Promise<unknown> =>
  ipcRenderer.invoke(channel, ...args)

function subscribe(channel: string, handler: (payload: unknown) => void): Unsubscribe {
  const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => handler(payload)
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

const api = {
  invoke,
  /** Absolute host path for a File from paste/drop. Empty when Electron cannot resolve one. */
  getPathForFile: (file: File): string => webUtils.getPathForFile(file),
  onTimeline: (handler: (payload: unknown) => void) => subscribe('evt:timeline', handler),
  onTimelineReset: (handler: (payload: unknown) => void) => subscribe('evt:timelineReset', handler),
  onTaskChanged: (handler: (payload: unknown) => void) => subscribe('evt:taskChanged', handler),
  onTaskDeleted: (handler: (payload: unknown) => void) => subscribe('evt:taskDeleted', handler),
  onApproval: (handler: (payload: unknown) => void) => subscribe('evt:approval', handler),
  onStream: (handler: (payload: unknown) => void) => subscribe('evt:stream', handler),
  onTerminal: (handler: (payload: unknown) => void) => subscribe('evt:terminal', handler),
  onOpenLink: (handler: (payload: unknown) => void) => subscribe('evt:open-link', handler),
  onBrowser: (handler: (payload: unknown) => void) => subscribe('evt:browser', handler),
  onAgentPane: (handler: (payload: unknown) => void) => subscribe('evt:agent-pane', handler),
  onHandoff: (handler: (payload: unknown) => void) => subscribe('evt:handoff', handler),
  onCommunityProgress: (handler: (payload: unknown) => void) => subscribe('evt:communityProgress', handler),
  onCommunityUpdated: (handler: (payload: unknown) => void) => subscribe('evt:communityUpdated', handler),
  onPluginInstallProgress: (handler: (payload: unknown) => void) =>
    subscribe('evt:pluginInstallProgress', handler),
  onScheduleChanged: (handler: (payload: unknown) => void) => subscribe('evt:scheduleChanged', handler),
  onScheduleRun: (handler: (payload: unknown) => void) => subscribe('evt:scheduleRun', handler),
  onScheduleUnread: (handler: (payload: unknown) => void) => subscribe('evt:scheduleUnread', handler),
  onScheduleOpen: (handler: (payload: unknown) => void) => subscribe('evt:scheduleOpen', handler),
  onPlan: (handler: (payload: unknown) => void) => subscribe('evt:plan', handler),
  onAuth: (handler: (payload: unknown) => void) => subscribe('evt:auth', handler),
  onConfigSynced: (handler: (payload: unknown) => void) => subscribe('evt:configSynced', handler),
  onFileWindow: (handler: (payload: unknown) => void) => subscribe('evt:filewin', handler),
  onFileDetached: (handler: (payload: unknown) => void) => subscribe('evt:fileDetached', handler),
  onFileReturn: (handler: (payload: unknown) => void) => subscribe('evt:fileReturn', handler),
  onFileChanged: (handler: (payload: unknown) => void) => subscribe('evt:file-changed', handler),
  onUpdateProgress: (handler: (payload: unknown) => void) => subscribe('evt:updateProgress', handler),
  onOhChatRun: (handler: (payload: unknown) => void) => subscribe('evt:ohchatRun', handler),
  onOhChatRunState: (handler: (payload: unknown) => void) => subscribe('evt:ohchatRunState', handler),
  onTheme: (handler: (payload: unknown) => void) => subscribe('evt:theme', handler),
  onOverlay: (handler: (payload: unknown) => void) => subscribe('evt:overlay', handler),
}

contextBridge.exposeInMainWorld('api', api)

export type WorkstationApi = typeof api