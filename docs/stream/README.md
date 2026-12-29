---
doc_version: v1.0
status: implemented
date: 2026-12-08
repo: ocean_harness_workstation
tech_stack: Electron 45.6.1 / React 19 / TypeScript / electron-vite / @agentclientprotocol/sdk 1.4.0 / @deepseek-ai/dsh 0.2.2-rc.5
env_requirements: 系统 Node >= 24.9（DSH 不能用 Electron 内置 Node）
---

# 工作站真流式输出与流式思考 —— 实施文档

## 1. 背景与根因

工作站通过 ACP 连接 `dsh --profile acp`。ACP 的 `session/update` 是**语义更新**，
`dsh-acp` 只在模型**整段消息提交后**才把消息拆成 `agent_message_chunk` /
`agent_thought_chunk` 推给客户端：

- `node_modules/@deepseek-ai/dsh-acp/src/session.ts` 的 `onSessionEvent` 只处理
  `assistant/message`（回合末落库的事件）。
- `dsh-acp/README.md` 的 *Known Limitations* 明说该 profile 只暴露标准 ACP v1，
  不含 DSH 特有的实时展示能力。

后果：长回答期间正文与思考"憋一会儿一次性出现"，用户只看到"正在执行…"。

而 DSH 内部其实有逐字增量：`agent/assistant-stream` 事件
（`@deepseek-ai/dsh-agent/src/runtime-types.ts`，payload `{ agent, frame }`，
frame 为 `start` / `chunk` / `end`，chunk 内含 `text-delta` / `reasoning-delta`）。
它只被 web 客户端消费（`dsh-api-session-controller/src/history/assistant-stream.ts`），
ACP 与 SDK 都不转发。

**结论**：要真流式，必须在 dsh 进程内旁路监听该事件并自行送出。这需要一个
树外 dsh 插件。

### 关键约束（均已实测/读码确认）

1. `agent/assistant-stream` 是 scope-filtered 事件，订阅**必须**带 `{ global: true }`，
   否则收不到（官方消费者同写法）。
2. 插件 stdout 属于 ACP JSON-RPC，**不得 console.log**；帧走独立 HTTP。
3. ACP profile 禁用 HMR；但工作站本就每任务新起一个 dsh 子进程，改动天然生效。
4. 插件 name 支持绝对路径：`dsh-app-boot` 会把 `insert` 里绝对路径转 `file:` URL，
   因此插件无需 `dsh plugin add` 安装进 pnpm 树。

## 2. 架构

```
dsh 子进程 (--profile acp, 每任务一个)
  └─ oh-stream-tap 插件（insert，name=绝对路径）
       ctx.on('agent/assistant-stream', …, { global: true })
       └─ 50ms 合帧 → POST http://127.0.0.1:<port>/stream  (Bearer <每任务 token>)
                                    │
Electron 主进程                       ▼
  StreamBridge（回环 HTTP）── token → taskId
       └─ broadcast('evt:stream', { taskId, event })
                                    │
渲染层 streamStore（rAF 合帧，独立 useSyncExternalStore，不触发整 App 重渲）
       └─ ChatArea → TimelineView：末尾渲染临时 assistant/thought 行
          收到 evt:timeline 的提交事件 → 按字段清对应临时行
```

设计原则：**落库时间线仍是唯一事实源**。流式行只是"预览"，提交消息一到即被替换，
因此回放与实时收敛到同一视图，不重复、不回退。

## 3. 线协议（插件 → 主进程）

`POST /stream`，头 `Authorization: Bearer <token>`，体：

```ts
type StreamEvent =
  | { type: 'start' }                                        // 新一次模型调用
  | { type: 'delta'; text?: string; thought?: string }        // 增量（已合帧）
  | { type: 'end' }                                          // 本轮流结束
```

- `taskId` 由 token 决定，**不信任 body**；body 里的 sessionId 只作诊断。
- 插件侧 50ms 合帧；`start` 先 flush 再发；`end` 前 flush。

## 4. 文件职责

