// Offline report. Never executes commands from a trace or uploads its contents.
import { readFileSync, existsSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { stepTimings } from '../src/main/services/ComputerPerformance.ts'

const read = (path) =>
  readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
function median(values) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2
}

function report(dir) {
  const events = read(join(dir, 'trace.jsonl'))
  const timeline = read(join(dir, 'timeline.jsonl'))
  const perf = join(dir, 'performance.jsonl')
  const steps = existsSync(perf) ? read(perf) : stepTimings(events, [])
  const starts = events.filter((e) => e.type === 'step/start')
  const prompts = timeline.filter((r) => r.kind === 'user')
  const turns = prompts.map((p, i) => {
    const until = prompts[i + 1]?.at ?? Infinity
    const reply = timeline.filter((r) => r.kind === 'assistant' && r.at >= p.at && r.at < until).at(-1)
    const rows = steps.filter((r) => r.start >= p.at && r.start < until)
    const requests = rows.flatMap((r) => r.requests)
    return {
      turn: i + 1,
      ms: reply ? reply.at - p.at : null,
      steps: starts.filter((e) => e.time >= p.at && e.time < until).length,
      medianFirstEventMs: median(rows.map((r) => r.firstEventMs).filter(Number.isFinite)),
      toolMs: rows.reduce((n, r) => n + r.toolMs, 0),
      requestBytes: requests.length ? requests.reduce((n, r) => n + r.requestBytes, 0) : null,
      omitted: requests.length ? requests.reduce((n, r) => n + r.removedImages, 0) : null,
    }
  })
  return {
    turns,
    ms: turns.every((t) => t.ms !== null) ? turns.reduce((n, t) => n + t.ms, 0) : null,
    steps: starts.length,
  }
}

function compare(manifest) {
  const pairs = JSON.parse(readFileSync(manifest, 'utf8'))
  if (!Array.isArray(pairs) || !pairs.length) throw Error('需要配对记录')
  const used = new Set()
  const results = { baseline: [], candidate: [] }
  for (const pair of pairs) {
    for (const key of Object.keys(results)) {
      const { dir, success } = pair[key]
      const path = resolve(dirname(manifest), dir)
      if (used.has(path)) throw Error('不能重复使用同一目录')
      used.add(path)
      const run = report(path)
      if (
        !Array.isArray(success) ||
        success.length !== 5 ||
        success.some((s) => typeof s !== 'boolean') ||
        run.turns.length > 5
      )
        throw Error('每组应含五个任务的布尔验收结果')
      results[key].push({
        ...run,
        success: success.map((ok, i) => ok && run.turns[i]?.ms != null && run.turns[i].steps > 0),
      })
    }
  }
  const paired = pairs
    .map((_, i) => i)
    .filter((i) => Object.values(results).every((r) => r[i].success.every(Boolean)))
  const summary = Object.entries(results).map(([key, runs]) => ({
    version: key,
    groups: runs.length,
    paired: paired.length,
    successes: runs.flatMap((r) => r.success).filter(Boolean).length,
    total: runs.length * 5,
    medianMs: median(paired.map((i) => runs[i].ms)),
    medianSteps: median(paired.map((i) => runs[i].steps)),
    failuresByScenario: Array.from({ length: 5 }, (_, i) => runs.filter((r) => !r.success[i]).length).join(','),
  }))
  console.table(summary)
  const [a, b] = summary
  const pass =
    paired.length >= 10 &&
    b.successes >= a.successes &&
    b.medianMs <= a.medianMs * 0.5 &&
    b.medianSteps <= a.medianSteps * 0.7
  console.log(pass ? '达到性能与成功率门槛，另需核验跨应用安全回归' : '样本不足或未达到门槛')
  if (!pass) process.exitCode = 1
}
if (process.argv[2] === '--compare') compare(process.argv[3])
else if (process.argv[2]) {
  const { turns, ms, steps } = report(process.argv[2])
  console.table(turns)
  console.log({ ms, steps })
} else throw Error('node scripts/computer-trace.mjs <trace-dir> 或 --compare <pairs.json>')
