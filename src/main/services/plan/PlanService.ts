/**
 * 计划模式阶段编排器（异构双审门禁）。
 * 作者/冷读B 阶段驱动任务自己的 DSH 会话（有仓库权限）；
 * 审稿/合并/冷读A 由 PlanLlm 直连 HTTP（背对背、互不共享上下文）。
 * 每个阶段边界落 state.json 断点，重启可续跑；人工关口落 needs_you。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, appendFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type {
  AppSettings,
  ModelRef,
  PermissionMode,
  PlanGateQuestion,
  PlanRoleKey,
  PlanStage,
  PlanState,
  Task,
} from '../../../shared/types.ts'
import { PLAN_ROLE_KEYS } from '../../../shared/types.ts'
import { reviewHeterogeneity } from '../../../shared/planFamily.ts'
import type { TaskService } from '../TaskService.ts'
import type { BackendClient } from '../BackendClient.ts'
import { PlanLlm } from './PlanLlm.ts'
import * as prompts from './prompts.ts'

export interface PlanServiceDeps {
  /** userData 根目录；过程产物落 <plansRoot>/plans/<name>/。 */
  plansRoot: string
  getSettings: () => AppSettings
  resolveCredential: (apiKeyEnv: string) => string | undefined
  backendClient?: BackendClient
  backendBase?: () => string
  tasks: TaskService
  onPlanChanged: (task: Task) => void
  /** 交付后清理中间产物（移废纸篓）；测试可注入。 */
  trashDir?: (dir: string) => Promise<void>
}

const ROLE_DEFAULTS: Record<PlanRoleKey, { temperature: number; maxTokens: number }> = {
  author: { temperature: 0.3, maxTokens: 32000 },
  reviewFeasibility: { temperature: 0.2, maxTokens: 32000 },
  reviewCorrectness: { temperature: 0.2, maxTokens: 32000 },
  merge: { temperature: 0, maxTokens: 24000 },
  coldreadA: { temperature: 0.1, maxTokens: 40000 },
  coldreadB: { temperature: 0.1, maxTokens: 40000 },
}

const STAGE_LABELS: Record<PlanStage, string> = {
  clarify: '勘查 + 澄清',
  requirement: '需求文档',
  'recon-draft': '起草 v0.1',
  review: '背对背双审',
  merge: '合并去重',
  grade: '主持定级',
  fix: '一次性修复 v0.2',
  adjudicate: '分歧裁定',
  sign: '复审双签',
  coldread: '双冷读试跑',
  finalize: '补齐定稿 v1.0',
  deliver: '交付',
  done: '已完成',
}

export class PlanService {
  private readonly deps: PlanServiceDeps
  private readonly llm: PlanLlm
  /** 正在推进的任务，防止并发 advance。 */
  private readonly advancing = new Set<string>()
  /** 用户叫停后不再推进（cancel 把 epoch 顶掉，这里再挡一层）。 */
  private readonly stopped = new Set<string>()

  constructor(deps: PlanServiceDeps) {
    this.deps = deps
    this.llm = new PlanLlm({
      getSettings: deps.getSettings,
      resolveCredential: deps.resolveCredential,
      ...(deps.backendClient ? { backendClient: deps.backendClient } : {}),
      ...(deps.backendBase ? { backendBase: deps.backendBase } : {}),
      onEvent: (message) => console.log(`[plan] ${message}`),
    })
  }

  // ---- 创建 ----

