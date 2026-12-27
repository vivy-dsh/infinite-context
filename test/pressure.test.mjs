import test from 'node:test'
import assert from 'node:assert/strict'
import { packUsers } from '../src/work-view.mjs'
import { compactTurns } from '../src/index.mjs'
import { foldRuns, transport, resilient } from '../src/pressure.mjs'

const scope = {
  subjectId: 'subject_11111111-1111-4111-8111-111111111111',
  sessionId: 'audit',
  maxBytes: 4096,
}
const text = (s) => ({ type: 'text', text: s })

test('arithmetic runs round trip with exceptions, seq gaps and withdrawals', () => {
  const rows = Array.from({ length: 3000 }, (_, i) => [
    i * 4 + (i > 111 ? 5 : 0),
    0,
    'Review ' + i + ' carefully',
  ])
  rows[60][2] = 'Revoke authorization'
  rows[100][2] = 'Review 0100 carefully'
  rows[130][1] = 1
  const packed = packUsers(rows)
  assert.ok(packed.length < 25)
  assert.deepEqual(
    packed.flatMap((r) =>
      Array.isArray(r)
        ? [r]
        : Array.from({ length: r.count }, (_, i) => [
            r.seq + i * r.step,
            r.block,
            r.before + (r.first + i) + r.after,
          ]),
    ),
    rows,
  )
  const turns = rows.map(([, , user]) => ({ user, assistant: 'ok' }))
  const result = compactTurns(turns, { ...scope, packed: true })
  assert.ok(result.ok)
  const [{ ref }] = result.lookup({ kind: 'user', query: 'Review 2876 carefully' }).matches
  assert.equal(result.lookup({ kind: 'user', id: ref.id }).text, turns[2876].user)
  assert.ok(JSON.stringify(result.context).includes('Revoke authorization'))
})

test('oversized public reply preview is explicit and searchable without truncating the source', () => {
  const user = '用户条件',
    assistant = 'Start ' + '日记'.repeat(90000) + ' unique tail'
  assert.equal(compactTurns([{ user, assistant }], scope).reason, 'protected-overflow')
  const r = compactTurns([{ user, assistant }], { ...scope, previewLatest: true })
  assert.ok(r.ok && r.bytes <= scope.maxBytes)
  assert.deepEqual(r.context.recent, [])
  assert.match(r.context.checkpoint.latestUnverified[2], /unique tail$/)
  assert.equal(r.lookup({ query: 'unique tail' }).matches.length, 1)
})

test('transport preserves user commands, call pairs, novel content and both edges', () => {
  const unit = 'a'.repeat(31) + 'z'
  const body = unit.repeat(100) + 'exception' + unit.repeat(90) + ' end'
  assert.match(foldRuns(body), /exception.* end$/)
  const call = { type: 'tool-call', id: 'x', name: 'read', arguments: '{}' }
  const source = [
    { role: 'user', content: [text(body)] },
    { role: 'assistant', content: [call] },
    {
      role: 'tool',
      toolCallId: 'x',
      content: [text(Array.from({ length: 10000 }, (_, i) => i + ' ').join('') + 'END')],
    },
  ]
  const snapshot = structuredClone(source)
  const view = transport(source, 5000, () => 10)
  assert.deepEqual(source, snapshot)
  assert.deepEqual(view.slice(0, 2), source.slice(0, 2))
  assert.equal(view[2].toolCallId, 'x')
  assert.match(view[2].content[0].text, /^0 1 .*\n.*省略.*\n.*END$/)
  assert.deepEqual(
    transport(source, 100000, () => 10),
    source,
  )
})

test('partial failure, cooldown, recovery and abort have distinct outcomes', async () => {
  let calls = 0,
    warnings = 0
  const state = { failures: 0, cooldown: 0 }
  const request = {
    messages: [
      { role: 'user', content: [text('history')] },
      { role: 'user', content: [text('secret focus')] },
    ],
  }
  async function* stream() {
    calls++
    yield { type: 'block-end', block: text('model') }
    yield { type: 'finish', reason: { kind: calls < 3 ? 'error' : 'stop' } }
  }
  const run = () => Array.fromAsync(resilient(request, stream, state, () => warnings++))
  for (let i = 0; i < 5; i++) {
    const r = await run()
    assert.equal(r.length, 3)
    assert.match(r[1].block.text, /应急.*\nhistory|应急.*\nuser .*history/)
    assert.doesNotMatch(r[1].block.text, /secret focus/)
  }
  assert.equal(calls, 2)
  assert.equal(warnings, 5)
  assert.equal((await run())[0].block.text, 'model')
  assert.equal(state.failures, 0)
  request.signal = AbortSignal.abort()
  await assert.rejects(run(), { name: 'AbortError' })
  assert.equal(calls, 3)
})

test('repeated auxiliary outages keep original attribution without nesting checkpoint frames', async () => {
  const state = { cooldown: 0, failures: 0 }
  async function* fail() {
    throw Error('offline')
  }
  let first = { role: 'user', content: [text('My name is N')] }
  for (let i = 1; i <= 30; i++) {
    const msgs = [
      first,
      { role: 'assistant', content: [text('I promised to call you back')] },
      ...Array.from({ length: 30 }, (_, j) => ({
        role: 'assistant',
        content: [text('log'.repeat(100) + ' record ' + i + '/' + j)],
      })),
      { role: 'user', content: [text('summarize')] },
    ]
    const [, { block }] = await Array.fromAsync(resilient({ messages: msgs }, fail, state, () => {}))
    assert.match(block.text, /user .*My name is N/)
    assert.match(block.text, /assistant .*I promised to call you back/)
    assert.ok(block.text.includes('record ' + i + '/29'))
    assert.ok(block.text.length < 1900)
    assert.equal(block.text.split('本地应急摘录').length, 2)
    first = {
      role: 'user',
      source: { kind: 'compact-checkpoint' },
      content: [text('checkpoint'), block, text('end')],
    }
  }
})
