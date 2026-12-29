import type { DeliverableFile, TimelineEvent } from './types.ts'
import { imageBlocks } from './toolContent.ts'

function resolveOutput(cwd: string, path: string): string | null {
  if (!path || /[\0$`~]/.test(path) || path.split(/[\\/]/).includes('..')) return null
  if (/^(?:\/|[A-Za-z]:[\\/])/.test(path)) return path
  return cwd ? `${cwd.replace(/[\\/]$/, '')}/${path.replace(/^\.\//, '')}` : null
}

// Recover simple literal writes from older turns that stopped before present.
function shellWrites(command: string, cwd: string): string[] {
  const dir = command.match(/^\s*cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&]+))\s*&&\s*/)
  const base = dir ? resolveOutput(cwd, dir[1] || dir[2] || dir[3]) : cwd
  if (!base) return []
  const script = command.slice(dir?.[0].length ?? 0)
  const paths: string[] = []
  const add = (value: string) => {
    const path = resolveOutput(base, value)
    if (path && /\.[a-z0-9]{1,12}$/i.test(path)) paths.push(path)
  }
  const redirect = script.match(/^(?:cat|echo|printf)\b[^\n;|&>]*>\s*(?:"([^"]+)"|'([^']+)'|([^\s;&<>]+))/)
  if (redirect) add(redirect[1] || redirect[2] || redirect[3])
  if (!/^python(?:3(?:\.\d+)?)?\s+(?:-\s*)?<</.test(script)) return paths
  const literals = new Map<string, string>()
  for (const line of script.split('\n')) {
    const assignment = line.match(/^\s*(\w+)\s*=\s*(['"])(.*?)\2\s*$/)
    if (assignment) literals.set(assignment[1], assignment[3])
    const write = line.match(/^\s*(?:with\s+)?open\(\s*(?:(['"])(.*?)\1|(\w+))\s*,\s*(?:mode\s*=\s*)?['"][wx]b?['"]/)
    if (write) add(write[2] || literals.get(write[3]) || '')
  }
  return paths
}

export function sessionArtifacts(events: TimelineEvent[], cwd: string) {
  const files = new Map<string, DeliverableFile & { source: 'present' | 'tool'; seq: number }>()
  const calls = new Map<string, Extract<TimelineEvent, { kind: 'tool' }>>()
  const images = new Map<string, string>()
  const record = (file: DeliverableFile, source: 'present' | 'tool', seq: number) => {
    const path = resolveOutput(cwd, file.path)
    if (!path) return
    const key = path.replaceAll('\\', '/')
    const previous = files.get(key)
    if (previous?.source === 'present' && source === 'tool') return
    files.set(key, { path, description: file.description || previous?.description, source, seq })
  }
  for (const event of events) {
    if (event.kind === 'deliverables') {
      for (const file of event.files) record(file, event.source, event.seq)
      continue
    }
    if (event.kind !== 'tool') continue
    if (event.rawInput) calls.set(event.toolCallId, event)
    if (event.status !== 'completed') continue
    const call = calls.get(event.toolCallId) ?? event
    const input = call.rawInput as Record<string, unknown> | undefined
    const path = input?.file_path ?? input?.path
    if (/^(write|edit|write_file|edit_file)$/i.test(call.title) && typeof path === 'string') {
      record({ path }, 'tool', event.seq)
    }
    if (call.title === 'bash' && typeof input?.command === 'string') {
      for (const output of shellWrites(input.command, cwd)) record({ path: output }, 'tool', event.seq)
    }
    if (/^(read|read_file|view_image)$/i.test(call.title)) continue
    imageBlocks(event.content).forEach(({ mimeType, data }, i) => {
      if (/^image\/(png|jpeg|gif|webp|avif)$/i.test(mimeType)) images.set(`${event.toolCallId}:${i}`, `data:${mimeType};base64,${data}`)
    })
  }
  return { files: [...files.values()].sort((a, b) => b.seq - a.seq), images: [...images.values()].reverse() }
}