| 文件 | 职责 |
|---|---|
| `src/main/services/StreamTapPlugin.ts` | 以字符串形式内嵌插件源码，`ensureStreamPlugin(dshHome)` 写到 `<dshHome>/plugins/oh-stream-tap/` 并返回入口绝对路径；按 sha 比较，变更才重写 |
| `src/main/services/StreamBridge.ts` | 回环 HTTP 收帧（仿 `PaneBridge`：127.0.0.1、临时端口、每任务 token、1MB 限长）；`parseStreamEvent` 校验 |
| `src/main/services/DshHome.ts` | 新增 `renderStreamTapPatch(pluginEntry, url, token)` → 每任务 `insert` patch |
| `src/main/services/TaskService.ts` | `startTask`/`continueTask` 写 `grants/<taskId>.stream.patch.yml` 并入 `patches`，`connect()` 成功后即删；`bySession` 索引；`releaseStreamTap` 清理 |
| `src/main/runtime.ts` | 实例化 `StreamBridge`、`ensureStreamPlugin`、sink 广播；注入 `streamTap`/`releaseStreamTap` |
| `src/main/ipc.ts` / `src/preload/index.ts` | 新增 `EVT.stream` 与 `api.onStream` |
| `src/shared/streamMerge.ts` | 纯函数状态机：`foldStreamFrame` / `shouldKeepStream` / `clearText` / `clearThought`（可单测） |
| `src/renderer/streamStore.ts` | 独立 store：`applyFrame` / `clearStream*` / `useStream`，rAF 合帧 |
| `src/renderer/store.ts` | `initStore` 订阅 `evt:stream`；`onTimeline` 提交时按字段清；非 running 时清 |
| `src/renderer/TimelineView.tsx` | 新增 `stream` prop，渲染 `LiveThought` / `LiveAnswer` 临时行 |
| `src/renderer/main.tsx` | `useStream` + 滚动把流式长度计入粘底判定 |
| `src/renderer/tokens.css` | `.row-thought.streaming` / `.stream-tag` / 流式答案底部动画 |

## 5. 去重与清理规则

1. 提交消息（`kind === 'assistant'`）到达 → `clearStreamText(taskId)`；
   `kind === 'thought'` 到达 → `clearStreamThought(taskId)`。**按字段清**，
   避免一轮内"思考先提交、正文后提交"互相清掉对方。
2. 任务状态离开 `running` → `clearStream(taskId)`（取消/出错/进程退出时没有提交消息）。
3. `end` 后 3s 仍未被认领 → `shouldKeepStream` 判过期（防 abandoned 尝试悬挂）。
4. 多步回合（一个 turn 多次模型调用）：每次 `start` 重置临时行，已提交内容留在时间线。

## 6. 验收判据（已实测）

- `npm run type-check`：通过。
- `npm test`：86 项通过（streamMerge 5 项 + patch 渲染 1 项 + 插件落盘 1 项）。
- `npm run smoke`：通过（加入 stream insert patch 后 DSH 仍正常握手）。
- `npm run e2e:acp`：通过 7 个场景（流式/工具/审批/取消/MCP/凭证门禁/并发/流式插件）。
  其中**场景 7「流式插件 → 回环桥收到 start/delta/end」**挂真实 `StreamBridge` +
  落盘插件，断言收到 `start`、正文增量（非零字节）、`end`，证明插件被 DSH 加载、
  经回环到达主进程、合帧正确。
- `npm run e2e:task`：通过（含继续/恢复 + IPC）。此前场景 1 期望 `review` 实得
  `accepted` 的竞态已在本轮修复：启动时自动选中的会话，在用户真正点击前不算"已看过"，
  完成时不再被静默验收（`store.ts` 的 `unseenAutoSelect`）。
- TaskService 直连探针：`streamTap` 被调用、`grants/*.stream.patch.yml` 写后即删、无残留。
- `npm run build`：通过。

## 7. 已知限制

- 思考内容仍取决于上游是否返回 `reasoning_content`；需在「模型管理」里给该模型
  打开「思考」（会写入 patch 的 `reasoningEfforts`），否则无可显示内容。
- 流式预览以"最终提交消息"为准；若插件推送失败，界面退化为整段出现（现状），
  不会报错、不会阻塞会话。
- 插件不改插件代码即可升级；改 `StreamTapPlugin.ts` 后下次任务自动用新版本
  （每任务写盘 + 新起子进程）。
- 打包：插件在运行时写入 `$userData/dsh-home/plugins/`，不进 asar，与打包体积无关。