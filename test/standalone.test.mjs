import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compactTurns } from 'dsh-work-context'
import plugin from 'dsh-work-context/dsh'

const scope = {
  subjectId: 'subject_12345678-1111-4111-8111-111111111111',
  sessionId: 'station-17',
  maxBytes: 1300,
}
const pair = (user, assistant) => ({ user, assistant })
const input = () => [
  pair('请等待确认。', '🚀'.repeat(2048) + '温度 17 °C'),
  pair('撤销上次决定。\n改成「不操作」。', '确认。'.repeat(2048)),
  pair('核对读数？', '我将回看原文。'),
]
const bytes = value => Buffer.byteLength(JSON.stringify(value))

test('byte budget includes the latest pair and JSON escaping, with stable references', () => {
  const turns = input()
  const result = compactTurns(turns, scope)
  assert.equal(result.changed, true)
  assert.deepEqual(turns, input())
  assert.equal(bytes(result.context), result.bytes)
  assert.ok(result.bytes <= scope.maxBytes && result.bytes < result.originalBytes)
  assert.deepEqual(result.context.checkpoint.user.map(item => item[2]), turns.slice(0, 2).map(t => t.user))
  assert.equal(result.context.checkpoint.completion, 'unverified')
  assert.deepEqual(result.context.recent, turns.slice(-1))
  assert.equal(result.lookup({ query: '回看原文' }).matches.length, 0)
  const [{ ref }] = result.lookup({ query: '温度' }).matches
  const replay = compactTurns(JSON.parse(JSON.stringify(turns)), scope)
  assert.deepEqual(replay.context, result.context)
  turns[0].assistant = 'new'
  assert.deepEqual(result.lookup({ id: ref.id }), replay.lookup({ id: ref.id }))
  assert.equal(result.lookup({ id: ref.id }).next, 4096)
  assert.equal(result.lookup({ id: ref.id, offset: 8192 }).text, '温度 17 °C')
  assert.equal(result.lookup({ id: ref.id }).verified, false)
  assert.throws(() => compactTurns(turns, scope).lookup({ id: ref.id }), /unavailable/)
  for (const other of [{ sessionId: 'different' }, { subjectId: scope.subjectId.replace('1234', '9999') }]) {
    assert.throws(() => compactTurns(input(), { ...scope, ...other }).lookup({ id: ref.id }), /unavailable/)
  }
})

test('no compaction within budget, no silent loss if mandatory text cannot fit', () => {
  const recent = input()
  const maxBytes = bytes({ checkpoint: null, recent })
  const full = compactTurns(recent, { ...scope, maxBytes })
  assert.deepEqual(full, {
    ok: true, changed: false, bytes: maxBytes, originalBytes: maxBytes, context: { checkpoint: null, recent },
  })
  const overflow = { ok: false, reason: 'protected-overflow' }
  for (const turns of [
    [recent[0]], [pair('不能切'.repeat(500), 'ok'), recent[2]], [recent[1], recent[0]],
  ]) assert.deepEqual(compactTurns(turns, scope), overflow)
})

test('only public completed pairs are accepted in the plain text API', () => {
  for (const turns of [[], null, [null], [pair('x', 1)], [{ user: 'x' }],
    [pair('x', '\ud800')], [{ ...pair('x', 'ok'), toolCalls: ['write'] }], new Array(1)]) {
    assert.throws(() => compactTurns(turns, scope), TypeError)
  }
  for (const invalid of [{ subjectId: 'x' }, { sessionId: ' ' }, { maxBytes: NaN }, { maxBytes: -1 }])
    assert.throws(() => compactTurns(input(), { ...scope, ...invalid }))
})

test('replay of more than eight replies uses match offsets independent from byte offsets', () => {
  const turns = Array.from({ length: 13 }, (_, i) => pair('U' + i, i === 12 ? 'recent' : 'A'.repeat(3000) + i))
  const result = compactTurns(turns, scope)
  const first = result.lookup({})
  const rest = result.lookup({ offset: first.next })
  assert.equal(first.matches.length, 8)
  assert.equal(rest.matches.length, 4)
  assert.equal(rest.next, null)
  assert.equal(result.lookup({ id: rest.matches.at(-1).ref.id }).text, turns[11].assistant)
})

test('the plugin refuses unbound subjects, forwarded sessions and permission lookup failures', async t => {
  const previous = process.env.DSH_SUBJECT_ID
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_SUBJECT_ID
    else process.env.DSH_SUBJECT_ID = previous
  })
  process.env.DSH_SUBJECT_ID = 'invalid'
  assert.throws(() => plugin.apply({}), /SUBJECT_REQUIRED/)
  process.env.DSH_SUBJECT_ID = scope.subjectId
  let evidence
  plugin.apply({
    systemPrompt: { section() {} },
    tools: { register(tool) { evidence = tool }, guard() {} },
    provide() {}, on() {},
  })
  const execute = (agent) => evidence.execute({}, { agent, signal: new AbortController().signal })
  for (const agent of [
    { session: { id: 'im-' + 'f'.repeat(32) } },
    { session: { id: 'forward', header: { origin: 'subagent' } } },
    { session: { id: 'external' }, ctx: { get: () => ({ sessions: { of: () => true } }) } },
    { session: { id: 'external' }, ctx: { get() { throw Error('offline') } } },
  ]) await assert.rejects(execute(agent), /LOCAL_ONLY/)
  const old = { session: { id: 'old', header: {}, snapshotEvents: () => [{ type: 'turn/end' }] } }
  await assert.rejects(execute(old), /UNBOUND/)
  process.env.DSH_SUBJECT_ID = scope.subjectId.replace('1234', '9999')
  await assert.rejects(execute(old), /SCOPE/)
})
