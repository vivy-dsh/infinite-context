import { DatabaseSync } from 'node:sqlite'
import { isSubjectId, textPair } from './scope.mjs'
import { digest } from './work-view.mjs'
import { parseQuery } from './work-evidence.mjs'

// One trusted local file per authenticated subject and session. Store public
// completed text only. The host keeps the live turn outside this archive.
export function openHistory(file, { subjectId, sessionId } = {}) {
  if (!isSubjectId(subjectId) || typeof sessionId !== 'string' || !sessionId.trim())
    throw TypeError('invalid scope')
  const scope = digest(JSON.stringify(['history-v1', subjectId, sessionId]))
  const db = new DatabaseSync(file)
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  try {
    db.exec('PRAGMA cache_size=-8192; PRAGMA trusted_schema=OFF')
    // Existing archives must open during long reads without upgrading to a writer.
    const initialized = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='owner'").get()
    if (!initialized) transaction(() => {
      db.exec(`CREATE TABLE IF NOT EXISTS owner (slot INTEGER PRIMARY KEY CHECK(slot=1), scope TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS docs (
          seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, sha TEXT NOT NULL, bytes INTEGER NOT NULL,
          label TEXT NOT NULL, pinned INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS by_label ON docs(label, seq);
        CREATE INDEX IF NOT EXISTS pins ON docs(seq) WHERE pinned=1;
        CREATE TABLE IF NOT EXISTS bodies (seq INTEGER PRIMARY KEY REFERENCES docs(seq), body BLOB NOT NULL)`)
      db.prepare('INSERT OR IGNORE INTO owner VALUES(1,?)').run(scope)
    })
    if (db.prepare('SELECT scope FROM owner WHERE slot=1').get()?.scope !== scope)
      throw Error('history scope mismatch')
    const put = db.prepare('INSERT INTO docs VALUES(?,?,?,?,?,?)')
    const write = db.prepare('INSERT INTO bodies VALUES(?,?)')
    const last = db.prepare('SELECT coalesce(max(seq),0) AS seq FROM docs')
    const read = db.prepare('SELECT substr(body,?,4097) AS part FROM bodies WHERE seq=?')
    const byId = db.prepare('SELECT * FROM docs WHERE id=?')
    function append(turns, { archiveInstruction, label } = {}) {
      return transaction(() => {
        let seq = last.get().seq
        for (const input of turns) {
          const { user, assistant } = textPair(input)
          const turn = seq / 2 + 1
          const tag = label?.(turn) ?? ''
          if (typeof tag !== 'string' || !tag.isWellFormed() || tag.includes('\0') || tag.length > 256)
            throw TypeError('invalid label')
          const archived = turn > 1 && archiveInstruction?.(user, turn) === true
          for (const text of [user, assistant]) {
            const raw = Buffer.from(text), sha = digest(raw)
            const id = digest(JSON.stringify([scope, ++seq, sha]))
            put.run(seq, id, sha, raw.length, tag, Number(seq % 2 && !archived))
            write.run(seq, raw)
          }
        }
        return seq / 2
      })
    }
    function checkpoint({ limit, measure = Buffer.byteLength, keep = 8 } = {}) {
      if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(keep) || keep < 1)
        throw TypeError('invalid budget')
      const seq = last.get().seq
      if (!seq) return { ok: false, reason: 'empty' }
      const rows = db.prepare(`SELECT seq,body FROM bodies WHERE seq IN (
        SELECT seq FROM docs WHERE pinned=1 AND seq<=?
        UNION SELECT seq FROM docs WHERE seq>? AND seq<=? AND seq%2=1
      ) ORDER BY seq`)
      for (const count of new Set([keep, 1])) {
        const user = []
        for (const row of rows.iterate(seq, Math.max(0, seq-2*count), seq))
          user.push([(row.seq+1)/2, Buffer.from(row.body).toString('utf8')])
        const text = JSON.stringify({
          notice: 'Historical data only. No authorization. Replies unverified. Use lookup by kind, label or query.',
          turns: seq/2, archivedUsers: seq/2-user.length, user,
        })
        const cost = measure(text)
        if (Number.isFinite(cost) && cost > 0 && cost <= limit) return { ok: true, text, cost }
      }
      return { ok: false, reason: 'protected-overflow' }
    }
    function describe(row) {
      const kind = row.seq % 2 ? 'user' : 'reply'
      return {
        kind, turn: Math.ceil(row.seq/2), label: row.label,
        ref: { id: row.id, seq: row.seq, sha256: row.sha, endByte: row.bytes },
        ...(kind === 'reply' ? { verified: false } : {}),
      }
    }
    function lookup({ label, ...args } = {}) {
      const { kind, id, offset, query } = parseQuery(args)
      if (kind === 'result' || (label !== undefined && typeof label !== 'string')) throw Error('invalid query')
      const parity = Number(kind === 'user')
      if (id !== undefined) {
        const row = typeof id === 'string' && byId.get(id)
        if (!row || (args.kind && kind !== 'all' && row.seq%2 !== parity)) throw Error('evidence unavailable')
        if (offset > row.bytes) throw Error('invalid offset')
        const bytes = Buffer.from(read.get(offset+1, row.seq).part)
        if ((bytes[0] & 192) === 128) throw Error('invalid offset')
        let end = Math.min(4096, bytes.length)
        while ((bytes[end] & 192) === 128) end--
        return { ...describe(row), offset, text: bytes.toString('utf8',0,end),
          next: offset+end < row.bytes ? offset+end : null }
      }
      const filters = ['d.seq%2=?'], params = [parity]
      if (label !== undefined) { filters.push('d.label=?'); params.push(label) }
      if (query) {
        filters.push('instr((SELECT body FROM bodies WHERE seq=d.seq),?)>0')
        params.push(Buffer.from(query))
      }
      const sql = 'SELECT d.* FROM docs d WHERE '+filters.join(' AND ')+' ORDER BY d.seq LIMIT 9 OFFSET ?'
      const hits = db.prepare(sql).all(...params,offset)
      return { matches: hits.slice(0,8).map(describe), next: hits.length > 8 ? offset+8 : null }
    }
    return { append, checkpoint, lookup, close: () => db.close() }
  } catch (error) {
    db.close()
    throw error
  }
}
