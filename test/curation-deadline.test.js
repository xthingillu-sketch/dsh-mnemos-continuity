import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

test('curation tool uses only an isolated model and records a validated proposal', async () => {
  const source = await readFile(new URL('../src/index.js', import.meta.url), 'utf8')
  const body = source.slice(source.indexOf('function makeCurateTool('), source.indexOf('function makeConstitutionTool('))
  const { generateCurationProposal, curationFailureCode } = await import('../src/curation-material.js')
  const make = Function('buildOutputSchema', 'curationResult', 'generateCurationProposal', 'curationFailureCode', body + '; return makeCurateTool')(
    () => ({}), x => x, generateCurationProposal, curationFailureCode)
  let modelCalls = 0, writes = 0, applies = 0
  let onSave
  let target = 'allowed'
  const llm = { async *stream(request) {
    modelCalls++
    assert.equal(request.tools, undefined)
    assert.equal(request.provider, 'mock')
    const [record] = JSON.parse(request.messages[0].content[0].text.split('\n').at(-1))
    yield { type: 'text-delta', text: JSON.stringify({ action: 'experience', keep: [target === 'allowed' ? record.id : target] }) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }
  const store = { ensureLoaded: async () => {}, refreshFromDisk: async () => {}, findOpenTaskBySession: () => null,
    memories: new Map([['allowed', { id: 'allowed', source: 'autobiography', category: 'experience', summary: 'sample' }]]),
    async remember(item) { writes++; assert.equal(item.source, 'internal'); onSave?.(); return { id: 'p' } },
    async applyCurationProposal(id, args) { applies++; assert.equal(id, 'p'); assert.equal(args.expectedAction, 'experience'); return { ok: true } },
  }
  const tool = make({ get(name) { assert.equal(name, 'llm'); return llm } }, store)
  const agent = { options: { provider: 'mock', model: 'test' } }
  assert.equal((await tool.execute({ action: 'experience' }, { agent })).applied, true)
  target = 'outside'
  const invalid = await tool.execute({ action: 'experience' }, { agent })
  assert.equal(invalid.ok, false); assert.match(invalid.code,/INVALID|PROPOSAL|REFERENCE/)
  const controller = new AbortController(); controller.abort()
  assert.equal((await tool.execute({ action: 'experience' }, { agent, signal: controller.signal })).code, 'CANCELLED')
  assert.deepEqual([modelCalls, writes, applies], [2, 1, 1])
  target = 'allowed'
  const duringSave = new AbortController()
  onSave = () => duringSave.abort()
  const saved = await tool.execute({ action: 'experience' }, { agent, signal: duringSave.signal })
  assert.equal(saved.proposalId, 'p')
  assert.equal(saved.applied, false)
  assert.match(saved.reason, /已取消/)
  assert.equal(saved.code, 'CANCELLED')
  store.memories.get('allowed').summary = 'x'.repeat(25000)
  const large = await tool.execute({action:'experience'}, { agent })
  assert.equal(large.code, 'CURATION_MATERIAL_TOO_LARGE')
  assert.doesNotMatch(large.reason, /xxx/)
  assert.deepEqual([modelCalls, writes, applies], [3, 2, 1])
  store.memories.get('allowed').summary = 'sample'
  onSave = () => { throw new Error('private message') }
  const uncertain = await tool.execute({action:'experience'}, {agent})
  assert.equal(uncertain.code,'SAVE_UNCONFIRMED')
  assert.doesNotMatch(uncertain.reason,/private message/)
  onSave = null
  store.applyCurationProposal = async () => { throw new Error('private message') }
  const failed = await tool.execute({action:'experience'}, {agent})
  assert.equal(failed.code,'APPLY_UNCONFIRMED'); assert.equal(failed.proposalId, 'p')
  assert.equal(failed.applied, undefined)
  assert.deepEqual([modelCalls, writes, applies], [5, 4, 1])
})

test('proposal lookup excludes inactive records and other sessions', async () => {
  const { MemoryStore } = await import('../src/store.js')
  const memory = (id, extra = {}) => ({ id, sessionId: 'child', source: 'internal',
    tags: ['curation-proposal', 'curation:identity'], createdAt: 1, ...extra })
  const records = [
    memory('current'),
    memory('unrelated', { sessionId: 'other', createdAt: 2 }),
    memory('deprecated', { source: 'deprecated', createdAt: 3 }),
    memory('applied', { tags: ['curation-proposal', 'curation:identity', 'curation-applied'], createdAt: 4 }),
    memory('external', { source: 'external', createdAt: 5 }),
  ]
  const lookup = MemoryStore.prototype.curationProposalBySession
  assert.equal(lookup.call({ memories: records }, 'child', 'identity').id, 'current')
  assert.equal(lookup.call({ memories: records.slice(1) }, 'child', 'identity'), null)
})

test('curation commit rejects records no longer eligible for application', async () => {
  const { MemoryStore } = await import('../src/store.js')
  for (const changed of [{ source: 'external' }, { source: 'deprecated' }, { supersededBy: 'new' }, { tags: ['curation:identity'] }]) {
    const record = { id: 'proposal', source: 'internal', tags: ['curation-proposal', 'curation:identity'], detail: '{', ...changed }
    const store = { ensureLoaded: async () => {}, memories: new Map([[record.id, record]]) }
    const result = await MemoryStore.prototype.applyCurationProposal.call(store, record.id)
    assert.equal(result.ok, false)
    assert.match(result.reason, /不是有效的内部整理提案/)
  }
})

test('ambiguous and mismatched curation actions cannot be applied', async () => {
  const { MemoryStore } = await import('../src/store.js')
  const record = { id: 'p', sessionId: 'child', source: 'internal',
    tags: ['curation-proposal', 'curation:identity', 'curation:experience'], detail: '{"action":"experience"}' }
  const store = { ensureLoaded: async () => {}, memories: new Map([[record.id, record]]) }
  assert.equal(MemoryStore.prototype.curationProposalBySession.call(store, 'child', 'experience'), null)
  const apply = () => MemoryStore.prototype.applyCurationProposal.call(store, record.id)
  assert.match((await apply()).reason, /唯一整理类目/)
  record.tags.pop()
  assert.match((await apply()).reason, /提案正文类目/)
})

test('curation rechecks deadline, cancellation, child and action at commit', async () => {
  const { MemoryStore } = await import('../src/store.js')
  const p = { id: 'p', sessionId: 'child', source: 'internal', tags: ['curation-proposal', 'curation:identity'], detail: '{' }
  const controller = new AbortController()
  const store = { memories: new Map([[p.id, p]]), ensureLoaded: async () => {} }
  const apply = extra => MemoryStore.prototype.applyCurationProposal.call(store, p.id, extra)
  assert.match((await apply({ childId: 'other' })).reason, /会话/)
  assert.match((await apply({ expectedAction: 'experience' })).reason, /请求不符/)
  assert.match((await apply({ deadline: 0 })).reason, /超时/)
  store.ensureLoaded = async () => controller.abort()
  assert.match((await apply({ signal: controller.signal })).reason, /已取消/)
})


test('malformed operations are rejected before any curation mutation', async () => {
  const { MemoryStore } = await import('../src/store.js')
  for (const operations of [{ remove: 'x' }, { merge: [null] }, { add: [{summary:'valid'}, {summary:'invalid', evidenceIds:'bad'}] }]) {
    const record = { id: 'p', source: 'internal', tags: ['curation-proposal', 'curation:experience'], detail: JSON.stringify(operations) }
    const memories = new Map([[record.id, structuredClone(record)]])
    const store = { ensureLoaded: async () => {}, memories }
    const result = await MemoryStore.prototype.applyCurationProposal.call(store, record.id)
    assert.match(result.reason, /操作格式无效/)
    assert.deepEqual([...memories.values()], [record])
  }
})

test('invalid or stale targets fail before saving or retiring anything, including identity pointers', async () => {
  const { MemoryStore } = await import("../src/store.js")
  for(const action of ["identity","experience"]) for(const ops of [{remove:["absent"]},{remove:["a"],keep:["a"]},{replace:[{id:"b",summary:"x"}]},{add:[{summary:"x",evidenceIds:["absent"]}]}]){
    const records=[{id:"a",category:action,source:"autobiography",tags:[]},{id:"b",source:"autobiography",category:action,supersededBy:"a"},
      {id:"p",source:"internal",tags:["curation-proposal","curation:"+action],detail:JSON.stringify({action,...ops})}]
    const store={ensureLoaded:async()=>{},memories:new Map(structuredClone(records).map(x=>[x.id,x]))}
    const result=await MemoryStore.prototype.applyCurationProposal.call(store,"p")
    assert.equal(result.ok,false); assert.deepEqual([...store.memories.values()],records)
  }
})
