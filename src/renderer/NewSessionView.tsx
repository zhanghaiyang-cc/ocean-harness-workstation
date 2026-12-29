import { useEffect, useState } from 'react'
import type { ModelRef, PermissionMode, PromptAttachment, PromptCapability, Workspace } from '../shared/types.ts'
import { foldersOf } from '../shared/types.ts'
import type { ModelChoice } from './modelOptions.ts'
import { GitBranchBadge } from './GitBranchBadge.tsx'
import { ModelSelect, decodeModelRef } from './ModelSelect.tsx'
import { PermissionSelect } from './PermissionSelect.tsx'
import { providerModelAcceptsImages } from '../shared/modelVision.ts'
import { WorkspacePicker } from './WorkspacePicker.tsx'
import { Icon } from './Icons.tsx'
import { AttachMenu } from './AttachMenu.tsx'
import { CapabilityChips, capabilityKeys } from './CapabilityChips.tsx'
import { ImageLightbox, ImageThumb } from './ImageAttachments.tsx'
import {
  basenameOf,
  filesFromTransfer,
  mergeAttachments,
  resolveFiles,
  type AttachmentInput,
} from './attachments.ts'
import { pickFiles, type PublicSettings } from './store.ts'

interface Props {
  workspaces: Workspace[]
  /** Workspace preselected by the caller; null means the default route. */
  workspaceId: string | null
  onWorkspaceChange: (id: string | null) => void
  choices: ModelChoice[]
  /** Why the model catalog failed to load; replaces the "please login" hint. */
  choicesError?: string | null
  /** Model inherited from the current/recent session, preselected when offered. */
  preferred?: ModelRef | null
  /** Saved default, used when no session carries a usable model. */
  fallback?: ModelRef | null
  /** Permission mode inherited from the current/recent session. */
  preferredPermission?: PermissionMode
  /** Settings for the 模型管理 sheet. */
  settings?: PublicSettings | null
  /** Re-fetch pickers after model preferences change. */
  onModelsManaged?: () => Promise<void>
  onCancel: () => void
  onAddWorkspace: () => void
  /** Opens the create-workspace dialog (icon + color picker). */
  onNewWorkspace: () => void
  topActions?: React.ReactNode
  trailActions?: React.ReactNode
  onCreate: (input: {
    workspaceId: string | null
    title: string
    goal: string
    model: ModelRef | null
    mcpServerIds: string[] | null
    permissionMode: PermissionMode
    planMode?: boolean
    goalMode?: boolean
    goalRounds?: number
    attachments?: PromptAttachment[]
    capabilities?: PromptCapability[]
  }) => Promise<void>
  /** 计划模式：输入框「+」开启，发送时走 plan:create。 */
  planMode?: boolean
  onTogglePlan?: () => void
  /** 目标模式：输入框「+」开启，发送时走 goal:create。 */
  goalMode?: boolean
  goalRounds?: number
  onToggleGoal?: () => void
  onGoalRounds?: (rounds: number) => void
}

function initialModel(
  choices: ModelChoice[],
  preferred?: ModelRef | null,
  fallback?: ModelRef | null,
): string {
  for (const candidate of [preferred, fallback]) {
    if (!candidate) continue
    const wanted = JSON.stringify([candidate.provider, candidate.model])
    if (choices.some((choice) => choice.value === wanted)) return wanted
  }
  return choices[0]?.value ?? ''
}

/**
 * New session lives in the message area (not a modal), matching the app's
 * home screen: headline, suggestion chips, and the composer inline.
 */
