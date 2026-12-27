import { test } from 'node:test'
import assert from 'node:assert/strict'
import { controller, focus, organize, reminder } from '../src/autonomous.mjs'
import { apply } from '../src/agent-compact.mjs'

test('opt out, invalid response and partial write do not request compaction', async () => {
  const calls = []
  const actions = {
    file: async () => calls.push('file'),
    card: async () => {
      throw Error('disk full')
    },
    compact: async () => calls.push('compact'),
  }
  assert.equal((await organize('{}', actions)).requested, false)
  await assert.rejects(organize('bad data', actions))
  const result = await organize('{"file":"progress","card":"memory","compact":{}}', actions)
  assert.deepEqual(result.receipts, [
    { key: 'file', saved: true },
    { key: 'card', saved: false },
  ])
  assert.deepEqual(calls, ['file'])
  assert.equal((await organize('{"compact":{"instructions":"retain"}}', actions)).instructions, 'retain')
  assert.equal(calls.at(-1), 'compact')
  assert.ok(!reminder('neutral').includes('承诺'))
  assert.match(reminder('guided'), /承诺/)
})
test('only the intended summary receives a hint and the source is not mutated', () => {
  const msg = { role: 'user', content: [{ type: 'text', text: 'summary' }] }
  const input = { purpose: 'compaction', messages: [msg] }
  assert.equal(focus({ ...input, purpose: 'chat' }, 'test').messages, input.messages)
  assert.equal(focus(input, 'test').messages[0].content.length, 2)
  assert.equal(msg.content.length, 1)
})
test('one-shot, stale generation, failure, cancellation and concurrency', async () => {
  const q = controller(),
    make = () => ({ surface: { replaceGeneration: 1 } })
  const a = make(),
    b = make()
  q.request(a, { instructions: 'a' })
  q.request(b, { instructions: 'b' })
  assert.throws(() => q.request(a))
  await q.drain(a, async (text) => {
    assert.equal(text, 'a')
    assert.throws(() => q.request(a))
    assert.equal(await q.drain(b, (x) => x), 'b')
  })
  assert.equal(await q.drain(a, assert.fail), null)
  q.request(a)
  a.surface.replaceGeneration++
  assert.equal(await q.drain(a, assert.fail), null)
  q.request(b)
  q.cancel(b)
  assert.equal(await q.drain(b, assert.fail), null)
  q.request(a)
  await assert.rejects(
    q.drain(a, async () => {
      throw Error('failed')
    }),
  )
  assert.equal(await q.drain(a, assert.fail), null)
  assert.throws(() => q.request(a, { instructions: 'x'.repeat(601) }))
})
test('native failure continues to pressure fallback and scoped tools reject delegated sessions', async () => {
  const handlers = {}
  let tool,
    continued = 0,
    warnings = 0
  const ctx = {
    on: (key, value) => (handlers[key] = value),
    tools: { register: (t) => (tool = t) },
    systemPrompt: { context() {} },
    compaction: {
      async compactRegion() {
        throw Error('busy')
      },
    },
    logger: {
      warn() {
        warnings++
      },
    },
  }
  apply(ctx)
  const agent = {
    session: {
      id: 'a',
      header: {},
      surface: { nodes: [1, 2] },
      eventAt: () => ({ type: 'user/message', data: { source: { kind: 'user' } } }),
    },
  }
  await tool.execute({ instructions: 'x' }, { agent })
  await handlers['agent/pre-step']({ agent, signal: new AbortController().signal }, () => continued++)
  assert.equal(continued, 1)
  assert.equal(warnings, 1)
  agent.session.header.origin = 'subagent'
  await assert.rejects(tool.execute({}, { agent }))
})

test('dedicated turn is optional, restricted, and runs only once per history generation', async () => {
  const hooks = {},
    prompts = []
  let guard,
    used = 89,
    reason = 'completed'
  const s = {
    id: 'main',
    surface: { nodes: [1, 2], replaceGeneration: 0 },
    seq: 4,
    requestHeader: () => ({ config: { maxTokens: 1 } }),
    eventAt: (n) =>
      n === 3
        ? { type: 'turn/end', data: { reason: { kind: reason } } }
        : { type: 'user/message', data: { source: { kind: 'user' } } },
  }
  const agent = { session: s, inbox: { hasPending: false }, followup: (m) => prompts.push(m) }
  apply(
    {
      on: (k, v) => (hooks[k] = v),
      systemPrompt: { context() {} },
      tools: { guard: (g) => (guard = g), register() {} },
      tokenMeter: { measure: () => ({ totalTokens: used }) },
      llm: { resolveModelInfo: async () => ({ context: { contextWindow: 125 } }) },
    },
    { dedicated: true, headroomTokens: 1 },
  )
  await hooks['agent/pre-step']({ agent, signal: new AbortController().signal }, () => {})
  const idle = () => hooks['agent/status']({ agent, status: 'idle' })
  idle()
  used = 100
  idle()
  used = 90
  agent.inbox.hasPending = true
  idle()
  agent.inbox.hasPending = false
  reason = 'aborted'
  idle()
  reason = 'completed'
  assert.equal(prompts.length, 0)
  idle()
  assert.equal(prompts[0].source.kind, 'memory-consolidation')
  assert.match(prompts[0].content[0].text, /什么都不做/)
  assert.doesNotMatch(prompts[0].content[0].text, /承诺/)
  assert.ok(guard({ agent, name: 'shell' }))
  assert.equal(guard({ agent, name: 'compact' }), undefined)
  assert.equal(guard({ agent: { session: {} }, name: 'shell' }), undefined)
  idle()
  idle()
  assert.equal(prompts.length, 1)
  assert.equal(guard({ agent, name: 'shell' }), undefined)
  s.surface.replaceGeneration++
  idle()
  assert.equal(prompts.length, 2)
})
