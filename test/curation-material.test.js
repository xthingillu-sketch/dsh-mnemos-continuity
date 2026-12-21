import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertCurationReferences, buildCurationMaterial, curationFailureCode, generateCurationProposal } from '../src/curation-material.js'

test('curation material includes active and candidate summaries for the requested category', () => {
  const row = (id, extra = {}) => ({ id, summary: 'summary', detail: 'private detail', source: 'autobiography', category: 'identity', ...extra })
  const data = [row('active'), row('external', { source: 'external' }), row('archived', { identityStatus: 'archived' }),
    row('candidate', { identityStatus: 'candidate' }), row('pointer', { tags: ['identity-pointer'] }),
    row('superseded', { supersededBy: 'active' }), row('other', { category: 'experience' })]
  assert.deepEqual(JSON.parse(buildCurationMaterial(data, 'identity')), [{ id: 'active', summary: 'summary', identityStatus: 'core', kind: 'rule' },
    { id: 'candidate', summary: 'summary', identityStatus: 'candidate', kind: 'rule' }])
  assert.throws(() => buildCurationMaterial(data, 'identity', 1), /MATERIAL_TOO_LARGE/)
})

test('only supplied records can be referenced and operations cannot overlap', () => {
  const material = JSON.stringify([{ id: 'active' }, { id: 'second' }])
  const check = proposal => assertCurationReferences({ action: 'identity', ...proposal }, material, 'identity')
  assert.doesNotThrow(() => check({ keep: ['second'], replace: [{ id: 'active', summary: 'updated', evidenceIds: ['second'] }] }))
  for (const proposal of [{ remove: ['hidden'] }, { keep: ['active'], remove: ['active'] },
    { merge: [{ from: ['active', 'active'] }] }, { add: [{ evidenceIds: ['hidden'] }] }, { action: 'experience' }]) {
    assert.throws(() => check(proposal), /CURATION_(REFERENCES_INVALID|TARGET_OVERLAP|SHAPE_INVALID)/)
  }
})

test('proposal generation sends only scoped summaries and rejects out-of-scope output', async () => {
  const memories = [{ id: 'a', source: 'autobiography', category: 'experience', summary: 'allowed', detail: 'private body' },
    { id: 'hidden', source: 'external', category: 'experience', summary: 'not permitted' }]
  const signal = new AbortController().signal
  const route = { provider: 'mock', model: 'mock' }
  const model = proposal => ({ async *stream(request) {
    assert.equal(request.tools, undefined)
    assert.equal(request.messages.length, 1)
    const prompt = request.messages[0].content[0].text
    assert.match(prompt, /allowed/)
    assert.doesNotMatch(prompt, /private body|not permitted/)
    const [record] = JSON.parse(prompt.split('\n').at(-1))
    const answer = proposal.keep ? { ...proposal, keep: [record.id] } : proposal
    yield { type: 'text-delta', text: JSON.stringify(answer) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } })
  const good = { action: 'experience', keep: ['a'] }
  assert.deepEqual(await generateCurationProposal(model(good), route, memories, 'experience', signal), good)
  await assert.rejects(generateCurationProposal(model({ action: 'experience', remove: ['hidden'] }), route, memories, 'experience', signal), /CURATION_REFERENCES_INVALID/)
})

test('identity candidates reach isolated review only as scoped evidence', async () => {
  const candidate = { id:'c', category:'identity', source:'autobiography', identityStatus:'candidate', tags:['identity-portrait'], summary:'candidate text', detail:'private body' }
  const rows = [candidate, {...candidate,id:'stale',supersededBy:'c'}, {...candidate,id:'ptr',tags:['identity-pointer']}]
  const material = buildCurationMaterial(rows,'identity')
  assert.deepEqual(JSON.parse(material),[{id:'c',summary:'candidate text',identityStatus:'candidate',kind:'portrait'}])
  assert.equal(buildCurationMaterial(rows,'experience'),'[]')
  for(const bad of [{keep:['c']},{remove:['c']},{replace:[{id:'c'}]},{merge:[{from:['c']}]}])
    assert.throws(()=>assertCurationReferences({action:'identity',...bad},material,'identity'),/CURATION_CANDIDATE_TARGET/)
  const proposal={action:'identity',add:[{summary:'shorter',kind:'portrait',why:'reviewed',evidenceIds:['c']}]}
  const model={async *stream(request){
    const prompt=request.messages[0].content[0].text
    const [record] = JSON.parse(prompt.split('\n').at(-1))
    assert.equal(record.identityStatus,'candidate');assert.match(prompt,/evidence only/);assert.doesNotMatch(prompt,/private body/)
    yield { type:'text-delta',text:JSON.stringify({ ...proposal, add: [{ ...proposal.add[0], evidenceIds:[record.id] }] }) }
    yield { type:'finish',reason:{kind:'stop'} }
  }}
  assert.deepEqual(await generateCurationProposal(model,{provider:'mock',model:'mock'},rows,'identity',new AbortController().signal),proposal)
})

test('curation failures map statically to stable codes without exposing details', () => {
  const codeOf = error => curationFailureCode(error)
  assert.equal(codeOf(new Error('CURATION_MATERIAL_TOO_LARGE')), 'CURATION_MATERIAL_TOO_LARGE')
  assert.equal(codeOf(new Error('INVALID_CURATION_ACTION')), 'INVALID_CURATION_ACTION')
  assert.equal(codeOf(new Error('CURATION_REFERENCES_INVALID')), 'CURATION_REFERENCES_INVALID')
  assert.equal(codeOf(new Error('ISOLATED_RESPONSE_TOO_LARGE')), 'CURATION_RESPONSE_TOO_LARGE')
  for (const message of ['ISOLATED_ROUTE_UNAVAILABLE', 'ISOLATED_INCOMPLETE_RESPONSE', 'ISOLATED_CLEANUP_FAILED']) {
    assert.equal(codeOf(new Error(message)), 'CURATION_MODEL_TRANSPORT')
  }
  for (const code of ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'ENOTFOUND']) {
    assert.equal(codeOf(Object.assign(new Error('private details'), { code })), 'CURATION_MODEL_TRANSPORT')
  }
  const nested = new Error('private details')
  nested.cause = { code: 'ECONNRESET' }
  assert.equal(codeOf(nested), 'CURATION_MODEL_TRANSPORT')
  for (const unknown of [new Error('private details'), new Error('prefix CURATION_MATERIAL_TOO_LARGE'),
    Object.assign(new Error('private details'), { code: 'PERMISSION_DENIED' }), null, undefined, 'CURATION_MATERIAL_TOO_LARGE']) {
    const code = codeOf(unknown)
    assert.equal(code, 'CURATION_UNKNOWN')
    assert.doesNotMatch(code, /private|details/)
  }
})

