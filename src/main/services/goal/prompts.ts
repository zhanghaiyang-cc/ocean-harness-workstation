/**
 * 目标模式提示词。进度块用行格式（objective/status/done/todo/note），
 * 解析器在 shared/goalProgress.ts；哨兵必须是继续 prompt 的首行。
 */
import { GOAL_ROUND_SENTINEL } from '../BudgetPlugin.ts'

const PROGRESS_SPEC = `每轮结束时必须输出一个进度块（ fenced 代码块，语言标记 goal-progress），格式：
\`\`\`goal-progress
objective: 要完成xxxxx（一句最终目标，设定后保持稳定，除非用户插话纠偏）
status: in-progress 或 done
done:
- 已完成的事项（累计列出）
todo:
- 接下来要做的事项
note: 本轮一句话小结
\`\`\`
判定最终目标确已达成时 status 写 done，并在正文附验收说明（做了什么、如何验证的）；未达成一律 in-progress，不要为了结束而谎报 done。`

export function firstRoundPrompt(goal: string, maxRounds: number): string {
  return [
    '你现在处于「目标执行模式」：围绕一个最终目标多轮持续推进，直到达成或用户叫停。',
    `用户需求：${goal}`,
    '请先把它提炼为一句最终目标（objective: 要完成…），然后立即开始执行，无需向用户确认目标。',
    `本轮预算 80 步（60 步时会提醒收敛），最多先跑 ${maxRounds} 轮；跑满仍未完成会由工作台询问用户是否继续。`,
    '用户中途插话是纠偏或补充指示：纳入执行、必要时修正 objective，但不会重置本轮步数预算。',
    PROGRESS_SPEC,
  ].join('\n\n')
}

export function continuePrompt(input: {
  round: number
  maxRounds: number
  objective: string
  todo: string[]
  parseMisses: number
}): string {
  const lines = [
    `${GOAL_ROUND_SENTINEL} 第 ${input.round} / ${input.maxRounds} 轮。`,
    `最终目标：${input.objective}`,
  ]
  if (input.todo.length > 0) lines.push(`待做事项：\n${input.todo.map((item) => `- ${item}`).join('\n')}`)
  lines.push('继续推进目标。本轮预算重新计 80 步；结束时输出 goal-progress 进度块；目标达成则 status: done 并附验收说明。')
  if (input.parseMisses >= 2) {
    lines.push('【重要】你已连续多轮未输出 goal-progress 进度块，本轮务必在结尾补上，否则工作台无法跟踪进度。')
  } else if (input.parseMisses === 1) {
    lines.push('上一轮未输出 goal-progress 进度块，本轮务必补上。')
  }
  return lines.join('\n\n')
}