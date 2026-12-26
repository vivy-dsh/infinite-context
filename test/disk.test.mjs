import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openHistory } from 'dsh-work-context/disk'
import { compactTurns } from 'dsh-work-context'

const scope = { subjectId:'subject_11111111-1111-4111-8111-111111111111', sessionId:'test' }
const pair = (user, assistant = 'Answer') => ({user,assistant})
const archiveInstruction = text => text.startsWith('Closed ')
const turns = Array.from({length:100}, (_,i) => pair('Closed '+i))
turns[17] = pair('撤回授权，停止执行。')

test('older instructions require explicit classification and remain individually addressable', () => {
  const settings = {...scope,maxBytes:1000}
  assert.equal(compactTurns(turns,settings).reason,'protected-overflow')
  const r = compactTurns(turns,{...settings,archiveInstruction})
  assert(r.ok && r.changed)
  assert.deepEqual(r.context.checkpoint.user.map(v=>v[2]),[turns[0].user,turns[17].user,turns[98].user])
  assert.equal(r.context.checkpoint.archivedUsers,96)
  const [item]=r.lookup({kind:'user',query:'Closed 91'}).matches
  const id=item.ref.id
  item.ref.seq=0
  assert.equal(r.lookup({kind:'user',id}).text,'Closed 91')
  assert.equal(r.lookup({query:'Closed 91'}).matches.length,0)
  assert.equal(compactTurns(turns,{...settings,archiveInstruction:async()=>true}).ok,false)
})

test('incremental file survives reopening, isolates scopes and rolls back partial writes', () => {
  using dir=mkdtempDisposableSync(join(tmpdir(),'history-'))
  const file=join(dir.path,'history.db')
  let db=openHistory(file,scope)
  const text='x'.repeat(4095)+'🐈猫\0end'
  assert.equal(db.append([pair('first',text)],{label:()=> 'a'}),1)
  const [{ref}]=db.lookup({label:'a'}).matches
  assert.throws(()=>db.append([pair('junk'),{extra:1}]))
  assert.equal(db.append(turns,{archiveInstruction}),101)
  db.close()
  assert.throws(()=>openHistory(file,{...scope,sessionId:'other'}),/scope/)
  assert.throws(()=>openHistory(file,{...scope,subjectId:scope.subjectId.replace('1111','aaaa')}),/scope/)
  db=openHistory(file,scope)
  try {
    const ck=db.checkpoint({limit:600})
    assert(ck.ok)
    const v=JSON.parse(ck.text)
    assert.equal(v.turns,101)
    assert.equal(v.archivedUsers,91)
    assert(v.user.some(([,s])=>s===turns[17].user))
    assert.equal(db.checkpoint({limit:10}).reason,'protected-overflow')
    assert.equal(db.lookup({kind:'user',query:'junk'}).matches.length,0)
    assert.equal(db.lookup({query:'猫\0end'}).matches[0].ref.id,ref.id)
    assert.equal(db.lookup({query:'Answer'}).next,8)
    const id=ref.id
    const p=db.lookup({id})
    assert.equal(p.next,4095)
    assert.equal(p.text+db.lookup({id,offset:p.next}).text,text)
    assert.throws(()=>db.lookup({id,offset:4096}))
    assert.throws(()=>db.lookup({id,kind:'user'}))
    assert.throws(()=>db.lookup({id:'unavailable'}))
    const hit=db.lookup({kind:'user',query:'Closed 69'}).matches[0]
    assert.equal(db.lookup({id:hit.ref.id}).text,'Closed 69')
  } finally { db.close() }
})

test('default disk retention refuses excess instead of silently archiving',()=>{
  const db=openHistory(':memory:',scope)
  try {
    db.append(turns)
    assert.equal(db.checkpoint({limit:600}).reason,'protected-overflow')
    assert.equal(db.lookup({kind:'user'}).next,8)
  } finally { db.close() }
})

test('reopening an initialized archive needs no write lock while another reader is active', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  using dir = mkdtempDisposableSync(join(tmpdir(), 'reader-'))
  const file = join(dir.path, 'history.db')
  const setup = openHistory(file, scope)
  setup.append([pair('first')])
  setup.close()
  const reader = new DatabaseSync(file, { readOnly: true })
  try {
    reader.exec('BEGIN; SELECT seq FROM docs')
    const second = openHistory(file, scope)
    try {
      assert.equal(second.lookup({}).matches.length, 1)
    } finally { second.close() }
  } finally { reader.close() }
})