  createPlan(input: {
    workspaceId: string | null
    goal: string
    model?: ModelRef | null
    permissionMode?: PermissionMode
  }): Task {
    const settings = this.deps.getSettings()
    // 作者模型由发起时的输入框决定，不在设置里配；其余 5 个角色必须配齐。
    const missing = PLAN_ROLE_KEYS.filter((key) => key !== 'author' && !settings.plan.roles[key].model)
    if (missing.length > 0) {
      throw new Error(`计划模式还有 ${missing.length} 个角色未配置模型，请先到 设置 · 计划 中配置。`)
    }
    const author = input.model ?? settings.plan.roles.author.model
    if (!author) throw new Error('请先在输入框选择作者模型。')
    const feasibility = settings.plan.roles.reviewFeasibility.model!
    const correctness = settings.plan.roles.reviewCorrectness.model!
    const reviewMode = reviewHeterogeneity(feasibility.model, correctness.model)

    const id = randomUUID().slice(0, 8)
    const dir = join(this.deps.plansRoot, 'plans', `plan_${id}`)
    mkdirSync(dir, { recursive: true })
    // 需求原文是 P0：逐字保存，澄清结论只进 decisions.md，不许回填。
    writeFileSync(join(dir, 'requirement.md'), input.goal, 'utf8')

    const plan: PlanState = {
      taskId: '',
      name: `plan_${id}`,
      stage: 'clarify',
      signRound: 0,
      dir,
      deliverPath: null,
      gate: null,
      stageModels: {},
      reviewMode,
    }
    const task = this.deps.tasks.createTask({
      workspaceId: input.workspaceId,
      title: `计划 · ${input.goal.slice(0, 20)}`,
      goal: input.goal,
      model: author,
      ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
      kind: 'plan',
      plan,
    })
    plan.taskId = task.id
    this.deps.tasks.updatePlanState(task.id, plan)
    this.writeState(plan)
    if (reviewMode === 'session') {
      this.deps.tasks.planMarker(task.id, 'warn', '两位审稿人同模型族，本次为「多会话复核」而非跨族双审（降级已记录）。')
    }
    void this.advance(task.id)
    return task
  }

  // ---- 关口 ----

  resolveGate(taskId: string, optionId: string, answers?: Record<string, string>): Task {
    const task = this.requirePlan(taskId)
    const plan = task.plan!
    const gate = plan.gate
    if (!gate) throw new Error('当前没有等待决策的关口')
    const chosen = gate.options.find((option) => option.id === optionId)
    if (!chosen) throw new Error(`无效选项: ${optionId}`)
    const rejected = gate.options.filter((option) => option.id !== optionId).map((option) => option.label)
    appendFileSync(
      join(plan.dir, 'decisions.md'),
      `- **${gate.kind}** · ${gate.title}\n  - 选择：${chosen.label}\n  - 被否：${rejected.join('；') || '无'}\n  - 时间：${new Date().toISOString()}\n`,
      'utf8',
    )
    // 澄清 / 修复待决：逐题落盘，作者下一阶段据此写需求文档或修复。
    if (gate.questions?.length) {
      const lines = [`\n## ${gate.kind} · ${gate.title}\n`]
      for (const question of gate.questions) {
        const answer = answers?.[question.id]?.trim()
        const picked = question.options.find((option) => option.id === answer)
        lines.push(`- **${question.title}**\n  - 答复：${picked ? picked.label : answer || '（未答，按作者倾向处理）'}`)
      }
      appendFileSync(join(plan.dir, 'decisions.md'), `${lines.join('\n')}\n`, 'utf8')
    }
    plan.gate = null
    this.deps.tasks.updatePlanState(taskId, plan)
    this.writeState(plan)

    if (optionId === 'cancel') {
      void this.deps.tasks.cancelTask(taskId)
      return this.requirePlan(taskId)
    }
    if (gate.kind === 'sign-deadlock' && optionId === 'force') {
      this.deps.tasks.planMarker(taskId, 'warn', '用户强制放行双签（已记录进 gate-report）。')
      appendFileSync(join(plan.dir, 'force-sign.md'), `用户强制放行于 ${new Date().toISOString()}\n`, 'utf8')
      plan.stage = 'coldread'
    }
    if (gate.kind === 'resume' && optionId === 'resume') {
      // 从当前阶段重跑。
    }
    this.deps.tasks.resumePlanTask(taskId)
    void this.advance(taskId)
    return this.requirePlan(taskId)
  }

  /** 失败/重启后用户点「继续」。 */
  resume(taskId: string): Task {
    const task = this.requirePlan(taskId)
    const plan = task.plan!
    if (plan.gate) return this.resolveGate(taskId, plan.gate.options[0].id)
    if (plan.stage === 'done') return task
    plan.error = undefined
    this.stopped.delete(taskId)
    this.deps.tasks.updatePlanState(taskId, plan)
    this.deps.tasks.resumePlanTask(taskId)
    void this.advance(taskId)
    return this.requirePlan(taskId)
  }