test('curation generation failures are classified from their real errors', async () => {
  const memories = [{ id: 'a', source: 'autobiography', category: 'experience', summary: 'sample' }]
  const route = { provider: 'mock', model: 'mock' }
  const signal = new AbortController().signal
  const codeOf = async fn => {
    let thrown
    try { await fn() } catch (error) { thrown = error }
    assert.ok(thrown, 'expected curation failure')
    return curationFailureCode(thrown)
  }
  const model = chunks => ({ async *stream() { for (const chunk of chunks) yield chunk } })
  const finish = { type: 'finish', reason: { kind: 'stop' } }
  assert.equal(await codeOf(() => buildCurationMaterial(memories, 'other')), 'INVALID_CURATION_ACTION')
  assert.equal(await codeOf(() => buildCurationMaterial([{ ...memories[0], summary: 'x'.repeat(24001) }], 'experience')), 'CURATION_MATERIAL_TOO_LARGE')
  assert.equal(await codeOf(() => assertCurationReferences({ action: 'experience', remove: ['hidden'] }, '[{"id":"a"}]', 'experience')), 'CURATION_REFERENCES_INVALID')
  assert.equal(await codeOf(() => generateCurationProposal(model([{ type: 'text-delta', text: '{not json' }, finish]), route, memories, 'experience', signal)), 'CURATION_JSON_INVALID')
  assert.equal(await codeOf(() => generateCurationProposal(model([{ type: 'text-delta', text: JSON.stringify({ action: 'experience', remove: ['hidden'] }) }, finish]), route, memories, 'experience', signal)), 'CURATION_REFERENCES_INVALID')
  assert.equal(await codeOf(() => generateCurationProposal({}, route, memories, 'experience', signal)), 'CURATION_MODEL_TRANSPORT')
  assert.equal(await codeOf(() => generateCurationProposal(model([{ type: 'finish', reason: { kind: 'max-tokens' } }]), route, memories, 'experience', signal)), 'CURATION_MODEL_TRANSPORT')
  assert.equal(await codeOf(() => generateCurationProposal(model([{ type: 'text-delta', text: 'x'.repeat(24001) }, finish]), route, memories, 'experience', signal)), 'CURATION_RESPONSE_TOO_LARGE')
  const transport = { async *stream() { throw Object.assign(new Error('secret endpoint'), { code: 'ECONNRESET' }) } }
  assert.equal(await codeOf(() => generateCurationProposal(transport, route, memories, 'experience', signal)), 'CURATION_MODEL_TRANSPORT')
  const unknown = { async *stream() { throw new Error('secret endpoint') } }
  assert.equal(await codeOf(() => generateCurationProposal(unknown, route, memories, 'experience', signal)), 'CURATION_UNKNOWN')
  const cleanup = { stream() {
    const chunks = [{ type: 'text-delta', text: JSON.stringify({ action: 'experience', keep: ['a'] }) }, finish]
    let index = 0
    return { [Symbol.asyncIterator]() { return {
      next: async () => index < chunks.length ? { done: false, value: chunks[index++] } : { done: true },
      return: async () => ({ done: false }),
    } } }
  } }
  assert.equal(await codeOf(() => generateCurationProposal(cleanup, route, memories, 'experience', signal)), 'CURATION_MODEL_TRANSPORT')
})

