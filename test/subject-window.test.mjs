import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installSubjectWindow } from 'dsh-work-context/subject-window'

// Contract test. The host owns the shared timeline and supplies its trusted revision.
test('a shared checkpoint binds to the host timeline, scope and last local utterance', async () => {
  const events = []
  const message = (id, role, kind, text) => ({
    id, role, source: { kind }, content: [{ type: 'text', text }],
  })
  function add(type, data, intent) {
    events.push({ seq: events.length, type, data, ...intent })
  }
  const user = message('u', 'user', 'user', '等我核对。')
  const reply = message('a', 'assistant', 'model', '记录'.repeat(1000))
  const append = { surfaceOp: 'append' }
  add('turn/start', { turn: 1 })
  add('user/message', user, append)
  add('user/message', message('r', 'user', 'runtime-context', '当前状态'), append)
  add('assistant/message', { message: reply }, append)
  add('turn/end', { turn: 1 })
  add('turn/start', { turn: 2 })
  const session = {
    id: 'local', get seq() { return events.length },
    surface: { nodes: [1, 2, 3], contentGeneration: 1 },
    eventAt: n => events[n], snapshotEvents: () => events.slice(),
    deriveEventMessage: e => e.type === 'user/message' ? e.data : e.data.message,
    requestHeader: () => ({ config: { provider: 'fixture', model: 'text' } }),
    append: batch => batch.forEach(args => add(...args)),
  }
  const view = {
    avatarId: 'a', through: 3, checkpoint: { scopeId: 'scope-A' },
    prefix: [{ seq: 1, avatarId: 'a', role: 'user', text: user.content[0].text }],
    events: [
      { seq: 2, avatarId: 'b', role: 'user', text: '另一会话' },
      { seq: 3, avatarId: 'a', role: 'assistant', text: reply.content[0].text },
    ],
  }
  let current = false, preStep, dispose, continuations = 0
  const avatars = {
    snapshot: () => view, sequence: (_, id) => ({ u: 1, a: 3 })[id],
    projection: () => '共享状态', hasRevision: () => true, current: () => current,
  }
  const ctx = {
    on(name, listener) { assert.equal(name, 'agent/pre-step'); preStep = listener },
    effect(fn) { dispose = fn() },
    logger: { warn: assert.fail },
    sessions: { flush: async () => true },
    sessionPersistence: { open: async () => ({ read: async () => ({ events: structuredClone(events) }), close() {} }) },
    llm: { resolveModelInfo: async () => ({ context: { contextWindow: 16000 }, defaultMaxTokens: 512 }) },
    tokenMeter: {
      estimateMessage: m => Buffer.byteLength(m.content[0].text),
      measure: () => ({ totalTokens: 7000 }),
    },
  }
  installSubjectWindow(ctx, avatars)
  assert.throws(() => installSubjectWindow(ctx, avatars), /CONFLICT/)
  const advance = () => preStep({
    agent: { session, inbox: { hasPending: false } },
    turn: 2, signal: new AbortController().signal, messages: [],
  }, () => ++continuations)
  await advance()
  assert.equal(events.length, 6, 'stale host snapshot must not be committed')
  current = true
  await advance()
  assert.equal(continuations, 2)
  assert.equal(events.length, 10)
  assert.equal(avatars.window.boundary(session, view), 3)
  const wrongScope = { ...view, checkpoint: { scopeId: 'scope-B' } }
  assert.throws(() => avatars.window.boundary(session, wrongScope), /INVALID_SURFACE/)
  view.prefix[0].text = '改写原件'
  assert.throws(() => avatars.window.boundary(session, view), /INVALID_SURFACE/)
  dispose()
  assert.equal(avatars.window, undefined)
})
