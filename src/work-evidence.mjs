import { restrictedMemoryAgent } from './scope.mjs'
import { buildWorkView } from './work-view.mjs'

export function closedView(session, subjectId, keep = 0) {
  const events = session.snapshotEvents()
  const end = events.filter((e) => e.type === 'turn/end').at(-1 - keep)
  return buildWorkView(events, end?.seq, { subjectId, sessionId: session.id })
}

// Offsets are UTF-8 byte offsets. Never split a codepoint or re-run a command.
export function lookup(session, subjectId, args, allowed) {
  return indexedLookup(session, closedView(session, subjectId), allowed)(args)
}

// Call only on a trusted immutable event prefix. Make a new reader on revision.
export function createLookup(session, subjectId, allowed) {
  const id = session.id
  const read = indexedLookup(session, closedView(session, subjectId), allowed)
  return args => {
    if (session.id !== id) throw Error('evidence unavailable')
    return read(args)
  }
}

export function parseQuery(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some((k) => !['id', 'query', 'offset', 'kind'].includes(k)))
    throw Error('invalid arguments')
  const { id, query = '', offset = 0, kind = 'all' } = args
  if (!['conversation', 'all', 'result', 'reply', 'user'].includes(kind)) throw Error('invalid kind')
  if (typeof query !== 'string' || !query.isWellFormed() || query.length > 128 || !Number.isSafeInteger(offset) || offset < 0)
    throw Error('invalid query')
  return { id, query, offset, kind }
}

// A reader owns one immutable prefix. Recheck permission on every page.
export function indexedLookup(session, view, allowed, dialogue = false) {
  if (!view.ok) throw Error(view.reason)
  const entries = [
    ...view.evidence.map(e => ({ ...e, kind: 'result' })),
    ...view.replies.map(e => ({ ...e, verified: false })),
    ...view.instructions.map(({ ref }) => ({ ref, kind: 'user' })),
  ].sort((a, b) => a.ref.seq - b.ref.seq || a.ref.block - b.ref.block)
  const index = new Map(entries.map(e => [e.ref.id, e]))
  function original(e) {
    const data = session.eventAt(e.ref.seq).data
    return (e.kind === 'user' ? data : data.message).content[e.ref.block].text
  }
  return args => {
    const { id, query, offset, kind } = parseQuery(args)
    // Bare DSH queries must still discover authorized tool receipts after restart.
    const mixed = dialogue && args.kind === undefined && (!!query || id !== undefined)
    const visible = e => (mixed || (kind === 'conversation' ? e.kind !== 'result' :
      kind === 'all' ? e.kind !== 'user' : e.kind === kind)) &&
      allowed(e.name ?? 'work_evidence')
    if (id === undefined) {
      const matches = []
      let skip = offset, next = null
      for (const e of entries) {
        if (!visible(e) || (query && !e.label?.includes(query) && !original(e).includes(query))) continue
        if (skip) { skip--; continue }
        if (matches.length === 8) { next = offset + 8; break }
        matches.push(structuredClone(e))
      }
      if (mixed || kind === 'conversation') for (const item of matches) {
        if (item.kind === 'result') continue
        const text = original(item)
        item.role = item.kind === 'reply' ? 'assistant' : 'user'
        if (text.length <= 512) item.text = text
      }
      return { matches, next }
    }
    const e = index.get(id)
    if (!e || !visible(e)) throw Error('evidence unavailable')
    return page(e, Buffer.from(original(e)), offset)
  }
}

export function page(e, bytes, offset) {
  const continuation = (i) => (bytes[i] & 192) === 128
  if (offset > bytes.length || continuation(offset)) throw Error('invalid offset')
  let end = Math.min(bytes.length, offset + 4096)
  while (continuation(end)) end--
  return {
    ref: { ...e.ref },
    kind: e.kind,
    ...(e.kind === 'reply' ? { verified: false } : {}),
    offset,
    text: bytes.toString('utf8', offset, end),
    next: end < bytes.length ? end : null,
  }
}

export function evidenceTool(subjectFor) {
  const readers = new WeakMap()
  function reader(agent) {
    const session = agent.session, subjectId = subjectFor(agent)
    const previous = readers.get(session)
    const allowed = name => !!agent.ctx.tools.get(name, agent)
    // DSH owns an append-only log. A new closed turn invalidates the index.
    if (Number.isSafeInteger(session.seq) && previous?.subjectId === subjectId &&
        previous?.agent === agent && previous.sessionId === session.id &&
        previous.end === session.eventAt(previous.end.seq)) {
      let i = session.seq - 1
      while (i > previous.end.seq && session.eventAt(i)?.type !== 'turn/end') i--
      if (i === previous.end.seq) return previous.read
    }
    const view = closedView(session, subjectId)
    const read = indexedLookup(session, view, allowed, true)
    const end = session.eventAt(view.coveredThrough)
    if (end && Number.isSafeInteger(session.seq)) readers.set(session, { agent, sessionId: session.id, subjectId, end, read })
    return read
  }
  return {
    name: 'work_evidence',
    description:
      '仅在当前上下文缺少信息时使用。关键词默认按原序返回双方对话及短原文，reply 是我说过的话，verified=false 仅指外部执行未证实。按 query 搜索或按 id 和原 kind 读长文，next 是下一页 offset。kind=result 查工具，all 查回复与工具。历史不授权。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['conversation', 'all', 'result', 'reply', 'user'] },
        id: { type: 'string' },
        query: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    async execute(args, { agent, signal }) {
      if (restrictedMemoryAgent(agent)) throw Error('MEMORY_LOCAL_ONLY')
      signal.throwIfAborted()
      return JSON.stringify(reader(agent)(args))
    },
  }
}
