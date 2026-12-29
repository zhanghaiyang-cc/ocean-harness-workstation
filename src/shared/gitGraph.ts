/**
 * Lane layout for the commit graph: pure data, no Electron. The renderer draws
 * one dot per commit and one curve per parent edge; row order is the order the
 * commits came out of `git log`, so a parent is always below its child unless
 * the limit cut it off (those edges are dropped).
 */

export interface GraphCommitInput {
  hash: string
  parents: string[]
}

export interface GraphNode {
  row: number
  lane: number
  /** Palette slot for this commit's line. */
  color: number
}

export interface GraphEdge {
  fromRow: number
  fromLane: number
  toRow: number
  toLane: number
  color: number
}

export interface GraphLayout {
  nodes: GraphNode[]
  edges: GraphEdge[]
  /** Wide enough for every lane the layout ever used. */
  lanes: number
}

export function computeGraph(commits: GraphCommitInput[]): GraphLayout {
  const rowOf = new Map<string, number>()
  commits.forEach((commit, row) => {
    if (!rowOf.has(commit.hash)) rowOf.set(commit.hash, row)
  })

  const lanes: Array<string | null> = []
  const laneColor: number[] = []
  let nextColor = 0
  let maxLane = -1
  const nodes: GraphNode[] = []

  const freeLane = (): number => {
    const hole = lanes.indexOf(null)
    if (hole !== -1) return hole
    lanes.push(null)
    laneColor.push(0)
    return lanes.length - 1
  }

  for (let row = 0; row < commits.length; row += 1) {
    const commit = commits[row]
    let lane = lanes.indexOf(commit.hash)
    if (lane === -1) {
      lane = freeLane()
      laneColor[lane] = nextColor
      nextColor += 1
    }
    lanes[lane] = commit.hash
    nodes.push({ row, lane, color: laneColor[lane] })
    if (lane > maxLane) maxLane = lane

    const [first, ...extra] = commit.parents
    lanes[lane] = first ?? null
    for (const parent of extra) {
      if (!parent || lanes.includes(parent)) continue
      const target = freeLane()
      lanes[target] = parent
      laneColor[target] = nextColor
      nextColor += 1
      if (target > maxLane) maxLane = target
    }
  }

  const edges: GraphEdge[] = []
  for (let row = 0; row < commits.length; row += 1) {
    const node = nodes[row]
    for (const parent of commits[row].parents) {
      const target = rowOf.get(parent)
      if (target === undefined || target <= row) continue
      edges.push({
        fromRow: row,
        fromLane: node.lane,
        toRow: target,
        toLane: nodes[target].lane,
        color: nodes[target].color,
      })
    }
  }

  return { nodes, edges, lanes: maxLane + 1 }
}

export type RefKind = 'head' | 'local' | 'remote' | 'tag'

export interface CommitRef {
  name: string
  kind: RefKind
}

/** `%D` decorations, e.g. "HEAD -> master, origin/master, tag: v1.2". */
export function parseRefs(raw: string[]): CommitRef[] {
  const refs: CommitRef[] = []
  for (const item of raw) {
    let text = item.trim()
    if (!text) continue
    if (text.startsWith('tag: ')) {
      text = text.slice(5).trim()
      if (text) refs.push({ name: text, kind: 'tag' })
      continue
    }
    // "HEAD -> master" and "origin/HEAD -> origin/master" both mean the
    // branch right after the arrow is what the symbolic ref points at.
    const arrow = text.indexOf(' -> ')
    if (arrow !== -1) {
      const isHead = text.slice(0, arrow) === 'HEAD'
      text = text.slice(arrow + 4).trim()
      if (text) refs.push({ name: text, kind: isHead ? 'head' : 'remote' })
      continue
    }
    if (text === 'HEAD') continue
    refs.push({ name: text, kind: text.includes('/') ? 'remote' : 'local' })
  }
  return refs
}