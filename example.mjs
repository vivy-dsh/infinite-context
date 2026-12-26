import assert from 'node:assert/strict'
import { compactTurns } from 'dsh-work-context'

const archive = '旧的测量记录。'.repeat(1000) + '批次 KT-31 的读数为 17。'
const turns = [
  { user: '核对本批数据，可以提交。', assistant: archive },
  { user: '撤回提交许可，只核对。', assistant: '好，先核对。' },
  { user: '沿用只读模式。', assistant: '下一步核对批次号。' },
]
const result = compactTurns(turns, {
  subjectId: 'subject_11111111-1111-4111-8111-111111111111',
  sessionId: 'demo',
  maxBytes: 1200,
})
assert.ok(result.ok && result.changed && result.bytes <= 1200)
assert.deepEqual(result.context.checkpoint.user.map(row => row[2]), turns.slice(0, 2).map(t => t.user))
assert.deepEqual(result.context.recent, turns.slice(-1))

const [hit] = result.lookup({ query: 'KT-31' }).matches
let offset = 0, restored = ''
do {
  const page = result.lookup({ id: hit.ref.id, offset })
  restored += page.text
  offset = page.next
} while (offset !== null)
assert.equal(restored, archive)
console.log('UTF-8 bytes:', result.originalBytes, '->', result.bytes)
console.log('Retained:', result.context.checkpoint.user.at(-1)[2])
console.log('Restored:', Buffer.byteLength(restored), 'bytes, exact match')
