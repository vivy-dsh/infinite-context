import { isSubjectId } from './scope.mjs'
import { buildWorkView, renderWorkView } from './work-view.mjs'
import { lookup } from './work-evidence.mjs'

export { buildWorkView, renderWorkView, lookup }
export { contextBudget } from './window-common.mjs'

const size = (value) => Buffer.byteLength(JSON.stringify(value))
const content = (text) => [{ type: 'text', text }]

// Translate only completed, public text pairs. Never silently discard tool calls,
// hidden blocks, permissions or other fields from a richer transcript.
function textPair(turn) {
  if (!turn || typeof turn !== 'object' || Array.isArray(turn) ||
      Object.keys(turn).length !== 2 ||
      !['user', 'assistant'].every(key => Object.hasOwn(turn, key) &&
        typeof turn[key] === 'string' && turn[key].isWellFormed())) {
    throw new TypeError('Expected { user: string, assistant: string } for each completed turn')
  }
  return { user: turn.user, assistant: turn.assistant }
}

function history(pairs) {
  const events = []
  const push = (type, data, surfaceOp) => events.push({ seq: events.length, type, data, surfaceOp })
  for (const [index, { user, assistant }] of pairs.entries()) {
    const turn = index + 1
    push('turn/start', { turn })
    push('user/message', {
      id: 'u' + turn, role: 'user', source: { kind: 'user' }, content: content(user),
    }, 'append')
    push('assistant/message', {
      turn, step: 1,
      message: { id: 'a' + turn, role: 'assistant', source: { kind: 'model' }, content: content(assistant) },
    }, 'append')
    push('turn/end', { turn })
  }
  return events
}

// The caller owns the original transcript and authenticates its scope. Only
// JSON.stringify(context) goes into the budget. Keep lookup on the host side.
export function compactTurns(turns, { subjectId, sessionId, maxBytes } = {}) {
  if (!isSubjectId(subjectId) || typeof sessionId !== 'string' || !sessionId.trim())
    throw new TypeError('Expected subject_<uuid> and a non-empty sessionId')
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new RangeError('Invalid maxBytes')
  if (!Array.isArray(turns) || !turns.length) throw new TypeError('Expected at least one completed turn')
  const pairs = Array.from(turns, textPair)
  const full = { checkpoint: null, recent: pairs }
  const originalBytes = size(full)
  if (originalBytes <= maxBytes)
    return { ok: true, changed: false, originalBytes, bytes: originalBytes, context: full }
  const recent = [pairs.pop()]
  const overhead = size({ checkpoint: null, recent }) - size(null)
  if (!pairs.length || overhead >= maxBytes) return { ok: false, reason: 'protected-overflow' }
  const events = history(pairs)
  const view = buildWorkView(events, events.length - 1, { subjectId, sessionId })
  const rendered = renderWorkView(view, { limit: maxBytes - overhead, measure: Buffer.byteLength })
  if (!rendered.ok) return { ok: false, reason: rendered.reason }
  const context = { checkpoint: JSON.parse(rendered.text), recent }
  const session = { id: sessionId, snapshotEvents: () => events, eventAt: n => events[n] }
  return {
    ok: true, changed: true, originalBytes, bytes: size(context), context,
    lookup: args => lookup(session, subjectId, args, name => name === 'work_evidence'),
  }
}
