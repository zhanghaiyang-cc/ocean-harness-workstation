/**
 * 目标模式编排器：一轮 = 80 步（预算插件 goalMode 严格累计，插话不重置），
 * 轮边界由本服务发带哨兵的继续 prompt 显式开启。跑满 maxRounds 未完成 →
 * continue 关口（needs_you）；模型报 done → 提前收尾（review）。
 * 状态全部存 Task.goalState（tasks.json），重启由 recoverOnStartup 补关口。
 */
import { randomUUID } from 'node:crypto'
import type { GoalState, ModelRef, PermissionMode, Task } from '../../../shared/types.ts'
import { clampRounds, parseGoalProgress } from '../../../shared/goalProgress.ts'
import type { TaskService } from '../TaskService.ts'
import { continuePrompt, firstRoundPrompt } from './prompts.ts'

export interface GoalServiceDeps {
  tasks: TaskService
}

export class GoalService {
  private readonly deps: GoalServiceDeps
  /** 正在推进的任务，防止并发 advance。 */
  private readonly advancing = new Set<string>()
  /** 用户叫停后不再推进。 */
  private readonly stopped = new Set<string>()

  constructor(deps: GoalServiceDeps) {
    this.deps = deps
  }

  createGoal(input: {
    workspaceId: string | null
    goal: string
    model?: ModelRef | null
    permissionMode?: PermissionMode
    maxRounds?: number
  }): Task {
    const goal = input.goal.trim()
    if (!goal) throw new Error('请先输入需求再发起目标模式。')
    const maxRounds = clampRounds(input.maxRounds, 3)
    const goalState: GoalState = {
      taskId: '',
      objective: null,
      round: 0,
      maxRounds,
      batchRounds: maxRounds,
      done: [],
      todo: [],
      status: 'running',
      gate: null,
      parseMisses: 0,
    }
    const task = this.deps.tasks.createTask({
      workspaceId: input.workspaceId,
      title: `目标 · ${goal.slice(0, 20)}`,
      goal,
      model: input.model ?? null,
      ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
      kind: 'goal',
      goalState,
    })
    goalState.taskId = task.id
    this.deps.tasks.updateGoalState(task.id, goalState)
    void this.advance(task.id)
    return task
  }

  /** 关口决策：continue = 再跑 N 轮；finish = 结束任务。 */
  resolveGate(taskId: string, optionId: 'continue' | 'finish', rounds?: number): Task {
    const task = this.requireGoal(taskId)
    const state = task.goalState!
    const gate = state.gate
    if (!gate) throw new Error('当前没有等待决策的关口')
    state.gate = null
    if (optionId === 'finish') {
      state.status = 'stopped'
      this.deps.tasks.updateGoalState(taskId, state)
      this.deps.tasks.planMarker(taskId, 'note', `用户结束目标：已完成 ${state.round} 轮。`)
      this.deps.tasks.finishPlanTask(taskId)
      return this.requireGoal(taskId)
    }
    const extra = clampRounds(rounds, gate.defaultRounds)
    state.maxRounds = state.round + extra
    state.batchRounds = extra
    state.status = 'running'
    state.error = undefined
    this.stopped.delete(taskId)
    this.deps.tasks.updateGoalState(taskId, state)
    this.deps.tasks.planMarker(taskId, 'note', `用户选择继续：再跑 ${extra} 轮（总上限 ${state.maxRounds}）。`)
    this.deps.tasks.resumePlanTask(taskId)
    void this.advance(taskId)
    return this.requireGoal(taskId)
  }

  /** 失败/重启后用户点「继续」。 */
  resume(taskId: string): Task {
    const task = this.requireGoal(taskId)
    const state = task.goalState!
    if (state.gate) return this.resolveGate(taskId, 'continue')
    if (state.status === 'done' || state.status === 'stopped') return task
    state.status = 'running'
    state.error = undefined
    this.stopped.delete(taskId)
    this.deps.tasks.updateGoalState(taskId, state)
    this.deps.tasks.resumePlanTask(taskId)
    void this.advance(taskId)
    return this.requireGoal(taskId)
  }

  /** 目标面板重设轮数：语义 = 已用轮数 + 新填轮数。 */
  setMaxRounds(taskId: string, rounds: number): Task {
    const task = this.requireGoal(taskId)
    const state = task.goalState!
    const extra = clampRounds(rounds, 3)
    state.maxRounds = state.round + extra
    state.batchRounds = extra
    this.deps.tasks.updateGoalState(taskId, state)
    this.deps.tasks.planMarker(taskId, 'note', `用户重设轮数：再跑 ${extra} 轮（总上限 ${state.maxRounds}）。`)
    // 停在 continue 关口时重设即视为继续。
    if (state.gate?.kind === 'continue') {
      state.gate = null
      state.status = 'running'
      this.deps.tasks.updateGoalState(taskId, state)
      this.deps.tasks.resumePlanTask(taskId)
      void this.advance(taskId)
    }
    return this.requireGoal(taskId)
  }

