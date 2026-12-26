import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { globSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import {
  mountAgentLoopTestDependencies,
  mountAgentLoopTestHarness,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, LlmError, CONTEXT_WINDOW_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { interruptedTurnClosers } from '@deepseek-ai/dsh-session'
import { buildWorkView } from 'dsh-work-context'
import Meter from '@deepseek-ai/dsh-token-meter'
import { openNativeHistory } from 'dsh-work-context/native'
import work from 'dsh-work-context/dsh'

// Fault injection and replay checks also exercise the installed internal modules.
const base = import.meta.resolve('dsh-work-context/dsh')
const { createWindow, inspectHistory } = await import(new URL('window.mjs', base))
const { closedView } = await import(new URL('work-evidence.mjs', base))

const subject = (process.env.DSH_SUBJECT_ID = 'subject_11111111-1111-4111-8111-111111111111')
const root = join(process.cwd(), 'sessions')
if (!process.argv[2]) mkdirSync(root)
const ctx = new Context()
class Adapter extends LlmAdapter {
  requests = []
  size = 65536
  action
  async resolveModel(provider, id) {
    return {
      provider,
      id,
      name: id,
      context: { contextWindow: Number(id) || this.size },
      defaultMaxTokens: 1024,
    }
  }
  async *stream(o) {
    this.requests.push(o)
    if (this.overflow > 0) {
      this.overflow--
      throw new LlmError('fixture overflow', CONTEXT_WINDOW_EXCEEDED_CODE)
    }
    const block = this.action ?? { type: 'text', text: 'work'.repeat(3000) }
    this.action = undefined
    yield { type: 'block-start', index: 0, blockType: block.type }
    yield { type: 'block-end', index: 0, block }
    yield { type: 'finish', reason: { kind: block.type === 'tool-call' ? 'tool-calls' : 'stop' } }
  }
}
try {
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(Meter)
  await ctx.plugin(Persistence, { root, compression: 'zstd' })
  const adapter = new Adapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  let writes = 0
  ctx.tools.register({
    name: 'write',
    description: 'fixture',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    async execute() {
      writes++
      return 'written'
    },
  })
  ctx.systemPrompt.context({ name: 'card', order: 130, text: () => 'stable card', interpolate: false })
  const original = '业务证据' + '数'.repeat(6000) + '唯一值-643'
  ctx.tools.register({
    name: 'read',
    description: 'fixture',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    async execute() {
      return original
    },
  })
  await ctx.plugin(work)
  const harness = await mountAgentLoopTestHarness(ctx)
  let agent = process.argv[2]
    ? (await ctx.agents.resume({ resumeSessionId: 'w' })).agent
    : await harness.create('w', { provider: 'mock', model: 'mock', maxTokens: 1024 })
  agent.ctx.tools.restrict({ allow: ['work_evidence', 'read', 'write'] })
  assert.equal(ctx.tools.get('memory_search', agent), undefined)
  let session = agent.session
  async function ask(text, expectedError) {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await agent.whenIdle()
    const reason = session.snapshotEvents().at(-1).data.reason
    assert.equal(reason.kind, expectedError ? 'error' : 'completed', JSON.stringify(reason))
    if (expectedError) assert.match(reason.error.message, expectedError)
  }
  if (!process.argv[2]) {
    adapter.action = { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }
    await ask('统计数据')
    assert.equal(closedView(session, subject).evidence.length, 1)
    const log = session.snapshotEvents()
    const callIndex = log.findIndex((e) => e.type === 'tool/call')
    for (const [n, state] of [
      [0, 'not-started'],
      [1, 'unknown'],
    ]) {
      const prefix = log.slice(0, callIndex + n)
      const repaired = [...prefix, ...interruptedTurnClosers(prefix)]
      const v = buildWorkView(repaired, repaired.length - 1, { subjectId: subject, sessionId: session.id })
      assert.equal(v.effects[0].state, state)
    }
    assert.ok(adapter.requests[0].tools.some((t) => t.name === 'work_evidence'))
    await ask('改成只读')
    const cut = async () => ctx.compaction.compactNow(agent, new AbortController().signal, 'cmd')
    const count = session.seq
    const fake = (flush) =>
      createWindow(
        { tokenMeter: ctx.tokenMeter, sessions: { flush }, sessionPersistence: ctx.sessionPersistence },
        () => subject,
      )
    const failed = fake(async () => false)
    await assert.rejects(failed.replace(agent, { available: 10000 }), /NOT_DURABLE/)
    assert.equal(session.seq, count)
    let policy = true
    const changed = fake(async (s) => {
      policy = false
      return ctx.sessions.flush(s)
    })
    await assert.rejects(changed.replace(agent, { available: 10000, policy: () => policy }), /CHANGED/)
    assert.equal(session.seq, count)
    const a = await cut()
    assert.ok(a)
    await ask('继续核对')
    assert.equal(
      adapter.requests.at(-1).messages.filter((m) => m.source.kind === 'runtime-context').length,
      1,
    )
    const b = await cut()
    assert.ok(b)
    assert.ok(b.shadowedRange.start > b.shadowedRange.end)
    const events = session.snapshotEvents()
    for (const number of [1, 2, 3]) {
      const partial = { id: session.id, snapshotEvents: () => events.slice(0, -number) }
      assert.throws(() => inspectHistory(partial, subject, ctx.tokenMeter), /INVALID_HISTORY/)
    }
    assert.throws(
      () => inspectHistory(session, subject.replace('11111111', '22222222'), ctx.tokenMeter),
      /INVALID_HISTORY/,
    )
    const start = async (id) => {
      agent = await harness.create(id, { provider: 'mock', model: 'mock', maxTokens: 1024 })
      session = agent.session
    }
    await start('tiny')
    agent.model.select({ provider: 'mock', model: '1500' })
    const before = adapter.requests.length
    await ask('oversize' + 'x'.repeat(12000), /WORK_CONTEXT_BUDGET/)
    assert.equal(adapter.requests.length, before)
    assert.equal(session.deriveMessages().filter((m) => m.source.kind === 'user').length, 1)
    await start('auto')
    adapter.action = { type: 'tool-call', id: 'auto-read', name: 'read', arguments: '{}' }
    await ask('查看')
    await ask('保留尾部')
    const used = ctx.tokenMeter.measure(session).totalTokens
    agent.model.select({ provider: 'mock', model: String(Math.ceil(((used * 1.1 + 1024) * 16) / 15)) })
    await ask('触发卸载')
    assert.equal(session.snapshotEvents().filter((e) => e.type === 'compaction/prune').length, 1)
    const results = session.snapshotEvents().filter((e) => e.type === 'tool/result')
    assert.equal(results[1].data.message.id, results[0].data.message.id)
    assert.equal(results[0].data.message.content[0].text, original)
    agent.model.select({ provider: 'mock', model: '9000' })
    await ask('缩窗')
    assert.equal(session.snapshotEvents().filter((e) => e.type === 'compaction/end').length, 1)
    for (let i = 0; i < 32; i++) await ask('长跑' + i)
    assert.equal(
      session.snapshotEvents().filter((e) => e.type === 'turn/end' && e.data.reason.kind !== 'completed')
        .length,
      0,
    )
    const countAuto = session.snapshotEvents().filter((e) => e.type === 'compaction/end').length
    assert.ok(countAuto > 3)
    console.log('32 follow-up turns completed, automatic checkpoints:', countAuto)
    adapter.action = { type: 'tool-call', id: 'unsafe', name: 'write', arguments: '{}' }
    await ask('尝试写入')
    assert.equal(writes, 0)
    assert.equal(
      session.snapshotEvents().findLast((e) => e.type === 'tool/result').data.message.isError,
      true,
    )
    await start('batch')
    for (const id of ['first', 'second']) {
      adapter.action = { type: 'tool-call', id, name: 'read', arguments: '{}' }
      await ask(id)
    }
    await ask('保留近文')
    const batchWindow = createWindow(ctx, () => subject)
    const beforeBatch = session.seq
    const reduceBy = (n) =>
      agent.runMaintenance((signal) =>
        batchWindow.replace(agent, { signal, available: -n, pressure: 'hard' }),
      )
    assert.equal(await reduceBy(1000000), null)
    assert.equal(session.seq, beforeBatch)
    const firstResult = session.snapshotEvents().find((e) => e.type === 'tool/result')
    const needed = ctx.tokenMeter.estimateMessage(firstResult.data.message)
    assert.equal(await batchWindow.replace(agent, { available: 0, pressure: 'soft' }), null)
    assert.equal(session.seq, beforeBatch)
    const target = ctx.tokenMeter.measure(session).totalTokens - needed
    agent.model.select({ provider: 'mock', model: String(Math.ceil(((target + 1024) * 16) / 15)) })
    await ask('单条不够，两条可用')
    const ops = session
      .snapshotEvents()
      .slice(beforeBatch)
      .filter((e) => e.type.startsWith('compaction/') || e.surfaceOp?.op === 'replace')
    assert.deepEqual(
      ops.map((e) => e.type),
      ['compaction/prune', 'tool/result', 'compaction/prune', 'tool/result'],
    )
    const gain =
      ops[0].data.shadowedTokenCount +
      ops[2].data.shadowedTokenCount -
      ctx.tokenMeter.estimateMessage(ops[1].data.message) -
      ctx.tokenMeter.estimateMessage(ops[3].data.message)
    assert.ok(gain >= needed)
    assert.equal(inspectHistory(session, subject, ctx.tokenMeter).origins.size, 2)
    assert.equal(closedView(session, subject).evidence.length, 2)
    await ask('确认能继续')
    assert.equal(session.snapshotEvents().at(-1).data.reason.kind, 'completed')
    console.log('two results net meter gain', gain)
    await start('recovery')
    await ask('第一轮')
    await ask('第二轮')
    adapter.overflow = 2
    const n = adapter.requests.length
    await ask('只重试一次', /fixture overflow/)
    assert.equal(adapter.requests.length, n + 2)
    assert.equal(session.snapshotEvents().filter((e) => e.type === 'compaction/end').length, 1)
    await start('drift')
    await ask('新的任务')
    await ask('原先的要求')
    const interrupted = fake(async (s) => {
      const confirmed = await ctx.sessions.flush(s)
      agent.followup(
        createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '停止' }] }),
      )
      return confirmed
    })
    await assert.rejects(
      agent.runMaintenance(() => interrupted.replace(agent, { available: 10000 })),
      /CHANGED/,
    )
    await agent.whenIdle()
    assert.equal(session.snapshotEvents().filter((e) => e.type === 'compaction/start').length, 0)
    assert.equal(session.deriveMessages().filter((m) => m.content[0]?.text === '停止').length, 1)
    await start('uncertain')
    await ask('测试未确认提交')
    await ask('热尾')
    let flushes = 0
    const uncertain = fake(async (s) => (++flushes === 2 ? false : ctx.sessions.flush(s)))
    await assert.rejects(uncertain.replace(agent, { available: 10000 }), /COMMIT_UNKNOWN/)
    assert.throws(() => uncertain.check(agent), /COMMIT_UNKNOWN/)
    assert.equal(flushes, 2)
    await start('aux')
    let auxiliary = false
    const off = ctx.on('agent/request', async ({ agent: a }, next) => {
      if (a === agent) {
        for await (const part of ctx.llm.stream({
          sessionId: a.session.id,
          provider: 'mock',
          model: '100',
          messages: [],
        })) {
          if (part.type === 'finish') auxiliary = part.reason.kind === 'stop'
        }
      }
      return next()
    })
    await ask('同会话辅助请求')
    off()
    assert.equal(auxiliary, true)
    console.log('Two manual checkpoints, overflow, policy drift and write guard passed')
  } else {
    adapter.action = {
      type: 'tool-call',
      id: 'c2',
      name: 'work_evidence',
      arguments: JSON.stringify({ query: '唯一值' }),
    }
    await ask('核对历史证据')
    assert.equal(adapter.requests.length, 2)
    const result = adapter.requests.at(-1).messages.findLast((m) => m.role === 'tool')
    const { matches } = JSON.parse(result.content[0].text)
    assert.equal(matches.length, 1)
    const tool = ctx.tools.get('work_evidence', agent)
    let offset = 0,
      body = ''
    do {
      const data = JSON.parse(
        await tool.execute(
          { id: matches[0].ref.id, offset },
          { agent, signal: new AbortController().signal },
        ),
      )
      offset = data.next
      body += data.text
    } while (offset !== null)
    assert.equal(body, original)
    console.log('replayed evidence bytes', Buffer.byteLength(body))
    assert(await ctx.sessions.flush(session))
    const [file] = globSync('**/w/session.v4.jsonl.zstd', { cwd: root })
    assert(file)
    const history = openNativeHistory(join(root, file), {
      subjectId: subject, sessionId: 'w', allowed: name => name === 'read',
    })
    try {
      const result = history.lookup({ kind: 'result', query: '唯一值' })
      assert.equal(result.matches.length, 1)
      let nativeText = '', offset = 0
      do {
        const p = history.lookup({ id: result.matches[0].ref.id, offset })
        nativeText += p.text
        offset = p.next
      } while (offset !== null)
      assert.equal(nativeText, original)
      console.log('native indexed replay bytes', Buffer.byteLength(nativeText))
    } finally { history.close() }
  }
} finally {
  await ctx.fiber.dispose()
}

if (!process.argv[2])
  execFileSync(process.execPath, [...process.execArgv, process.argv[1], '--reopen'], { stdio: 'inherit' })