test('curation decodes exact JSON fences and opaque handles; rejects extra prose, empty operations, stale targets and collisions', async () => {
  const uuid = "1a67afd3-9b63-4ccf-b551-ea5ed07ee904"
  const run = async (action, emit) => {
    const data = [{id: uuid, summary:"sample", category: action, source:"autobiography"}]
    const llm = { async *stream({messages}) {
      const input = messages[0].content[0].text
      const [record] = JSON.parse(input.split("\n").at(-1))
      yield {type:"text-delta",text:emit(record.id,input)}
      yield {type:"finish",reason:{kind:"stop"}}
    }}
    return generateCurationProposal(llm,{provider:"mock",model:"test"},data,action,new AbortController().signal)
  }
  for (const action of ["experience", "identity"]) {
    const good = await run(action, id => "```json\n"+JSON.stringify({action,replace:[{id,summary:"new",why:"test",evidenceIds:[id]}]})+"\n```")
    assert.equal(good.replace[0].id,uuid);assert.deepEqual(good.replace[0].evidenceIds,[uuid])
    await run(action,(id,prompt)=>{assert.ok(id.length<uuid.length);assert.match(prompt,/merge.*from/);assert.match(prompt,/keep.*remove/);return JSON.stringify({action,keep:[id]})})
    for (const [emit,code] of [
      [id => "prefix " + JSON.stringify({action,remove:[id]}),"CURATION_JSON_INVALID"],
      [id => "{}{}", "CURATION_JSON_INVALID"],
      [id => JSON.stringify({action,keep:[{id}]}), "CURATION_SHAPE_INVALID"],
      [id => JSON.stringify({action,add:[{}]}), "CURATION_SHAPE_INVALID"],
      [id => JSON.stringify({action,wrong:[]}), "CURATION_SHAPE_INVALID"],
      [id => JSON.stringify({action,keep:[id],remove:[id]}), "CURATION_TARGET_OVERLAP"],
      [id => JSON.stringify({action,remove:["not-present"]}), "CURATION_REFERENCES_INVALID"],
      [id => JSON.stringify({action,merge:[{from:[id],summary:"x",evidenceIds:["missing"]}]}), "CURATION_EVIDENCE_INVALID"],
    ]) await assert.rejects(run(action,emit),e=>curationFailureCode(e)===code)
  }
})

test('real store and generation round-trip short handles for both categories; conflicts cannot create a revision', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const { MemoryStore } = await import('../src/store.js')
  const dir = await mkdtemp(join(tmpdir(),'curation-e2e-'))
  try {
    for (const action of ['identity','experience']) {
      const file = join(dir,action + '.json')
      const store = new MemoryStore(file)
      await store.ensureLoaded()
      const rows = []
      for (const summary of ['first','second']) rows.push(await store.remember({source:'autobiography',category:action,summary,content:'body hidden'}))
      let prompt = ""
      const model = {async *stream(req){
        prompt = req.messages[0].content[0].text
        const ids = JSON.parse(prompt.split('\n').at(-1)).map(r=>r.id)
        yield {type:'text-delta',text:JSON.stringify({action,merge:[{from:ids,summary:'merged',why:'overlap',evidenceIds:ids}]})}
        yield {type:'finish',reason:{kind:'stop'}}
      }}
      const p=await generateCurationProposal(model,{provider:'test',model:'test'},store.memories.values(),action,new AbortController().signal)
      assert.ok(rows.every(r=>!prompt.includes(r.id)));assert.doesNotMatch(prompt,/body hidden/)
      assert.deepEqual(new Set(p.merge[0].from),new Set(rows.map(r=>r.id)))
      const saved=await store.remember({summary:'test',content:JSON.stringify(p),source:'internal',tags:['curation-proposal','curation:'+action]})
      const applied=await store.applyCurationProposal(saved.id,{expectedAction:action})
      assert.equal(applied.ok,true);assert.ok(applied.revisionId)
      const again=new MemoryStore(file);await again.ensureLoaded()
      const revision=JSON.parse((await again.open(applied.revisionId)).detail)
      assert.equal(revision.retired.length,2);assert.deepEqual(revision.operations.merge,p.merge)
      assert.ok(rows.every(r=>revision.after[0].detail.includes(r.id)))
      assert.equal((await again.applyCurationProposal(saved.id)).ok,false)
    }
  } finally { await rm(dir,{recursive:true,force:true}) }
})