  /** 重启恢复：running 的计划已被 TaskService 落 needs_you，这里补关口。 */
  recoverOnStartup(): void {
    for (const task of this.deps.tasks.listTasks()) {
      if (task.kind !== 'plan' || !task.plan) continue
      const plan = task.plan
      if (plan.stage === 'done' || plan.gate) continue
      if (task.status === 'running' || task.status === 'queued' || task.status === 'needs_you') {
        plan.gate = {
          id: `gate_${randomUUID().slice(0, 8)}`,
          kind: 'resume',
          title: `计划「${plan.name}」停在阶段：${STAGE_LABELS[plan.stage]}`,
          detail: plan.error ? `上次失败原因：${plan.error}` : '上次退出时计划仍在进行。已完成阶段的产物保留，继续将从当前阶段重跑。',
          options: [
            { id: 'resume', label: '继续执行' },
            { id: 'cancel', label: '取消计划' },
          ],
          createdAt: Date.now(),
        }
        this.deps.tasks.updatePlanState(task.id, plan)
        this.deps.tasks.parkPlanTask(task.id)
        this.writeState(plan)
      }
    }
  }

  // ---- 产物 ----

  listArtifacts(taskId: string): Array<{ name: string; path: string; size: number }> {
    const task = this.requirePlan(taskId)
    const dir = task.plan!.dir
    if (!existsSync(dir)) return []
    return readdirSync(dir)
      .filter((name) => name.endsWith('.md') || name === 'state.json')
      .map((name) => {
        const path = join(dir, name)
        return { name, path, size: statSync(path).size }
      })
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  // ---- 编排 ----

  private async advance(taskId: string): Promise<void> {
    if (this.advancing.has(taskId)) return
    this.advancing.add(taskId)
    this.stopped.delete(taskId)
    try {
      for (;;) {
        const task = this.requirePlan(taskId)
        const plan = task.plan!
        if (plan.gate || plan.stage === 'done' || this.stopped.has(taskId)) return
        if (task.status === 'cancelled') return
        const next = await this.runStage(task, plan)
        if (next === 'halt') return
        // runStage 已更新 plan.stage / gate；落盘后继续循环。
        this.deps.tasks.updatePlanState(taskId, plan)
        this.writeState(plan)
        this.deps.onPlanChanged(this.requirePlan(taskId))
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const task = this.deps.tasks.getTask(taskId)
      if (task?.plan) {
        task.plan.error = message
        this.deps.tasks.updatePlanState(taskId, task.plan)
        this.writeState(task.plan)
      }
      this.deps.tasks.planMarker(taskId, 'error', `计划阶段失败：${message}`)
      this.deps.tasks.parkPlanTask(taskId, message)
    } finally {
      this.advancing.delete(taskId)
    }
  }

  /** 返回 'halt' = 等用户/已终止；'next' = 继续循环。 */
  private async runStage(task: Task, plan: PlanState): Promise<'next' | 'halt'> {
    const settings = this.deps.getSettings()
    const roles = settings.plan.roles
    const dir = plan.dir
    const repo = task.cwd
    this.deps.tasks.planMarker(task.id, 'info', `计划阶段：${STAGE_LABELS[plan.stage]}`)

    switch (plan.stage) {
      case 'clarify': {
        await this.dshTurn(task, plan, prompts.clarifyPrompt(dir, repo), task.model!)
        const clarify = this.readArtifact(dir, 'clarify.md')
        const name = this.extractSection(clarify, '计划名')?.trim() || plan.name
        if (name !== plan.name) {
          plan.name = name
          this.deps.tasks.renamePlanTask(task.id, `计划 · ${name}`)
        }
        const questions = this.parseQuestions(clarify)
        if (questions.length > 0) {
          plan.gate = {
            id: `gate_${randomUUID().slice(0, 8)}`,
            kind: 'clarify',
            title: `起草前需要你确认 ${questions.length} 件事`,
            detail: clarify,
            options: [
              { id: 'answered', label: '按以上答复继续（写需求文档 → 起草）' },
              { id: 'cancel', label: '取消计划' },
            ],
            questions,
            createdAt: Date.now(),
          }
          this.deps.tasks.parkPlanTask(task.id)
          plan.stage = 'requirement'
          return 'halt'
        }
        this.deps.tasks.planMarker(task.id, 'info', '勘查未发现需你拍板的问题，直接写需求文档。')
        plan.stage = 'requirement'
        return 'next'
      }

      case 'requirement': {
        await this.dshTurn(task, plan, prompts.requirementPrompt(dir, repo), task.model!)
        this.readArtifact(dir, 'requirement-final.md')
        plan.stage = 'recon-draft'
        return 'next'
      }

      case 'recon-draft': {
        await this.dshTurn(task, plan, prompts.draftPrompt(dir, repo), task.model!)
        const doc = this.readArtifact(dir, 'v0.1.md')
        // 硬门禁：缺任务卡或验收断言不许进评审。
        if (!/T1/.test(doc) || !/验收/.test(doc)) {
          throw new Error('v0.1 缺「任务卡」或「验收断言」章节，硬门禁不通过；点继续让作者补齐。')
        }
        plan.stage = 'review'
        return 'next'
      }

      case 'review': {
        const doc = this.readArtifact(dir, 'v0.1.md')
        const context = this.readOptional(dir, 'recon.md')
        // 背对背：两个独立只读会话并行，各自可读仓库，但互不知道对方存在。
        const [a, b] = await Promise.all([
          this.roleTurn(task, plan, 'reviewFeasibility', prompts.reviewFeasibilityPrompt(doc, context, repo)),
          this.roleTurn(task, plan, 'reviewCorrectness', prompts.reviewCorrectnessPrompt(doc, context, repo)),
        ])
        writeFileSync(join(dir, 'review-a.md'), a.text, 'utf8')
        writeFileSync(join(dir, 'review-b.md'), b.text, 'utf8')
        this.deps.tasks.planAssistantRow(task.id, `**可行性审稿 · ${a.model.model}**\n\n${a.text}`)
        this.deps.tasks.planAssistantRow(task.id, `**正确性审稿 · ${b.model.model}**\n\n${b.text}`)
        plan.stageModels.review = roles.reviewFeasibility.model!
        plan.stage = 'merge'
        return 'next'
      }

      case 'merge': {
        const result = await this.roleTurn(
          task,
          plan,
          'merge',
          prompts.mergePrompt(this.readArtifact(dir, 'review-a.md'), this.readArtifact(dir, 'review-b.md'), repo),
        )
        writeFileSync(join(dir, 'merged.md'), result.text, 'utf8')
        this.deps.tasks.planAssistantRow(task.id, `**合并去重 · ${result.model.model}**\n\n${result.text}`)
        plan.stage = 'grade'
        return 'next'
      }

      case 'grade': {
        await this.dshTurn(task, plan, prompts.gradePrompt(dir, repo), task.model!)
        this.readArtifact(dir, 'merged.md')
        plan.stage = 'fix'
        return 'next'
      }

      case 'fix': {
        const extra = this.readOptional(dir, 'sign-reject.md') + this.readOptional(dir, 'coldread-blocking.md')
        await this.dshTurn(task, plan, prompts.fixPrompt(dir, repo, extra || undefined), task.model!)
        this.readArtifact(dir, 'v0.2.md')
        this.readArtifact(dir, 'fix-table.md')
        // 修复中发现需用户拍板的事项就停下来问，不自行放行。
        const pending = this.readOptional(dir, 'fix-questions.md')
        const questions = this.parseQuestions(pending)
        if (questions.length > 0) {
          plan.gate = {
            id: `gate_${randomUUID().slice(0, 8)}`,
            kind: 'fix-decision',
            title: `修复中有 ${questions.length} 件事需要你拍板`,
            detail: pending,
            options: [
              { id: 'answered', label: '按以上答复继续（分歧裁定 → 复审双签）' },
              { id: 'cancel', label: '取消计划' },
            ],
            questions,
            createdAt: Date.now(),
          }
          this.deps.tasks.parkPlanTask(task.id)
          plan.stage = 'adjudicate'
          return 'halt'
        }
        plan.stage = 'adjudicate'
        return 'next'
      }

      case 'adjudicate': {
        const disputes = this.readOptional(dir, 'disputes.md')
        if (disputes && /需用户裁决/.test(disputes)) {
          plan.gate = {
            id: `gate_${randomUUID().slice(0, 8)}`,
            kind: 'adjudicate',
            title: 'P0 级分歧需要你裁决',
            detail: disputes,
            options: [
              { id: 'conservative', label: '听保守一方（按审稿人意见改）' },
              { id: 'author', label: '听作者（维持现方案，记入已知限制）' },
              { id: 'cancel', label: '取消计划' },
            ],
            createdAt: Date.now(),
          }
          this.deps.tasks.parkPlanTask(task.id)
          return 'halt'
        }
        await this.dshTurn(task, plan, prompts.adjudicatePrompt(dir, repo), task.model!)
        plan.stage = 'sign'
        return 'next'
      }

      case 'sign': {
        plan.signRound += 1
        const doc = this.readArtifact(dir, 'v0.2.md')
        const merged = this.readArtifact(dir, 'merged.md')
        const resolution = this.readOptional(dir, 'resolution.md')
        const [sa, sb] = await Promise.all([
          this.roleTurn(task, plan, 'reviewFeasibility', prompts.signPrompt(doc, this.readArtifact(dir, 'review-a.md'), resolution, 'feasibility', merged, repo)),
          this.roleTurn(task, plan, 'reviewCorrectness', prompts.signPrompt(doc, this.readArtifact(dir, 'review-b.md'), resolution, 'correctness', merged, repo)),
        ])
        writeFileSync(join(dir, `sign-round${plan.signRound}.md`), `# 可行性\n${sa.text}\n\n# 正确性\n${sb.text}`, 'utf8')
        this.deps.tasks.planAssistantRow(task.id, `**复审双签 · 第 ${plan.signRound} 轮**\n\n可行性（${sa.model.model}）：\n${sa.text}\n\n正确性（${sb.model.model}）：\n${sb.text}`)
        const passA = /SIGNOFF:\s*可交接/.test(sa.text)
        const passB = /SIGNOFF:\s*可交接/.test(sb.text)
        if (passA && passB) {
          // 双签一过就把 v0.2 写到交付路径，不等定稿（不再有 v0.3 这个版本号）。
          plan.deliverPath = this.deliverPathFor(task, plan)
          mkdirSync(join(plan.deliverPath, '..'), { recursive: true })
          writeFileSync(plan.deliverPath, doc, 'utf8')
          this.deps.tasks.planMarker(task.id, 'info', `双签通过，v0.2 已写入 ${plan.deliverPath}（冷读补齐后会再覆盖一次）。`)
          plan.stage = 'coldread'
          return 'next'
        }
        const reject = [!passA ? `可行性拒签：${sa.text}` : '', !passB ? `正确性拒签：${sb.text}` : ''].filter(Boolean).join('\n\n')
        writeFileSync(join(dir, 'sign-reject.md'), reject, 'utf8')
        if (plan.signRound >= 3) {
          plan.gate = {
            id: `gate_${randomUUID().slice(0, 8)}`,
            kind: 'sign-deadlock',
            title: `双签第 ${plan.signRound} 轮仍未通过，需要你裁决`,
            detail: reject,
            options: [
              { id: 'rework', label: '继续返工（再修一轮）' },
              { id: 'force', label: '强制放行（记录降级，继续冷读）' },
              { id: 'cancel', label: '取消计划' },
            ],
            createdAt: Date.now(),
          }
          this.deps.tasks.parkPlanTask(task.id)
          return 'halt'
        }
        this.deps.tasks.planMarker(task.id, 'warn', `第 ${plan.signRound} 轮拒签，回修复阶段。`)
        plan.stage = 'fix'
        return 'next'
      }

      case 'coldread': {
        const doc = this.readArtifact(dir, 'v0.2.md')
        // A 路纯 API、无仓库权限（保「只有文档」的纯净度）；B 路独立只读会话，可核对仓库。并行。
        const [a, b] = await Promise.all([
          this.llm.chat(roles.coldreadA, prompts.coldreadAMessages(doc), ROLE_DEFAULTS.coldreadA),
          this.roleTurn(task, plan, 'coldreadB', prompts.coldreadBPrompt(doc, repo)),
        ])
        writeFileSync(join(dir, 'coldread.md'), a.text, 'utf8')
        writeFileSync(join(dir, 'coldread-b.md'), b.text, 'utf8')
        this.deps.tasks.planAssistantRow(task.id, `**冷读 A · ${a.model}**\n\n${a.text}`)
        this.deps.tasks.planAssistantRow(task.id, `**冷读 B · ${b.model.model}**\n\n${b.text}`)
        const blocking = [a.text, b.text].join('\n')
        if (/SCHEME-DEFECT|（阻断）|\(阻断\)/.test(blocking)) {
          writeFileSync(join(dir, 'coldread-blocking.md'), blocking, 'utf8')
          this.deps.tasks.planMarker(task.id, 'warn', '冷读发现阻断级方案缺陷，回修复阶段重走双签。')
          plan.stage = 'fix'
          return 'next'
        }
        plan.stage = 'finalize'
        return 'next'
      }

      case 'finalize': {
        await this.dshTurn(task, plan, prompts.finalizePrompt(dir, repo), task.model!)
        const doc = this.readArtifact(dir, 'v1.0.md')
        plan.deliverPath = this.deliverPathFor(task, plan)
        mkdirSync(join(plan.deliverPath, '..'), { recursive: true })
        writeFileSync(plan.deliverPath, doc, 'utf8')
        plan.stage = 'deliver'
        return 'next'
      }

      case 'deliver': {
        // finalize 被跳过（续跑/重跑）时也要保证交付路径已落盘。
        if (!plan.deliverPath || !existsSync(plan.deliverPath)) {
          const doc = this.readArtifact(dir, 'v1.0.md')
          plan.deliverPath = this.deliverPathFor(task, plan)
          mkdirSync(join(plan.deliverPath, '..'), { recursive: true })
          writeFileSync(plan.deliverPath, doc, 'utf8')
        }
        this.writeGateReport(plan)
        await this.deps.tasks.closePlanRoles(task.id)
        const settings = this.deps.getSettings()
        if (!settings.plan.keepArtifacts && this.deps.trashDir) {
          await this.deps.trashDir(plan.dir)
          this.deps.tasks.planMarker(task.id, 'info', '中间产物已移入废纸篓，只保留最终开发文档。')
        }
        this.deps.tasks.planMarker(task.id, 'info', `计划完成。开发文档：${plan.deliverPath}`)
        plan.stage = 'done'
        this.deps.tasks.finishPlanTask(task.id)
        return 'halt'
      }

      default:
        return 'halt'
    }
  }

  // ---- 内部 ----

  private async dshTurn(task: Task, plan: PlanState, prompt: string, model: ModelRef): Promise<void> {
    // 角色模型与会话当前模型不同时先切换（冷读B 可与作者异族）。
    if (task.model && (task.model.provider !== model.provider || task.model.model !== model.model)) {
      await this.deps.tasks.switchModel(task.id, model)
    }
    const status = await this.deps.tasks.runPlanTurn(task.id, prompt)
    if (status === 'cancelled') {
      this.stopped.add(task.id)
      throw new Error('计划已取消')
    }
    if (status !== 'review') {
      const current = this.deps.tasks.getTask(task.id)
      throw new Error(current?.lastError ?? '作者会话本轮失败')
    }
    plan.stageModels[plan.stage] = model
  }

  /** 角色的独立只读子会话：能读仓库，产出从正文取回由这里落盘。 */
  private async roleTurn(
    task: Task,
    plan: PlanState,
    role: PlanRoleKey,
    prompt: string,
  ): Promise<{ text: string; model: ModelRef }> {
    const model = this.deps.getSettings().plan.roles[role].model
    if (!model) throw new Error(`角色 ${role} 未配置模型，请到 设置 · 计划 中选择`)
    try {
      const result = await this.deps.tasks.runPlanRoleTurn(task.id, role, model, prompt)
      plan.stageModels[plan.stage] = model
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('取消')) this.stopped.add(task.id)
      throw error
    }
  }

  /**
   * 解析作者写出的待决问题清单。格式（每题一块）：
   * ### Q1 · 问题标题
   * 说明（可选）
   * - A: 选项一
   * - B: 选项二
   */
  private parseQuestions(doc: string): PlanGateQuestion[] {
    if (!doc.trim()) return []
    const questions: PlanGateQuestion[] = []
    const blocks = doc.split(/^###\s+/m).slice(1)
    for (const block of blocks) {
      const lines = block.split('\n')
      const heading = lines[0].trim()
      if (!heading) continue
      const id = heading.match(/^(Q\d+)/)?.[1] ?? `q${questions.length + 1}`
      const title = heading.replace(/^Q\d+\s*[·:：]?\s*/, '').trim() || heading
      const options: Array<{ id: string; label: string }> = []
      const detail: string[] = []
      for (const line of lines.slice(1)) {
        const option = line.match(/^\s*-\s*([A-Z])\s*[:：]\s*(.+)$/)
        if (option) options.push({ id: option[1], label: option[2].trim() })
        else if (line.trim() && !line.startsWith('#')) detail.push(line.trim())
      }
      if (options.length === 0) continue
      questions.push({ id, title, detail: detail.join('\n') || undefined, options })
    }
    return questions
  }

  private deliverPathFor(task: Task, plan: PlanState): string {
    const settings = this.deps.getSettings()
    const stamp = dateStamp()
    const fileName = `${stamp}-${plan.name}.md`
    switch (settings.plan.deliverTarget) {
      case 'custom':
        if (!settings.plan.customDir) throw new Error('存放位置选了自定义但未选目录，请到 设置 · 计划 中选择。')
        return join(settings.plan.customDir, fileName)
      case 'project':
        return join(task.cwd, 'docs', 'openspec', `${stamp}-${plan.name}`, fileName)
      default:
        return join(this.deps.plansRoot, 'plans', fileName)
    }
  }

  private writeGateReport(plan: PlanState): void {
    const settings = this.deps.getSettings()
    const roles = settings.plan.roles
    const lines = [
      '# 门禁过程报告',
      '',
      `review_mode: ${plan.reviewMode ?? 'unknown'}`,
      `sign_rounds: ${plan.signRound}`,
      `coldread_mode: both`,
      `coldread_b_model: ${roles.coldreadB.model?.model ?? 'unknown'}`,
      '',
      '## 角色与实际模型',
      ...PLAN_ROLE_KEYS.map((key) => `- ${key}: ${roles[key].model?.provider}/${roles[key].model?.model}`),
      '',
      '## 版本链',
      '- 澄清 → 需求文档 → v0.1 初稿 → 双审 → 合并 → 定级 → v0.2 修复 → 双签 → 双冷读 → v1.0 定稿',
      '',
      '## 声明',
      '- 作者（勘查/需求文档/起草/定级/修复/定稿）走任务自己的 DSH 会话，可读写仓库。',
      '- 审稿人 / 合并去重 / 冷读B 各是独立 DSH 只读会话：能按需读仓库，写操作由沙箱拒绝；彼此上下文隔离（背对背）。',
      '- 冷读A 为纯 API、无仓库权限，只拿文档正文——这是它暴露信息缺口的前提。',
      plan.reviewMode === 'session' ? '- 两位审稿人同模型族：本次为多会话复核，不是跨族双审。' : '- 两位审稿人跨模型族：full 双审。',
      existsSync(join(plan.dir, 'force-sign.md')) ? '- 双签曾由用户强制放行（见 force-sign.md）。' : '',
      '',
      `交付文档：${plan.deliverPath}`,
      `需求原文：${join(plan.dir, 'requirement.md')}`,
      `澄清后需求文档：${join(plan.dir, 'requirement-final.md')}`,
    ]
    writeFileSync(join(plan.dir, 'gate-report.md'), lines.filter((line) => line !== undefined).join('\n'), 'utf8')
  }

  private writeState(plan: PlanState): void {
    if (!existsSync(plan.dir)) return
    writeFileSync(join(plan.dir, 'state.json'), JSON.stringify(plan, null, 2), 'utf8')
  }

  private readArtifact(dir: string, name: string): string {
    const path = join(dir, name)
    if (!existsSync(path)) throw new Error(`阶段产物缺失：${name}（作者会话未按要求落盘）`)
    const text = readFileSync(path, 'utf8')
    if (text.trim().length <= 2) throw new Error(`阶段产物为空：${name}`)
    return text
  }

  private readOptional(dir: string, name: string): string {
    const path = join(dir, name)
    return existsSync(path) ? readFileSync(path, 'utf8') : ''
  }

  private extractSection(doc: string, heading: string): string | null {
    const match = doc.match(new RegExp(`##\\s*${heading}\\s*\\n([\\s\\S]*?)(?=\\n##|$)`))
    return match ? match[1].trim() : null
  }

  private requirePlan(taskId: string): Task {
    const task = this.deps.tasks.getTask(taskId)
    if (!task || task.kind !== 'plan' || !task.plan) throw new Error(`计划任务不存在: ${taskId}`)
    return task
  }
}

function dateStamp(): string {
  const now = new Date()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}${m}${d}`
}