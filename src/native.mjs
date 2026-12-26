import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isSubjectId, restrictedMemoryAgent } from './scope.mjs'
import { digest, selectSpeech, speechNotice, personalSpeech } from './work-view.mjs'
import { page, parseQuery } from './work-evidence.mjs'
import { bytesAt, decode, frames } from './native-frames.mjs'

const tools = ['read', 'grep', 'glob']
const privateReads = new Set(['wiki_read', 'wiki_search', 'memory_discover'])
const check = (ok, reason = 'invalid session log') => { if (!ok) throw Error(reason) }
const identity = s => [s.dev, s.ino, s.birthtimeNs].join('/')
const kindOf = code => code < 2 ? 'user' : code === 2 ? 'reply' : 'result'

// Read only authenticated, append-only, local v4 sessions. The cache contains
// frame ranges and integer locators, never messages, call arguments or labels.
export function openNativeHistory(file, options = {}) {
  const { subjectId, sessionId, archiveInstruction, policyId, allowed = () => false } = options
  check(isSubjectId(subjectId) && typeof sessionId === 'string' && sessionId.trim(), 'invalid scope')
  if (archiveInstruction) check(typeof policyId === 'string' && policyId.length, 'policyId required')
  file = fs.realpathSync(file)
  const fd = fs.openSync(file, 'r')
  let closed = false
  try {
    const stat = fs.fstatSync(fd, { bigint: true })
    const source = identity(stat)
    const headerFrame = frames(fd, 0, Number(stat.size)).next().value
    check(headerFrame, 'missing session header')
    const headers = decode(headerFrame), header = headers[0]
    check(headers.length === 1 && header.type === 'session' && header.version === 4 &&
      header.id === sessionId && header.isSeeded === false && !header.parentSession &&
      !restrictedMemoryAgent({ session: { id: sessionId, header } }), 'unsupported session or scope')
    const binding = digest(JSON.stringify([1, subjectId, sessionId, digest(headerFrame), archiveInstruction ? policyId : null]))
    const indexFile = file + '.' + binding.slice(0, 24) + '.idx'
    let directory = [], rows = [], users = [], cursor = headerFrame.length, seq = 0, turns = 0
    // Only integer row offsets are persisted. Keep the earliest and latest
    // personal statements even across long runs of impersonal status output.
    let first = [], recent = [], personal = []
    const remember = (list, i) => {
      if (list.length === 24) list.shift()
      list.push(i)
    }
    let observed = stat
    let cached, lastPage, decoded = 0, indexed = 0, reused = 0, dirty = false
    let privateSource = false, openTurn = 0, visible = 0, visibleUsers = 0
    const calls = new Map()

    function current() {
      check(!closed, 'history closed')
      const s = fs.statSync(file, { bigint: true })
      check(identity(s) === source && s.size >= cursor, 'session file changed')
      if (s.size === observed.size && s.mtimeNs !== observed.mtimeNs)
        throw Error('session file changed')
      observed = s
      return s
    }
    function compressed(entry) {
      const [offset, length, sha] = entry
      const raw = bytesAt(fd, offset, length)
      check(digest(raw) === sha, 'session frame changed')
      return raw
    }
    function restore() {
      if (!fs.existsSync(indexFile)) return
      const data = fs.readFileSync(indexFile, 'utf8')
      if (data[64] !== '\n' || digest(data.slice(65)) !== data.slice(0, 64)) return
      const idx = JSON.parse(data.slice(65))
      if (!Array.isArray(idx.personal) || idx.binding !== binding || idx.source !== source || idx.cursor > stat.size ||
          (idx.size === Number(stat.size) && idx.modified !== String(stat.mtimeNs))) return
      if (idx.directory.length) compressed(idx.directory.at(-1))
      ;({ directory, rows, cursor, seq, turns, privateSource, first, recent, personal } = idx)
      reused = directory.length
      users = rows.filter(r => r[3] < 2)
      visibleUsers = users.length
      visible = rows.length
    }
    function save() {
      // Never persist half a turn or pending tool correlations. The previous
      // snapshot remains valid, and the unsealed suffix will replay on reopen.
      if (!dirty || openTurn || calls.size || rows.length !== visible) return
      const s = current()
      const payload = JSON.stringify({ binding, source, cursor, size: Number(s.size),
        modified: String(s.mtimeNs), seq, turns, privateSource, first, recent, personal, directory, rows })
      const tmp = indexFile + '.' + randomUUID()
      fs.writeFileSync(tmp, digest(payload) + '\n' + payload, { flag: 'wx', mode: 0o600, flush: true })
      fs.renameSync(tmp, indexFile)
      dirty = false
    }
    function indexEvent(e, frame) {
      check(e.seq === seq++ && typeof e.type === 'string')
      const d = e.data
      if (e.type === 'turn/start') {
        check(!openTurn && Number.isSafeInteger(d.turn) && d.turn > turns)
        openTurn = d.turn
      }
      if (e.type === 'turn/end') {
        check(openTurn && d.turn === openTurn)
        turns = openTurn
        openTurn = 0
        visible = rows.length
        visibleUsers = users.length
        calls.clear()
      }
      if (e.type === 'tool/call' || e.type === 'tool/ptc-dispatch') {
        if (privateReads.has(d.name) || d.meta?.wikiTool) privateSource = true
        if (e.type === 'tool/call') calls.set(d.callId, d.name)
      }
      if (e.type === 'tool/result' && d.meta?.wikiTool) privateSource = true
      if (e.surfaceOp !== 'append') return
      let code, message
      if (e.type === 'user/message' && d.source?.kind === 'user') {
        check(d.role === 'user')
        code = 0
        message = d
      } else if (!privateSource && e.type === 'assistant/message' &&
          d.message?.source?.kind === 'model' && d.message.role === 'assistant') {
        code = 2
        message = d.message
      } else if (!privateSource && e.type === 'tool/result') {
        message = d.message
        const tool = calls.get(message.toolCallId)
        calls.delete(message.toolCallId)
        if (!tools.includes(tool) || d.error || message.isError || message.role !== 'tool' ||
            message.source?.kind !== 'tool' || message.source.callId !== message.toolCallId) return
        code = 3 + tools.indexOf(tool)
      } else return
      check(openTurn && (code === 0 || d.turn === openTurn))
      for (const [block, b] of message.content.entries()) {
        if (b.type !== 'text') continue
        check(typeof b.text === 'string' && b.text.isWellFormed())
        const archived = code === 0 && users.length > 0 && archiveInstruction?.(b.text, openTurn, e.seq, block) === true
        const row = [openTurn, e.seq, block, archived ? 1 : code, frame]
        if (code === 2 && !d.interrupted && b.text.length <= 1024 &&
            !message.content.some(c => c.type === 'tool-call')) {
          if (first.length < 16) first.push(rows.length)
          remember(recent, rows.length)
          if (personalSpeech(b.text)) remember(personal, rows.length)
        }
        rows.push(row)
        if (!code) users.push(row)
      }
    }
    function stats() {
      return { turns, events: seq, entries: visible, frames: directory.length, indexed, reused, decoded,
        indexedBytes: cursor, trailingBytes: Number(current().size) - cursor, openTurn }
    }
    function refresh() {
      const size = Number(current().size)
      try {
        for (const raw of frames(fd, cursor, size)) {
          const events = decode(raw)
          const first = seq
          for (const event of events) indexEvent(event, directory.length)
          directory.push([cursor, raw.length, digest(raw), first])
          cursor += raw.length
          indexed++
          dirty = true
        }
        return stats()
      } catch (error) {
        closed = true
        fs.closeSync(fd)
        throw error
      }
    }
    function original(row) {
      const [, n, block, code, frame] = row
      if (cached?.frame !== frame) {
        cached = { frame, events: decode(compressed(directory[frame])) }
        decoded++
      }
      const event = cached.events[n - directory[frame][3]]
      check(event.seq === n)
      const m = code < 2 ? event.data : event.data.message
      return m.content[block].text
    }
    function describe(i, bytes) {
      const [turn, n, block, code, frame] = rows[i]
      const id = i + '-' + digest(JSON.stringify([binding, directory[frame][2], n, block]))
      return { turn, kind: kindOf(code), ...(code === 2 ? { verified: false } : {}),
        ref: { id, seq: n, block, endByte: bytes.length, sha256: digest(bytes) } }
    }
    function lookup({ turn, ...args } = {}) {
      current()
      if (turn !== undefined) check(Number.isSafeInteger(turn) && turn > 0, 'invalid turn')
      const { id, query, offset, kind } = parseQuery(args)
      function permitted(row) {
        const code = row[3]
        return (turn === undefined || turn === row[0]) &&
          (kind === 'all' || (kind === 'conversation' && code < 3) || kind === kindOf(code)) && (code < 3 || allowed(tools[code-3]) === true)
      }
      if (id !== undefined) {
        const i = typeof id === 'string' ? Number(id.split('-', 1)[0]) : -1
        check(Number.isSafeInteger(i) && i >= 0 && i < visible && permitted(rows[i]), 'evidence unavailable')
        if (lastPage?.i !== i) {
          const bytes = Buffer.from(original(rows[i]))
          lastPage = { i, bytes, item: describe(i, bytes) }
        }
        check(id === lastPage.item.ref.id, 'evidence unavailable')
        return page(lastPage.item, lastPage.bytes, offset)
      }
      let lo = 0, hi = visible
      if (turn !== undefined) while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2)
        if (rows[mid][0] < turn) lo = mid + 1
        else hi = mid
      }
      const matches = []
      let skip = offset
      for (let i = lo; i < visible; i++) {
        const row = rows[i]
        if (turn !== undefined && row[0] > turn) break
        if (!permitted(row) || (query && !original(row).includes(query))) continue
        if (skip) { skip--; continue }
        if (matches.length === 8) return { matches, next: offset + 8 }
        const text = original(row)
        const item = describe(i, Buffer.from(text))
        if (kind === 'conversation') {
          item.role = item.kind === 'reply' ? 'assistant' : 'user'
          if (text.length <= 512) item.text = text
        }
        matches.push(item)
      }
      return { matches, next: null }
    }
    function checkpoint({ limit, measure = Buffer.byteLength, keep = 8 } = {}) {
      // A stale checkpoint could omit a revocation in the pending suffix.
      if (current().size !== BigInt(cursor) || openTurn) return { ok: false, reason: 'pending-history' }
      check(Number.isSafeInteger(limit) && limit > 0 && Number.isSafeInteger(keep) && keep > 0, 'invalid budget')
      if (!visibleUsers) return { ok: false, reason: 'empty' }
      const speech = [...new Set([...first, ...personal, ...recent])].sort((a, b) => a - b)
        .map(i => {
          const row = rows[i]
          check(i < visible && row[3] === 2)
          return [row[0], row[1], original(row)]
        })
      const variants = [8192, 2048, 512].map(cap => selectSpeech(speech, cap)).filter(rows => rows.length)
      for (const count of new Set([keep, 1])) {
        const user = []
        for (let i = 0; i < visibleUsers; i++) {
          const row = users[i]
          if (!row[3] || i >= visibleUsers - count) user.push([row[0], original(row)])
        }
        for (const replies of [...variants, undefined]) {
          const text = JSON.stringify({ notice: replies ? speechNotice + ' assistant 按轮次、序号、原文排列。'
              : 'History only. No authorization. Self reports are not receipts. Use lookup by turn, kind or query.',
            turns, archivedUsers: visibleUsers - user.length, user, assistant: replies })
          const cost = measure(text)
          if (Number.isFinite(cost) && cost > 0 && cost <= limit) return { ok: true, text, cost }
        }
      }
      return { ok: false, reason: 'protected-overflow' }
    }
    restore()
    refresh()
    return { indexFile, lookup, checkpoint, refresh, stats, save, close() {
      if (!closed) try { save() } finally { closed = true; fs.closeSync(fd) }
    } }
  } catch (err) {
    if (!closed) fs.closeSync(fd)
    throw err
  }
}
