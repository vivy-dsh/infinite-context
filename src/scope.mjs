const SUBJECT = /^subject_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const isSubjectId = value => typeof value === 'string' && SUBJECT.test(value)
export function subjectFromEnv() {
  const id = process.env.DSH_SUBJECT_ID
  return isSubjectId(id) ? id : undefined
}

// An IM dispatch session and its descendants can relay results to another person.
// Use the host's ownership lookup even for IDs without the standard IM prefix.
export function restrictedMemoryAgent(agent, excludeSubagents = true) {
  const session = agent?.session
  const header = session?.header ?? {}
  const id = session?.id ?? agent?.id
  if ([id, agent?.id, header.parentSession].some(key => /^im-[0-9a-f]{32}$/i.test(key ?? ''))) return true
  if (header.agentPreset === 'dsh-daily-deputy' || String(id ?? '').startsWith('worker-daily-deputy') ||
      String(agent?.id ?? '').startsWith('worker-daily-deputy')) return true
  if (excludeSubagents && (header.origin === 'subagent' || Number(header.delegationDepth ?? 0) > 0)) return true
  try {
    return Boolean(id && agent?.ctx?.get?.('im')?.sessions?.of?.(id))
  } catch { return true }
}

// Translate only completed, public text pairs. Never silently discard tool calls,
// hidden blocks, permissions or other fields from a richer transcript.
export function textPair(turn) {
  if (!turn || typeof turn !== 'object' || Array.isArray(turn) ||
      Object.keys(turn).length !== 2 ||
      !['user', 'assistant'].every(key => Object.hasOwn(turn, key) &&
        typeof turn[key] === 'string' && turn[key].isWellFormed())) {
    throw new TypeError('Expected { user: string, assistant: string } for each completed turn')
  }
  return { user: turn.user, assistant: turn.assistant }
}
