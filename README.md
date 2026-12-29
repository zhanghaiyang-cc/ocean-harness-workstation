# Ocean Harness 工作站

[![Demo](https://img.shields.io/badge/Demo-www.zhanghy.cc-0e7490)](https://www.zhanghy.cc/)
[![Backend](https://img.shields.io/badge/Backend-ocean--harness-2f6f8f)](https://github.com/zhanghaiyang-cc/ocean-harness)
[![Admin](https://img.shields.io/badge/Admin-ocean--harness--admin-2f6f8f)](https://github.com/zhanghaiyang-cc/ocean-harness-admin)
[![App](https://img.shields.io/badge/App-ocean--harness--app-2f6f8f)](https://github.com/zhanghaiyang-cc/ocean-harness-app)
[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](LICENSE)

个人长期使用的桌面开发工作台（Electron + React + ACP）：以本地项目目录为工作区，把任务下发给智能体执行，全程可见、可插手、可追溯、跨天接着干。

不是面向普通用户的聊天产品——没有账号、计费、运营，只为一台机器上的一个人服务。

官网 / 在线体验：[https://www.zhanghy.cc/](https://www.zhanghy.cc/)

**相关项目**：[主仓库 ocean-harness](https://github.com/zhanghaiyang-cc/ocean-harness) · [管理后台 ocean-harness-admin](https://github.com/zhanghaiyang-cc/ocean-harness-admin) · [Android 客户端 ocean-harness-app](https://github.com/zhanghaiyang-cc/ocean-harness-app)

## 架构

```
Electron 主进程（唯一写者）
  ├── AcpBridge ──stdio──► dsh --profile acp（子进程）
  ├── TaskService / ApprovalService / SettingsService
  └── 本地存储：tasks.json + timelines/*.jsonl + settings.json + secrets.bin

渲染进程（React）
  └── 只通过白名单 IPC 收发，不直接碰文件与子进程
```

- **执行真相在 DSH**：工具、沙箱、审批 seam、会话日志。
- **意图真相在工作台**：任务表、选中的模型、人的决策、时间线投影。
- 两边只靠 `sessionId ↔ taskId` 关联，不复制 DSH 内部状态。

## 环境要求

- **Node.js ≥ 24.9**（必须在 PATH 中，或在设置页指定绝对路径）。

> 为什么不能用应用内置的 Node：DSH 的原生模块 `node-addon-require-builtin`
> 只白名单特定 Electron 版本（43 / 44 / 44.7 / 44.11.5 / 45.0.0-alpha.6）。
> 当前 Electron 不在其中，强行用内置 Node 会在启动时报
> `unsupported Electron runtime fingerprint`。

## 快速开始

```bash
npm install
npm run dev            # 开发模式（热更新）
```

首次使用：

1. 点左下用户区「未登录 → 登录」，只填后台签发的 API Key 即可（服务器地址由 `src/shared/backend.ts` 的 `BACKEND_BASE_URL` 指定，开源版本为占位地址，部署时替换为你的服务地址）。
   - 登录会校验 Key（`GET /v1/me`）并自动拉取该 Key 授权的默认模型，登录后名字取终端用户的 `basic_info.name`。
   - 密钥用系统钥匙串加密保存在 `secrets.bin`，配置文件里只有变量名。
2. 需要接入自己的厂商时，在设置里添加模型：填 id、Base URL、模型 id（多个用逗号）、API Key。
   - 点「测试连接」确认 DSH 能启动并握手（不调用模型、不花钱）。
3. 左侧「新建工作区」选一个项目目录作为工作区；点工作区行可展开/折叠其下的会话，输入框左下角显示当前会话所属工作区。
4. 「＋ 新任务」填目标、选工作区与模型，创建后自动下发。不选工作区的会话会留在「最近」区。

## 命令

| 命令 | 作用 |
|---|---|
| `npm run dev` | 开发模式 |
| `npm run type-check` | TypeScript 严格检查 |
| `npm test` | 单元测试（状态机、投影、模型编码、审批） |
| `npm run smoke` | ACP 握手探针（无需密钥） |
| `npm run verify:app` | 真实启动 Electron，断言 IPC 与界面渲染 |
| `npm run e2e:acp` | 端到端：流式 / 工具 / 审批允许拒绝 / 取消（用本地假模型） |
| `npm run e2e:task` | 端到端：TaskService 全链路，断言时间线与写盘副作用 |
| `npm run verify` | 以上全部 |
| `npm run dist:mac` / `dist:win` | 打包安装包 |

`e2e:*` 使用 `scripts/fake-llm.mjs`（本地假 OpenAI 服务），**不消耗真实额度**，
但跑的是真实的 DSH 进程与 ACP 协议。

## 任务状态

```
待排队 → 进行中 → 待验收 → 已验收
              ↘ 等你处理（审批 / 出错 / 进程退出）
              ↘ 已取消
```

- 「等你处理」是唯一需要你决策的状态，侧栏与抽屉会高亮。
- 审批默认 10 分钟未回应自动拒绝，避免整轮挂死。
- 重启时仍在「进行中」的任务一律降级为「等你处理」，不会偷偷重放。

## Windows

产物：`release/win-unpacked/Ocean Harness 工作站.exe`（x64）。首次使用前需装系统 Node ≥ 24.9。
逐步骤验证清单见 [`docs/windows-verification.md`](docs/windows-verification.md)。

## 已知限制

- **DSH 处于 developer preview**，接口可能破坏性变更。版本已精确钉住；升级前先跑 `npm run verify`。
- ACP 没有 `load` / `fork` / `delete` 会话；历史只来自本地 `timelines/*.jsonl`。
- 审批只有「允许一次 / 拒绝一次」，不记忆长期授权。
- 正文与思考逐字流式由内置插件旁路推送；工具与审批更新来自 ACP。插件不可用时自动退化为「已提交的块」，不报错。详见 [`docs/stream/README.md`](docs/stream/README.md)。
- 打包体积约 1GB（DSH 及其依赖全量解包）。

## 目录

```
src/main/         主进程：acp / services / storage / ipc / runtime
src/preload/      contextBridge 白名单
src/shared/       两侧共用：types / stateMachine / projection
src/renderer/     React 界面
scripts/          冒烟、端到端、假模型
tests/            单一测试文件
```

## 许可协议

本项目基于 [Apache License 2.0](LICENSE) 开源。