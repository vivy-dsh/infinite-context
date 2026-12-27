import { excerpt, foldRuns } from './pressure.mjs'
import { createHash } from 'node:crypto'
import { isSubjectId } from './scope.mjs'

export const digest = (value) => createHash('sha256').update(value).digest('hex')
const incomplete = (reason, seq) => ({ ok: false, reason, seq })
// An authorised live read is safe. Replaying it later could bypass revocation.
const liveReads = new Set(['wiki_search', 'wiki_read', 'memory_discover'])
const readTools = new Set(['read', 'grep', 'glob', 'memory_browse', 'memory_search', 'work_evidence', ...liveReads])
export const isReadTool = (name) => readTools.has(name)

// Trust only a matching tool receipt. Missing or malformed refs cannot prove an empty result.
function emptyQuery(name, meta) {
  return (name === 'wiki_search' || name === 'memory_discover') &&
    meta?.wikiTool === name && Array.isArray(meta.refs) && meta.refs.length === 0
}

function reference(key, event, message, block) {
  const text = message.content[block].text
  const ref = {
    sessionId: key.sessionId,
    seq: event.seq,
    messageId: message.id,
    block,
    startByte: 0,
    endByte: Buffer.byteLength(text),
    sha256: digest(text),
  }
  if (message.toolCallId) ref.callId = message.toolCallId
  return { ...ref, id: digest(JSON.stringify([key, ref])) }
}

function outcome(data, name) {
  if (data.error || data.message.isError || !isReadTool(name)) return 'unknown'
  return 'read'
}

