import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import fs from 'node:fs'
import { zstdCompressSync, constants } from 'node:zlib'
import { openNativeHistory } from 'dsh-work-context/native'

const scope = { subjectId: 'subject_11111111-1111-4111-8111-111111111111', sessionId: 's' }
const frame = rows => zstdCompressSync(rows.map(r => JSON.stringify(r)).join('\n')+'\n', {
  params: { [constants.ZSTD_c_checksumFlag]: 1 },
})
const header = frame([{ type:'session', id:'s', version:4, isSeeded:false, createdAt:42 }])
function sample(turn, text='机密内容', user='问题') {
  const seq = (turn-1)*4
  return [
    { seq, type:'turn/start', data:{turn} },
    { seq:seq+1, type:'user/message', surfaceOp:'append', data:{
      id:'u'+turn, role:'user', source:{kind:'user'}, content:[{type:'text',text:user}],
    } },
    { seq:seq+2, type:'assistant/message', surfaceOp:'append', data:{turn,message:{
      id:'a'+turn, role:'assistant', source:{kind:'model'},
      content:[{type:'reasoning',text:'internal-only'}, {type:'text',text}],
    }} },
    { seq:seq+3, type:'turn/end', data:{turn} },
  ]
}
function fixture(path, events=sample(1)) {
  const file=join(path,'session.v4.jsonl.zstd')
  fs.writeFileSync(file,Buffer.concat([header,frame(events)]))
  return file
}

test('resume only complete frames, seal only closed turns, recover missing or corrupt sidecars',()=>{
  using dir=fs.mkdtempDisposableSync(join(tmpdir(),'native-'))
  const file=fixture(dir.path)
  const original=fs.readFileSync(file)
  const a=openNativeHistory(file,scope)
  assert.equal(a.stats().indexed,1)
  const id=a.lookup({kind:'reply'}).matches[0].ref.id
  const b=sample(2,'x'.repeat(4095)+'🚀')
  fs.appendFileSync(file,frame(b.slice(0,3)))
  const tail=frame(b.slice(3))
  fs.appendFileSync(file,tail.subarray(0,-1))
  assert.equal(a.checkpoint({limit:1000}).reason,'pending-history')
  assert.equal(a.refresh().openTurn,2)
  assert.equal(a.checkpoint({limit:1000}).reason,'pending-history')
  assert.equal(a.lookup({turn:2}).matches.length,0)
  assert.equal(a.stats().trailingBytes,tail.length-1)
  fs.appendFileSync(file,tail.subarray(-1))
  assert.equal(a.refresh().turns,2)
  assert(a.checkpoint({limit:1000}).ok)
  assert.equal(a.stats().indexed,3)
  const hit=a.lookup({kind:'reply',turn:2}).matches[0]
  const p=a.lookup({id:hit.ref.id})
  assert.equal(p.next,4095)
  assert.equal(a.lookup({id:hit.ref.id,offset:p.next}).text,'🚀')
  assert.throws(()=>a.lookup({id:hit.ref.id,offset:4096}))
  assert.equal(a.lookup({query:'internal-only'}).matches.length,0)
  a.close()
  assert(!fs.readFileSync(a.indexFile).includes('机密内容'))
  fs.appendFileSync(file,frame(sample(3)))
  const c=openNativeHistory(file,scope)
  assert.equal(c.stats().indexed,1)
  assert.equal(c.stats().reused,3)
  assert.equal(c.stats().decoded,0)
  assert.equal(c.lookup({id}).text,'机密内容')
  c.close()
  fs.renameSync(c.indexFile,c.indexFile+'.backup')
  const d=openNativeHistory(file,scope)
  assert.equal(d.stats().indexed,4)
  assert.equal(d.lookup({id}).text,'机密内容')
  d.close()
  fs.appendFileSync(d.indexFile,'!')
  const e=openNativeHistory(file,scope)
  assert.equal(e.stats().indexed,4)
  e.close()
  assert.deepEqual(fs.readFileSync(file).subarray(0,original.length),original)
})

test('reject wrong session, cross-subject ref, stale file, broken checksum and seq gap',()=>{
  using dir=fs.mkdtempDisposableSync(join(tmpdir(),'native-'))
  const file=fixture(dir.path)
  assert.throws(()=>openNativeHistory(file,{...scope,sessionId:'other'}))
  const h=openNativeHistory(file,scope)
  const id=h.lookup({kind:'reply'}).matches[0].ref.id
  const other=openNativeHistory(file,{...scope,subjectId:scope.subjectId.replace('1111','2222')})
  assert.throws(()=>other.lookup({id}),/unavailable/)
  other.close()
  fs.renameSync(file,file+'.old')
  fixture(dir.path,sample(1,'modified'))
  assert.throws(()=>h.lookup({id}),/changed/)
  assert.throws(()=>h.close(),/changed/)
  const bad=frame(sample(2))
  bad[bad.length-1]^=1
  fs.appendFileSync(file,bad)
  assert.throws(()=>openNativeHistory(file,scope))
  const wrong=join(dir.path,'gap.zstd')
  fs.writeFileSync(wrong,Buffer.concat([header,frame(sample(2))]))
  assert.throws(()=>openNativeHistory(wrong,scope))
})

test('recheck tool permission, hide replacement, private result and derivative reply',()=>{
  using dir=fs.mkdtempDisposableSync(join(tmpdir(),'native-'))
  const [start,user,answer,end]=sample(1)
  const result=(name,seq)=>[
    {type:'tool/call',seq,data:{name,callId:name,turn:1}},
    {type:'tool/result',seq:seq+1,surfaceOp:'append',data:{turn:1,message:{
      source:{kind:'tool',callId:name},role:'tool',toolCallId:name,content:[{type:'text',text:name}],
    }}},
  ]
  const file=fixture(dir.path,[start,user,...result('read',2),...result('wiki_read',4),
    {...answer,seq:6},{...user,seq:7,surfaceOp:{op:'replace'}},{...end,seq:8}])
  let ok=true
  const h=openNativeHistory(file,{...scope,allowed:name=>ok&&name==='read'})
  const [r]=h.lookup({kind:'result'}).matches
  assert.equal(h.lookup({id:r.ref.id}).text,'read')
  ok=false
  assert.throws(()=>h.lookup({id:r.ref.id}),/unavailable/)
  assert.equal(h.lookup({}).matches.length,1)
  h.close()
})

test('native checkpoint keeps personal speech amid status noise, without storing a transcript', () => {
  using dir = fs.mkdtempDisposableSync(join(tmpdir(), 'native-speech-'))
  const answer = '我曾把蓝图画反，已经重新描过。'
  const events = Array.from({ length: 90 }, (_, i) =>
    sample(i + 1, i === 45 ? answer : '已校对', i === 45 ? '蓝图进度' : '继续')).flat()
  const file = fixture(dir.path, events)
  for (const pass of [0, 1]) {
    const h = openNativeHistory(file, scope)
    if (pass) assert.equal(h.stats().indexed, 0)
    const { text } = h.checkpoint({ limit: 8192 })
    assert(JSON.parse(text).assistant.some(([turn,, line]) => turn === 46 && line === answer))
    assert.deepEqual(h.lookup({ kind: 'conversation', query: '蓝图' }).matches.map(m => m.role), ['user', 'assistant'])
    h.close()
    assert(!fs.readFileSync(h.indexFile).includes(answer))
  }
})