  /** 重启恢复：running 的目标任务已被 TaskService 落 needs_you，这里补关口。 */
  recoverOnStartup(): void {
    for (const task of this.deps.tasks.listTasks()) {
      if (task.kind !== 'goal' || !task.goalState) continue
      const state = task.goalState
      if (state.status === 'done' || state.status === 'stopped' || state.gate) continue
      if (task.status === 'running' || task.status === 'queued' || task.status === 'needs_you') {
        state.gate = {
          id: `gate_${randomUUID().slice(0, 8)}`,
          kind: 'resume',
          title: `目标停在第 ${state.round + 1} 轮`,
          detail: state.error ? `上次失败原因：${state.error}` : '上次退出时目标仍在执行。继续将开启新一轮（80 步）。',
          defaultRounds: Math.max(1, state.maxRounds - state.round),
          createdAt: Date.now(),
        }
        state.status = 'gate'
        this.deps.tasks.updateGoalState(task.id, state)
        this.deps.tasks.parkPlanTask(task.id)
      }
    }
  }

  // ---- 编排 ----

  private async advance(taskId: string): Promise<void> {
    if (this.advancing.has(taskId)) return
    this.advancing.add(taskId)
    this.stopped.delete(taskId)
    try {
      for (;;) {
        if (this.stopped.has(taskId)) return
        const task = this.deps.tasks.getTask(taskId)
        const state = task?.goalState
        if (!task || !state || state.gate || state.status !== 'running') return
        if (task.status === 'cancelled') return

        const first = state.round === 0
        const prompt = first
          ? firstRoundPrompt(task.goal, state.maxRounds)
          : continuePrompt({
              round: state.round + 1,
              maxRounds: state.maxRounds,
              objective: state.objective ?? task.goal,
              todo: state.todo,
              parseMisses: state.parseMisses,
            })
        if (!first) {
          this.deps.tasks.planMarker(taskId, 'note', `第 ${state.round + 1} / ${state.maxRounds} 轮开始`)
        }
        const result = await this.deps.tasks.runGoalTurn(taskId, prompt)
        if (this.stopped.has(taskId)) return
        const latest = this.deps.tasks.getTask(taskId)
        if (!latest?.goalState) return
        const live = latest.goalState
        if (result.status === 'cancelled' || latest.status === 'cancelled') return

        const progress = parseGoalProgress(result.text)
        if (progress) {
          live.parseMisses = 0
          if (progress.objective) live.objective = progress.objective
          if (progress.done.length > 0) live.done = progress.done
          if (progress.todo.length > 0) live.todo = progress.todo
          if (progress.note) live.lastNote = progress.note
        } else {
          live.parseMisses += 1
        }
        if (!live.objective) live.objective = task.goal
        live.round += 1

        if (progress?.status === 'done') {
          live.status = 'done'
          this.deps.tasks.updateGoalState(taskId, live)
          this.deps.tasks.planMarker(taskId, 'note', `目标达成（第 ${live.round} 轮）：${live.objective}`)
          this.deps.tasks.finishPlanTask(taskId)
          return
        }
        if (result.status !== 'review') {
          // needs_you（失败/审批）等：挂 resume 关口，不自动续轮。
          live.status = 'gate'
          live.error = latest.lastError
          live.gate = {
            id: `gate_${randomUUID().slice(0, 8)}`,
            kind: 'resume',
            title: `第 ${live.round} 轮未能正常结束`,
            detail: latest.lastError ?? '本轮被中断，继续将开启新一轮。',
            defaultRounds: Math.max(1, live.maxRounds - live.round),
            createdAt: Date.now(),
          }
          this.deps.tasks.updateGoalState(taskId, live)
          this.deps.tasks.parkPlanTask(taskId)
          return
        }
        if (live.round >= live.maxRounds) {
          live.status = 'gate'
          live.gate = {
            id: `gate_${randomUUID().slice(0, 8)}`,
            kind: 'continue',
            title: `已跑满 ${live.round} 轮，目标尚未完成`,
            detail: live.lastNote ?? '模型未提供本轮小结，详见时间线。',
            defaultRounds: live.batchRounds,
            createdAt: Date.now(),
          }
          this.deps.tasks.updateGoalState(taskId, live)
          this.deps.tasks.planMarker(taskId, 'warn', `已跑满 ${live.round} 轮仍未完成，等待用户决定是否继续。`)
          this.deps.tasks.parkPlanTask(taskId)
          return
        }
        this.deps.tasks.updateGoalState(taskId, live)
        // 下一轮：继续 prompt 首行带哨兵，插件据此重置 80 步。
        // 回合 settle 后任务是 review，runGoalTurn 会按状态自动选 reopen；
        // 不能再先拨回 running，否则会把 running 留在开局状态。
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const task = this.deps.tasks.getTask(taskId)
      if (task?.goalState && !this.stopped.has(taskId)) {
        const state = task.goalState
        state.status = 'gate'
        state.error = message
        state.gate = {
          id: `gate_${randomUUID().slice(0, 8)}`,
          kind: 'resume',
          title: '目标执行出错',
          detail: message,
          defaultRounds: Math.max(1, state.maxRounds - state.round),
          createdAt: Date.now(),
        }
        this.deps.tasks.updateGoalState(taskId, state)
        this.deps.tasks.parkPlanTask(taskId, message)
      }
    } finally {
      this.advancing.delete(taskId)
    }
  }

  private requireGoal(taskId: string): Task {
    const task = this.deps.tasks.getTask(taskId)
    if (!task || task.kind !== 'goal' || !task.goalState) throw new Error(`目标任务不存在: ${taskId}`)
    return task
  }
}