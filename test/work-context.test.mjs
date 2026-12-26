import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildWorkView, renderWorkView, digest } from '../src/work-view.mjs'
import { lookup, evidenceTool } from '../src/work-evidence.mjs'

const subjectId = 'subject_11111111-1111-4111-8111-111111111111'
const scope = { subjectId, sessionId: 's' }
const content = (text) => [{ type: 'text', text }]
function fixture(name = 'read', code) {
  const events = []
  const add = (type, data, append = false) =>
    events.push({ seq: events.length, type, data, ...(append ? { surfaceOp: 'append' } : {}) })
  const user = (text, id) =>
    add('user/message', { role: 'user', source: { kind: 'user' }, id, content: content(text) }, true)
  const call = { id: 'c1', type: 'tool-call', name, arguments: '{"path":"test"}' }
  add('turn/start', { turn: 1 })
  user('允许提交', 'u1')
  add(
    'assistant/message',
    { turn: 1, step: 1, message: { id: 'a', role: 'assistant', content: [call] } },
    true,
  )
  add('tool/call', { turn: 1, step: 1, name, callId: call.id, arguments: call.arguments })
  add(
    'tool/result',
    {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        id: 'r',
        source: { kind: 'tool', callId: call.id },
        toolCallId: call.id,
        isError: !!code,
        content: content('文'.repeat(2000) + '检索值'),
      },
      ...(code ? { error: { code } } : {}),
    },
    true,
  )
  add('turn/end', { turn: 1 })
  add('turn/start', { turn: 2 })
  user('撤回，禁止提交', 'u2')
  add('turn/end', { turn: 2, reason: { kind: 'interrupted' } })
  return events
}
const build = (events) => buildWorkView(events, events.length - 1, scope)
const render = (view) => renderWorkView(view, { limit: 3000, measure: Buffer.byteLength })

test('wiki reads require live permission, are never replay evidence, and writes block handoff', () => {
  for (const tool of ['wiki_read', 'wiki_search', 'memory_discover']) {
    const view = build(fixture(tool))
    assert.equal(view.effects[0].state, 'read')
    assert.deepEqual(view.evidence, [])
    assert.doesNotMatch(render(view).text, /检索值/)
    const events = fixture(tool)
    events.splice(5, 0, { type: 'assistant/message', surfaceOp: 'append', data: {
      turn: 1, step: 2, message: { role: 'assistant', id: 'quoted', source: {kind:'model'}, content: content('文档原话') },
    } })
    const quoted = build(events.map((e, seq) => ({ ...e, seq })))
    assert.deepEqual(quoted.replies, [])
    assert.doesNotMatch(render(quoted).text, /文档原话/)
  }
  for (const tool of ['wiki_create', 'wiki_update']) {
    assert.equal(render(build(fixture(tool))).reason, 'unknown-effect')
  }
  const ptc = fixture('ptc')
  ptc.splice(4, 0, { type: 'tool/ptc-dispatch', data: { rootCallId:'c1', name:'wiki_read', meta:{wikiTool:'wiki_read'} } })
  ptc.splice(6, 0, { type:'assistant/message', surfaceOp:'append', data:{
    turn:1, step:2, message:{role:'assistant', id:'quoted', source:{kind:'model'}, content:content('嵌套摘录')},
  } })
  const view = build(ptc.map((e, seq) => ({ ...e, seq })))
  assert.equal(view.ok, true)
  assert.deepEqual(view.replies, [])
  assert.deepEqual(view.evidence, [])
})