export function NewSessionView(props: Props): React.JSX.Element {
  const [goal, setGoal] = useState('')
  const [attachments, setAttachments] = useState<PromptAttachment[]>([])
  const [capabilities, setCapabilities] = useState<PromptCapability[]>([])
  const [viewerIndex, setViewerIndex] = useState<number | null>(null)
  // No "default" entry: preselect the model the current/recent session used, then
  // the saved default, else the first model, so every task runs a concrete
  // provider/model instead of inheriting DSH's built-in route.
  const [modelValue, setModelValue] = useState(() =>
    initialModel(props.choices, props.preferred, props.fallback),
  )
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(
    () => props.preferredPermission ?? 'auto',
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // A workspace is optional: a plain conversation can start with none. A model
  // is required — without one the task has no authorized route to run on.
  const canSubmit = Boolean(
    (goal.trim() || attachments.length > 0) && (props.planMode || props.goalMode || modelValue) && !busy,
  )

  const pinCapability = (capability: PromptCapability): void => {
    setCapabilities((prev) => {
      const key = `${capability.kind}:${capability.id}`
      if (prev.some((item) => `${item.kind}:${item.id}` === key)) return prev
      return [...prev, capability]
    })
    setError(null)
  }

  const unpinCapability = (key: string): void => {
    setCapabilities((prev) => prev.filter((item) => `${item.kind}:${item.id}` !== key))
  }

  // The catalog loads after mount; adopt a candidate once it arrives.
  useEffect(() => {
    if (!modelValue) setModelValue(initialModel(props.choices, props.preferred, props.fallback))
  }, [props.choices, props.preferred, props.fallback, modelValue])

  const addPaths = (items: AttachmentInput[]): void => {
    if (items.length === 0) return
    setAttachments((prev) => mergeAttachments(prev, items))
    setError(null)
  }

  const addFiles = async (files: File[]): Promise<void> => {
    const { items, error: stagingError } = await resolveFiles(files, window.api.getPathForFile)
    addPaths(items)
    if (stagingError) setError(stagingError.message)
  }

  const chooseFiles = async (defaultPath?: string): Promise<void> => {
    try {
      const paths = await pickFiles(defaultPath)
      addPaths(paths.map((path) => ({ path, name: basenameOf(path) })))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const submit = async (): Promise<void> => {
    if (!canSubmit) return
    // The plan orchestrator drives its own stage prompts and never sends the
    // attachments or pinned capabilities, so refuse instead of dropping them.
    if (props.planMode && (attachments.length > 0 || capabilities.length > 0)) {
      setError('计划模式暂不支持附件或技能/工具选择，请先移除或关闭计划模式。')
      return
    }
    if (props.goalMode && (attachments.length > 0 || capabilities.length > 0)) {
      setError('目标模式暂不支持附件或技能/工具选择，请先移除或关闭目标模式。')
      return
    }
    // DSH refuses inline images on a route not declared vision-capable; catch it
    // here so the first turn is not wasted on a guaranteed failure.
    const hasImage = attachments.some((att) => att.kind === 'image')
    const chosen = modelValue ? decodeModelRef(modelValue) : null
    if (hasImage && props.settings && !providerModelAcceptsImages(props.settings.providers, chosen)) {
      setError('当前模型不支持图片输入。请切换到支持图片的模型，或在模型管理里为该模型开启图片输入。')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const model = modelValue ? decodeModelRef(modelValue) : null
      const text = goal.trim()
      await props.onCreate({
        workspaceId: props.workspaceId ?? null,
        // An image-only prompt would otherwise leave the session untitled.
        title: text ? '' : `附件：${attachments[0].name}`,
        goal: text,
        model,
        mcpServerIds: null,
        permissionMode,
        ...(props.planMode ? { planMode: true } : {}),
        ...(props.goalMode ? { goalMode: true, goalRounds: props.goalRounds ?? 3 } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(capabilities.length > 0 ? { capabilities } : {}),
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  // The picked group pins the git badge here; folders that are not git repos
  // simply render no badge, same as a running session.
  const picked = props.workspaceId
    ? (props.workspaces.find((workspace) => workspace.id === props.workspaceId) ?? null)
    : null
  const pickedFolders = picked ? foldersOf(picked) : []
  const pickedKey = picked?.id ?? ''
  const images = attachments.filter((att) => att.kind === 'image')

  return (
    <main className="main">
      <header className="topbar">
        {props.topActions}
        <span className="doc-title">新会话</span>
        <span style={{ flex: 1 }} />
        {props.trailActions}
      </header>

      <div className="hero">
        <h1>WorkStation, 我帮你</h1>
        <p className="sub">把项目里的活直接交给智能体，全程可见、可叫停。</p>

        <>
            <div className="composer">
              <div className="composer-card">
                {attachments.length > 0 && (
                  <div className="composer-attachments">
                    {attachments.map((att) =>
                      att.kind === 'image' ? (
                        <ImageThumb
                          key={att.path}
                          att={att}
                          onOpen={() =>
                            setViewerIndex(images.findIndex((entry) => entry.path === att.path))
                          }
                          onRemove={() =>
                            setAttachments((prev) => prev.filter((entry) => entry.path !== att.path))
                          }
                        />
                      ) : (
                        <span className="attachment-chip" key={att.path} title={att.path}>
                          <span className="attachment-icon">
                            {att.kind === 'directory' ? '▤' : '▢'}
                          </span>
                          <span className="attachment-name">{att.name}</span>
                          <button
                            type="button"
                            className="attachment-remove"
                            title="移除"
                            onClick={() =>
                              setAttachments((prev) =>
                                prev.filter((entry) => entry.path !== att.path),
                              )
                            }
                          >
                            ×
                          </button>
                        </span>
                      ),
                    )}
                  </div>
                )}
                {capabilities.length > 0 && (
                  <CapabilityChips capabilities={capabilities} onRemove={unpinCapability} />
                )}
                <textarea
                  rows={3}
                  value={goal}
                  autoFocus
                  placeholder="今天帮你做些什么？描述任务目标…（可粘贴或拖入文件）"
                  onChange={(event) => setGoal(event.target.value)}
                  onPaste={(event) => {
                    const files = filesFromTransfer(event.clipboardData)
                    if (files.length === 0) return
                    event.preventDefault()
                    void addFiles(files)
                  }}
                  onDragOver={(event) => {
                    if (event.dataTransfer?.types.includes('Files')) event.preventDefault()
                  }}
                  onDrop={(event) => {
                    const files = filesFromTransfer(event.dataTransfer)
                    if (files.length === 0) return
                    event.preventDefault()
                    void addFiles(files)
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.shiftKey) {
                      if (event.nativeEvent.isComposing) return
                      event.preventDefault()
                      void submit()
                    }
                  }}
                />
                {props.planMode && (
                  <div className="plan-chip-row">
                    <span className="plan-chip">
                      <Icon name="calendar" size={13} />
                      计划
                      <button className="plan-chip-x" title="关闭计划模式" onClick={props.onTogglePlan}>
                        <Icon name="close" size={12} />
                      </button>
                    </span>
                    <span className="dim small">多模型背对背双审，产出开发文档</span>
                  </div>
                )}
                {props.goalMode && (
                  <div className="plan-chip-row">
                    <span className="plan-chip">
                      <Icon name="target" size={13} />
                      目标
                      <button className="plan-chip-x" title="关闭目标模式" onClick={props.onToggleGoal}>
                        <Icon name="close" size={12} />
                      </button>
                    </span>
                    <label className="dim small goal-rounds-label">
                      最多循环
                      <input
                        className="goal-rounds-input"
                        type="number"
                        min={1}
                        max={100}
                        value={props.goalRounds ?? 3}
                        onChange={(event) => {
                          const n = Math.floor(Number(event.target.value))
                          props.onGoalRounds?.(Number.isFinite(n) ? Math.min(100, Math.max(1, n)) : 3)
                        }}
                      />
                      轮（每轮 80 步）
                    </label>
                  </div>
                )}
                <div className="composer-bar">
                  <AttachMenu
                    filesDefaultPath={() => null}
                    onPickFiles={(path) => void chooseFiles(path)}
                    onTogglePlan={props.onTogglePlan}
                    onToggleGoal={props.onToggleGoal}
                    onPinCapability={pinCapability}
                    pinnedKeys={capabilityKeys(capabilities)}
                    planActive={props.planMode}
                    goalActive={props.goalMode}
                  />
                  <PermissionSelect
                    value={permissionMode}
                    onChange={setPermissionMode}
                    title="权限设置（新会话生效）"
                  />
                  <span className="grow" />
                  <ModelSelect
                    value={modelValue}
                    onChange={setModelValue}
                    choices={props.choices}
                    placement="up"
                    settings={props.settings}
                    onManaged={props.onModelsManaged}
                    error={props.choicesError}
                  />
                  <button className="icon-btn send" disabled={!canSubmit} onClick={() => void submit()} title="开始">
                    <Icon name="arrow-up" size={19} />
                  </button>
                </div>
              </div>
              {error && <div className="field-error" style={{ marginTop: 8 }}>{error}</div>}
              {props.choices.length === 0 && (
                <p className="dim small" style={{ marginTop: 8 }}>
                  {props.choicesError
                    ? `模型列表加载失败：${props.choicesError}`
                    : '没有可选模型：请先登录 ocean_harness，或在设置里添加自定义模型。'}
                </p>
              )}
              {/* Same footer as a started session: workspace (switchable until
                  the task exists) plus the branch of its primary folder. */}
              <div className="composer-foot">
                <span className="foot-left">
                  <WorkspacePicker
                    workspaces={props.workspaces}
                    value={props.workspaceId ?? null}
                    onChange={props.onWorkspaceChange}
                    onNewWorkspace={props.onNewWorkspace}
                    onClear={() => props.onWorkspaceChange(null)}
                  />
                  {pickedFolders.length > 0 && (
                    <GitBranchBadge key={pickedKey} folders={pickedFolders} />
                  )}
                </span>
              </div>
            </div>
        </>
      </div>
      {viewerIndex !== null && (
        <ImageLightbox
          images={images}
          index={viewerIndex}
          onChange={setViewerIndex}
          onClose={() => setViewerIndex(null)}
        />
      )}
    </main>
  )
}
