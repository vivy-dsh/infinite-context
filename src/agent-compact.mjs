import { controller, focus } from './autonomous.mjs'
import { restrictedMemoryAgent } from './scope.mjs'

export const name = 'agent-compact'
export const inject = ['compaction', 'systemPrompt', 'tools', 'llm', 'tokenMeter']

// Keep the latest real user message and every later tool exchange together.
function closedPrefix(session) {
  const nodes = session.surface.nodes
  const first = session.eventAt(nodes[0])?.type === 'system/message' ? 1 : 0
  const boundary = nodes.findLastIndex((seq) => {
    const event = session.eventAt(seq)
    return event.type === 'user/message' && event.data.source?.kind === 'user'
  })
  if (boundary <= first) return null
  return [nodes[first], nodes[boundary - 1]]
}

export function apply(ctx, { mode = 'neutral', thresholdRatio = 0.8, headroomTokens = 65536 } = {}) {
  if (!['neutral', 'guided'].includes(mode)) throw Error('unsupported mode')
  const queue = controller()
  const pendingFocus = new Map()

  const pressure = new WeakSet()
  ctx.systemPrompt.context({
    name: 'compact-pressure',
    order: 590,
    interpolate: false,
    text({ agent }) {
      if (!agent || !pressure.has(agent.session)) return ''
      return (
        '上下文接近自动压缩阈值。可以先保存需要的记忆或工作文件，确认写入结果后调用 compact 指定摘要重点，也可以继续。' +
        (mode === 'guided' ? '请考虑身份、关系、共同经历、承诺和工作进度。' : '')
      )
    },
  })
  ctx.tools.register({
    name: 'compact',
    description:
      'Request one summary of earlier history at the next safe step. Save important material first. Focus is optional.',
    parameters: {
      type: 'object',
      properties: { instructions: { type: 'string', maxLength: 600 } },
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    async execute(args, { agent }) {
      if (restrictedMemoryAgent(agent)) throw Error('unavailable in this scope')
      if (!closedPrefix(agent.session)) return 'No closed prefix available.'
      queue.request(agent.session, args)
      return 'Queued for the next safe step. This is not a storage receipt.'
    },
  })
  ctx.on(
    'llm/stream',
    async function* (request, next) {
      const entry = pendingFocus.get(request.sessionId)
      if (entry && request.purpose === 'compaction' && !entry.used) {
        entry.used = true
        request.messages = focus(request, entry.instructions).messages
      }
      yield* next()
    },
    { global: true },
  )
  ctx.on('agent/pre-step', async ({ agent, signal, modelSelection }, next) => {
    const s = agent.session
    pressure.delete(s)
    try {
      await queue.drain(s, async (instructions) => {
        const range = closedPrefix(s)
        if (!range || restrictedMemoryAgent(agent) || signal.aborted) return
        pendingFocus.set(s.id, { instructions })
        try {
          await ctx.compaction.compactRegion(...range, agent, signal)
        } finally {
          pendingFocus.delete(s.id)
        }
      })
      if (!restrictedMemoryAgent(agent)) {
        const config = { ...s.requestHeader()?.config, ...modelSelection }
        const info = await ctx.llm.resolveModelInfo(config.provider, config.model, signal)
        const size = info.context?.contextWindow
        const limit = Math.min(
          size * thresholdRatio,
          size - headroomTokens - (config.maxTokens ?? info.defaultMaxTokens ?? 0),
        )
        if (limit > 0 && ctx.tokenMeter.measure(s).totalTokens >= 0.85 * limit) pressure.add(s)
      }
    } catch (e) {
      if (signal.aborted) throw e
      ctx.logger.warn('Autonomous compaction failed; native pressure fallback remains enabled.')
    }
    return next()
  })
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle' || status === 'disposed') queue.cancel(agent.session)
  })
}
export default { name, inject, apply }