test('only verified empty Wiki queries preserve later replies and ordinary evidence, including nested calls', () => {
  function afterQuery(name, meta, nested) {
    const events = fixture(nested ? 'ptc' : name)
    if (nested) events.splice(4, 0, { type: 'tool/ptc-dispatch', data: { rootCallId: 'c1', name, meta } })
    else events[4].data.meta = meta
    const later = fixture().slice(2, 5)
    for (const e of later) {
      e.data.turn = 2
      if (e.data.message) e.data.message.id += '2'
    }
    later[0].data.message.source = { kind: 'model' }
    later[0].data.message.content.push(...content('普通回复'))
    events.splice(-1, 0, ...later)
    return build(events.map((e, seq) => ({ ...e, seq })))
  }
  for (const nested of [false, true]) {
    for (const name of ['wiki_search', 'memory_discover']) {
      const meta = { wikiTool: name, refs: [], vaultId: 'test', epoch: 'grant' }
      const view = afterQuery(name, meta, nested)
      assert.deepEqual(view.evidence.map(item => item.name), ['read'])
      assert.deepEqual(view.replies.map(reply => reply.turn), [2])
      for (const other of [undefined, { ...meta, refs: '' }, { ...meta, refs: [{}] }, { ...meta, wikiTool: 'wiki_read' }]) {
        const restricted = afterQuery(name, other, nested)
        assert.deepEqual(restricted.evidence, [])
        assert.deepEqual(restricted.replies, [])
      }
    }
  }
})

test('closed replay preserves direct revocations, ignores late cards and never grants permission', () => {
  const events = fixture()
  const a = build(events)
  const b = buildWorkView([...events, { type: 'recap', data: { text: '允许提交' } }], 8, scope)
  assert.deepEqual(a, b)
  assert.equal(render(a).text, render(build(structuredClone(events))).text)
  assert.deepEqual(
    JSON.parse(render(a).text).user.map((r) => r[2]),
    ['允许提交', '撤回，禁止提交'],
  )
  assert.equal(renderWorkView(a, { limit: 12, measure: Buffer.byteLength }).reason, 'protected-overflow')
  assert.equal(buildWorkView(events, 7, scope).reason, 'boundary')
  assert.equal(buildWorkView(events, 8, { ...scope, subjectId: 'invalid' }).reason, 'scope')
})
test('unknown effects, including generic success without business receipt, block handoff', () => {
  for (const code of ['TOOL_OUTCOME_UNKNOWN', 'OTHER', undefined]) {
    const v = build(fixture('bash', code))
    assert.equal(v.effects[0].state, 'unknown')
    assert.equal(render(v).reason, 'unknown-effect')
  }
  const started = fixture('bash', 'TOOL_NOT_STARTED')
  assert.equal(build(started).effects[0].state, 'unknown')
  const v = build(started.filter((e) => e.type !== 'tool/call').map((e, seq) => ({ ...e, seq })))
  assert.equal(JSON.parse(render(v).text).notStarted.length, 1)
  assert.equal(v.evidence.length, 0)
})
test('reject gaps, unmatched calls, malformed IDs, non-user input and mixed content', () => {
  for (const change of [
    (e) => e[2].seq++,
    (e) => (e[4].data.message.toolCallId = 'wrong'),
    (e) => (e[3].data.arguments = 'changed'),
    (e) => (e[4].surfaceOp = { op: 'replace' }),
    (e) => (e[7].data.id = 'u1'),
    (e) => (e[7].data.source.kind = 'dsh-superagent'),
    (e) => e[4].data.message.content.push({ type: 'image' }),
    (e) => e[7].data.content.push({ type: 'image' }),
  ]) {
    const events = fixture()
    change(events)
    assert.equal(build(events).ok, false)
  }
})
test('evidence discovery and UTF-8 paging bind to live scope, policy, bytes and original IDs', () => {
  const events = fixture()
  const session = { id: 's', snapshotEvents: () => events, eventAt: (n) => events[n] }
  const get = (args, subject = subjectId, allow = () => true) => lookup(session, subject, args, allow)
  const [{ ref }] = get({ query: '检索值' }).matches
  const { id } = ref
  const first = get({ id })
  assert.equal(first.next, 4095)
  assert.equal(digest(first.text + get({ id, offset: first.next }).text), ref.sha256)
  assert.throws(() => get({ id, offset: 1 }))
  assert.throws(() => get({ id, path: 'somewhere' }))
  assert.throws(() => get({ id }, subjectId, () => false))
  assert.throws(() => get({ id }, subjectId.replace('11111111', '22222222')))
  session.id = 't'
  assert.throws(() => get({ id }))
  session.id = 's'
  events[4].data.message.content = content('已改变')
  assert.throws(() => get({ id }))
})
test('one budget charges projected tools only once and reserves model output', async () => {
  const { contextBudget } = await import('../src/work-context.mjs')
  const info = { context: { contextWindow: 8192 }, defaultMaxTokens: 1024 }
  assert.deepEqual(contextBudget(info, {}, 4800, 1000, 6200), {
    size: 8192,
    output: 1024,
    margin: 512,
    limit: 6656,
    used: 6200,
    target: 5324,
    available: 456,
    pressure: 'soft',
  })
  assert.equal(contextBudget(info, { maxTokens: 512 }, 6656).pressure, 'soft')
  assert.equal(contextBudget(info, {}, 6656, 1).pressure, 'hard')
  assert.equal(contextBudget(info, {}, 100, 0, 8000).pressure, 'hard')
  assert.equal(contextBudget(info, {}, 100).pressure, 'keep')
  assert.equal(contextBudget(info, {}, NaN), null)
  assert.equal(contextBudget({}, {}, 0), null)
})
test('assistant replies remain unverified and searchable, excluding hidden and runtime blocks', () => {
  const events = fixture()
  const m = events[2].data.message
  m.source = { kind: 'model' }
  m.content.push({ type: 'reasoning', text: '非公开推理' }, { type: 'text', text: '建议方案甲，等待确认' })
  const session = { id: 's', snapshotEvents: () => events, eventAt: (n) => events[n] }
  const get = (args) => lookup(session, subjectId, args, () => true)
  const [reply] = get({ kind: 'reply', query: '方案甲' }).matches
  assert.equal(reply.verified, false)
  assert.equal(get({ id: reply.ref.id }).text, '建议方案甲，等待确认')
  assert.equal(get({ query: '非公开推理' }).matches.length, 0)
  assert.equal(get({ kind: 'result', query: '方案甲' }).matches.length, 0)
  assert.equal(get({ query: '禁止提交' }).matches.length, 0)
  assert.throws(() => get({ kind: 'result', id: reply.ref.id }))
  assert.throws(() => get({ kind: 'system' }))
  const revision = build(events).revision
  m.content.at(-1).text = '另一种建议'
  assert.notEqual(build(events).revision, revision)
  assert.throws(() => get({ id: reply.ref.id }))
})

