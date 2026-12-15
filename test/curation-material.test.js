import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertCurationReferences, buildCurationMaterial, generateCurationProposal } from '../src/curation-material.js'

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
  assert.doesNotThrow(() => check({ keep: ['second'], replace: [{ id: 'active', evidenceIds: ['second'] }] }))
  for (const proposal of [{ remove: ['hidden'] }, { keep: ['active'], remove: ['active'] },
    { merge: [{ from: ['active', 'active'] }] }, { add: [{ evidenceIds: ['hidden'] }] }, { action: 'experience' }]) {
    assert.throws(() => check(proposal), /CURATION_REFERENCES_INVALID/)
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
    yield { type: 'text-delta', text: JSON.stringify(proposal) }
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
    assert.throws(()=>assertCurationReferences({action:'identity',...bad},material,'identity'),/CURATION_REFERENCES_INVALID/)
  const proposal={action:'identity',add:[{summary:'shorter',kind:'portrait',why:'reviewed',evidenceIds:['c']}]}
  const model={async *stream(request){
    const prompt=request.messages[0].content[0].text
    assert.ok(prompt.endsWith(material));assert.match(prompt,/evidence only/);assert.doesNotMatch(prompt,/private body/)
    yield { type:'text-delta',text:JSON.stringify(proposal) }
    yield { type:'finish',reason:{kind:'stop'} }
  }}
  assert.deepEqual(await generateCurationProposal(model,{provider:'mock',model:'mock'},rows,'identity',new AbortController().signal),proposal)
})
