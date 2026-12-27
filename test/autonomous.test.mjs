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