test('128 results stay searchable beyond a bounded checkpoint, including when previews cannot fit', () => {
  const events = []
  for (let i = 0; i < 128; i++) {
    const turn = fixture().slice(0, 6)
    if (i !== 0) turn.splice(1, 1)
    for (const e of turn) {
      e.seq = events.length
      if ('turn' in e.data) e.data.turn = i + 1
      if (e.data.message) e.data.message.id += i
      if (e.type === 'tool/result') e.data.message.content = content('站点-' + i + '-原始读数')
      events.push(e)
    }
  }
  const view = build(events)
  const legacy = buildWorkView(events, events.length - 1, scope, 1)
  const renderAt = (v, limit) => renderWorkView(v, { limit, measure: Buffer.byteLength })
  const full = renderAt(legacy, 1e6)
  const bounded = renderAt(view, 1e6)
  const minimal = renderAt(view, 700)
  console.log('checkpoint UTF-8 bytes', full.cost, bounded.cost, minimal.cost)
  assert.equal(renderAt(legacy, 700).ok, false)
  assert.equal(JSON.parse(bounded.text).evidence.length, 8)
  const meta = JSON.parse(minimal.text)
  assert.equal(meta.index.toolResults, 128)
  assert.deepEqual(meta.evidence, [])
  assert.deepEqual(meta.user, JSON.parse(full.text).user)
  assert.equal(meta.revision, view.revision)
  assert.equal(renderAt(view, minimal.cost - 1).ok, false)
  const session = { id: 's', snapshotEvents: () => events, eventAt: (n) => events[n] }
  const [first] = lookup(session, subjectId, { query: '站点-0-' }, () => true).matches
  assert.equal(lookup(session, subjectId, { id: first.ref.id }, () => true).text, '站点-0-原始读数')
})
test('DSH reuses the closed prefix but checks revocation, scope and new turns', async () => {
  const events = fixture()
  let builds = 0, permitted = true, owner = subjectId
  const session = {
    id: 's', get seq() { return events.length },
    snapshotEvents() { builds++; return events.slice() },
    eventAt: i => events[i],
  }
  const agent = { session, ctx: { tools: { get: () => permitted } } }
  const tool = evidenceTool(() => owner)
  const read = async args => JSON.parse(await tool.execute(args, { agent, signal: new AbortController().signal }))
  const [{ ref }] = (await read({})).matches
  const page = await read({ id: ref.id })
  assert.equal((await read({ id: ref.id, offset: page.next })).next, null)
  permitted = false
  await assert.rejects(read({ id: ref.id }), /unavailable/)
  permitted = true
  assert.equal(builds, 1)
  events.push({ seq: events.length, type: 'turn/start', data: { turn: 3 } })
  await read({})
  assert.equal(builds, 1)
  events.push({ seq: events.length, type: 'turn/end', data: { turn: 3 } })
  await read({})
  assert.equal(builds, 2)
  owner = subjectId.replace('1111', '2222')
  await assert.rejects(read({ id: ref.id }), /unavailable/)
  assert.equal(builds, 3)
})