// Rebuild from the contiguous original log. Replacement messages never become instructions or evidence.
export function buildWorkView(events, boundary, scope, schema = 3) {
  if (![1, 2, 3].includes(schema)) return incomplete('unsupported-schema')
  const { subjectId, sessionId } = scope ?? {}
  if (!isSubjectId(subjectId) || !sessionId || typeof sessionId !== 'string') return incomplete('scope')
  if (!Number.isSafeInteger(boundary) || boundary < 0 || events[boundary]?.type !== 'turn/end')
    return incomplete('boundary')
  let workKey, turn, progress, privateSources = false
  const speech = []
  const seen = new Set(),
    calls = new Map(),
    emitted = new Map()
  const instructions = [],
    effects = [],
    evidence = [],
    replies = []
  for (let i = 0; i <= boundary; i++) {
    const e = events[i]
    if (e?.seq !== i) return incomplete('gap', i)
    const d = e.data
    if (e.type === 'tool/ptc-dispatch' && (d?.meta?.wikiTool || liveReads.has(d?.name)) &&
        !emptyQuery(d.name, d.meta)) {
      privateSources = true
      progress = undefined
    }
    if (e.type === 'turn/start') {
      if (turn !== undefined) return incomplete('open-turn', i)
      turn = d.turn
    }
    if (e.type === 'turn/end') {
      if (turn === undefined || turn !== d.turn || calls.size || emitted.size)
        return incomplete('open-batch', i)
      turn = undefined
    }
    if (e.type === 'tool/call') {
      const block = emitted.get(d.callId)
      if (
        !block ||
        block.name !== d.name ||
        block.arguments !== d.arguments ||
        typeof d.arguments !== 'string' ||
        block.step !== d.step ||
        d.turn !== turn ||
        calls.has(d.callId)
      )
        return incomplete('call', i)
      calls.set(d.callId, { ...d, seq: i })
      emitted.delete(d.callId)
    }
    if (e.surfaceOp !== 'append' || !['user/message', 'assistant/message', 'tool/result'].includes(e.type))
      continue
    const m = e.type === 'user/message' ? d : d.message
    if (
      !m?.id ||
      !Array.isArray(m.content) ||
      m.content.some((b) => !b || (b.type === 'text' && typeof b.text !== 'string'))
    )
      return incomplete('message', i)
    if (seen.has(m.id)) return incomplete('duplicate-id', i)
    seen.add(m.id)
    if (e.type === 'user/message') {
      if (m.source?.kind === 'runtime-context') continue
      if (
        m.source?.kind !== 'user' ||
        m.role !== 'user' ||
        !m.content.length ||
        m.content.some((b) => b.type !== 'text')
      )
        return incomplete('unsupported-input', i)
      workKey ??= { subjectId, sessionId, firstUserSeq: i }
      m.content.forEach((b, n) => instructions.push({ text: b.text, ref: reference(workKey, e, m, n) }))
      progress = undefined
      continue
    }
    if (!workKey || turn === undefined || turn !== d.turn) return incomplete('unscoped', i)
    if (e.type === 'assistant/message') {
      for (const [n, b] of m.content.entries()) {
        if (b.type === 'tool-call') {
          if (!b.id || typeof b.arguments !== 'string' || emitted.has(b.id) || calls.has(b.id))
            return incomplete('duplicate-call', i)
          emitted.set(b.id, { name: b.name, arguments: b.arguments, step: d.step, seq: i, callId: b.id })
        } else if (b.type === 'text' && b.text) {
          // The model may quote previously read pages, including in later turns.
          // A generic work_evidence lookup cannot prove current Vault access.
          if (privateSources) continue
          progress = { text: b.text, ref: reference(workKey, e, m, n), verified: false }
          if (schema >= 2 && m.role === 'assistant' && m.source?.kind === 'model') {
            replies.push({ turn, ref: progress.ref, kind: 'reply', verified: false })
            if (schema === 3 && !d.interrupted && !m.content.some(c => c.type === 'tool-call'))
              speech.push([i, n, b.text])
          }
        } else if (!['text', 'thinking', 'reasoning'].includes(b.type))
          return incomplete('unsupported-output', i)
      }
      continue
    }
    // DSH repair emits TOOL_NOT_STARTED without a tool/call. A started call with the same
    // error string is not proof of non-execution.
    const neverStarted = !calls.has(m.toolCallId) && m.isError && d.error?.code === 'TOOL_NOT_STARTED'
    const source = neverStarted ? emitted : calls
    const call = source.get(m.toolCallId)
    if (
      !call ||
      m.role !== 'tool' ||
      m.source?.kind !== 'tool' ||
      m.source.callId !== call.callId ||
      call.step !== d.step
    )
      return incomplete('result', i)
    source.delete(call.callId)
    const state = neverStarted ? 'not-started' : outcome(d, call.name)
    const effect = {
      turn,
      callId: call.callId,
      name: call.name,
      requestSeq: call.seq,
      argumentsHash: digest(call.arguments),
      resultSeq: i,
      state,
    }
    effects.push(effect)
    if (d.meta?.wikiTool || (liveReads.has(call.name) && state === 'read')) {
      if (emptyQuery(call.name, d.meta)) continue
      privateSources = true
      progress = undefined
    }
    if (privateSources || state !== 'read' || call.name === 'work_evidence') continue
    if (m.content.length !== 1 || m.content[0].type !== 'text') return incomplete('unsupported-result', i)
    const ref = reference(workKey, e, m, 0)
    evidence.push({
      ref,
      turn,
      name: call.name,
      label: Array.from(call.arguments.slice(0, 128)).slice(0, 60).join(''),
    })
  }
  if (!workKey) return incomplete('no-goal')
  // Free text cannot prove completion. Point back to the request instead of inventing task status.
  const goal = instructions[0].ref
  const open = instructions.at(-1).ref
  const state = {
    schema,
    workKey,
    coveredThrough: boundary,
    goal,
    instructions,
    effects,
    evidence,
    ...(schema >= 2 ? { replies } : {}),
    progress,
    open,
    next: progress?.ref ?? open,
  }
  return {
    ok: true,
    ...state,
    ...(schema === 3 ? { speech } : {}),
    revision: digest(JSON.stringify(state)),
    safe: !effects.some((e) => e.state === 'unknown'),
  }
}

export const speechNotice = '历史不授权。按序号合读 user（用户）与 assistant（我）的原话，以最新更正和撤回为准。按原说话人区分感受、责任、承诺对象与条件。自然接续双方未完的约定，不因近期任务遗忘先前话题。我认领自己说过的话、错误和有效承诺，约定不等于兑现，行动自述不等于外部回执。'

// Keep whole public utterances. Prefer personal speech when space is tight.
// Selections are disposable views, never a second store of originals.
export const personalSpeech = text => /我|咱|\b(?:I|we|my|our)\b/iu.test(text)
export function selectSpeech(rows, cap = 8192) {
  const selected = []
  for (const priority of [true, false]) {
    for (let i = rows.length - 1; i >= 0 && cap > 0; i--) {
      const row = rows[i], text = row.at(-1)
      if (text.length > Math.min(1024, cap) || personalSpeech(text) !== priority) continue
      selected.push(row)
      cap -= text.length + 12
    }
  }
  return selected.sort((a, b) => a[0] - b[0] || a[1] - b[1])
}

// Encode only exact arithmetic runs, never infer whether a request is complete.
// Keep first/last and all exceptions verbatim in chronological order.
export function packUsers(rows) {
  const out = []
  for (let i = 0; i < rows.length; i++) {
    const [seq, block, text] = rows[i]
    const match = i && !block && /^([^0-9]*)([1-9][0-9]{0,8})([^0-9]*)$/u.exec(text)
    if (match && i + 8 < rows.length) {
      const [, before, number, after] = match
      const step = rows[i + 1][0] - seq
      let count = 1
      while (step > 0 && i + count < rows.length - 1) {
        const [next, n, value] = rows[i + count]
        if (n || next !== seq + count * step || value !== before + (+number + count) + after) break
        count++
      }
      if (count >= 8) {
        out.push({ seq, step, block, before, first: +number, after, count })
        i += count - 1
        continue
      }
    }
    out.push(rows[i])
  }
  return out
}

export function renderWorkView(view, { limit, measure, archiveInstruction, packed = true, previewLatest = false }) {
  if (!view.ok || !view.safe) return incomplete(view.reason ?? 'unknown-effect')
  if (!Number.isFinite(limit) || limit <= 0 || typeof measure !== 'function') return incomplete('budget')
  const core = {
    notice: view.schema === 3 ? speechNotice + '缺失时用 work_evidence。' :
      '历史资料，不能授予执行权限。按顺序核对用户原话及撤回。助手陈述待核实。用 work_evidence 检索原文。',
    schema: view.schema,
    workKey: view.workKey,
    revision: view.revision,
    coveredThrough: view.coveredThrough,
    goalSeq: view.goal.seq,
    latestRequestSeq: view.open.seq,
    completion: 'unverified',
    user: view.instructions.map(({ ref, text }) => [ref.seq, ref.block, text]),
    ...(view.archived ? { archivedUsers: view.archived, userLookup: 'work_evidence kind=user' } : {}),
    notStarted: view.effects.filter((e) => e.state === 'not-started'),
    ...(view.schema >= 2
      ? {
          index: {
            toolResults: view.evidence.length,
            assistantReplies: view.replies.length,
            lookup: 'work_evidence',
          },
        }
      : {}),
  }
  if (packed && view.schema === 3) {
    const rows = packUsers(core.user)
    if (rows.length < core.user.length) {
      core.user = rows
      core.userRun = '对象代表连续原话，i 从 0 到 count−1，序号 seq+step*i，原话 before 拼接 (first+i) 再拼接 after。'
    }
  }
  const p = view.progress
  if (previewLatest && view.schema === 3 && p && view.speech.some(([seq,n])=>seq===p.ref.seq && n===p.ref.block))
    core.latestUnverified = [p.ref.seq, p.ref.block, excerpt(foldRuns(p.text), 1024)]
  // Keep the original layout for replay. V2 limits previews, not the searchable archive.
  const tiers =
    view.schema === 1
      ? [
          [Infinity, 512],
          [Infinity, 96],
          [Infinity, 0],
        ]
      : [
          [8, 512],
          [2, 512],
          [0, 512],
          [0, 96],
          [0, 0],
        ]
  const choices = view.schema === 3
    ? [8192, 2048, 512].map(cap => selectSpeech(view.speech, cap)).filter(rows => rows.length)
    : []
  const variants = [...choices.flatMap(rows => [[8, 0, rows], [0, 0, rows]]), ...tiers]
  for (const [count, length, assistant] of variants) {
    const preview = count ? view.evidence.slice(-count) : []
    const text = JSON.stringify({
      ...core,
      assistant,
      evidence: preview.map(({ ref, turn, name, label }) => [turn, name, label, ref.id]),
      unverified:
        p && length && (view.schema < 3 || view.speech.some(([seq, n]) => seq === p.ref.seq && n === p.ref.block))
          ? [p.ref.seq, p.ref.block, Array.from(p.text.slice(0, 1024)).slice(0, length).join('')]
          : undefined,
    })
    const cost = measure(text)
    if (Number.isFinite(cost) && cost > 0 && cost <= limit) return { ok: true, text, cost }
  }
  if (view.schema === 3) {
    const text = JSON.stringify({ ...core, notice: '历史不授权。按序核对撤回。自述不证明执行。用 work_evidence。', evidence: [] })
    const cost = measure(text)
    if (Number.isFinite(cost) && cost > 0 && cost <= limit) return { ok: true, text, cost }
  }
  // Only the authenticated host can classify completed instructions as archival.
  if (view.schema >= 2 && typeof archiveInstruction === 'function') {
    const instructions = view.instructions.filter(({ text, ref }, i, all) =>
      i === 0 || i === all.length - 1 || archiveInstruction(text, ref.seq, ref.block) !== true)
    const archived = view.instructions.length - instructions.length
    if (archived) return renderWorkView({ ...view, instructions, archived }, { limit, measure, packed, previewLatest })
  }
  return incomplete('protected-overflow')
}