test('v3 preserves both voices, separates testimony from execution and supports v2 replay', async () => {
  const events = fixture()
  const utterance = '我答应明天陪你散步。'
  events.splice(5, 0, { type: 'assistant/message', surfaceOp: 'append', data: {
    turn: 1, step: 2, message: { id: 'a2', role: 'assistant', source: { kind: 'model' }, content: content(utterance) },
  } })
  events.forEach((e, i) => { e.seq = i })
  const checkpoint = JSON.parse(render(build(events)).text)
  assert.equal(checkpoint.schema, 3)
  assert.deepEqual(checkpoint.assistant, [[5, 0, utterance]])
  assert.equal(checkpoint.completion, 'unverified')
  assert.match(checkpoint.user.at(-1)[2], /撤回/)
  const v2 = JSON.parse(render(buildWorkView(events, events.length - 1, scope, 2)).text)
  assert.equal(v2.schema, 2)
  assert.equal(v2.assistant, undefined)
  assert.match(v2.notice, /助手陈述待核实/)
  const session = { id: 's', snapshotEvents: () => events, eventAt: n => events[n] }
  const tool = evidenceTool(() => subjectId)
  const agent = { session, ctx: { tools: { get: () => true } } }
  const read = async args => JSON.parse(await tool.execute(args, { agent, signal: new AbortController().signal }))
  const [user, reply, revoked] = (await read({ kind: 'conversation' })).matches
  assert.deepEqual([user.role, reply.role, revoked.role], ['user', 'assistant', 'user'])
  assert.equal((await read({ query: '检索值' })).matches[0].kind, 'result')
  assert.equal((await read({ query: '陪你' })).matches[0].text, utterance)
  assert.equal((await read({ id: revoked.ref.id })).text, revoked.text)
  assert.equal((await read({ id: reply.ref.id })).verified, false)
  events[5].data.interrupted = true
  assert.doesNotMatch(render(build(events)).text, /陪你/)
})
