import test from 'node:test'
import assert from 'node:assert/strict'
import {createServiceGateway} from '../src/service-gateway.js'
import {loadBili} from '../src/service-bilibili.js'
import {localWrites} from '../src/social-write.js'
import {localGithub} from '../src/github.js'
import {localToolsets} from '../src/toolset.js'
import {existsSync} from 'node:fs'
test('fresh install: no service, recipe, account or native binding',async t=>{
 if(['toolsets.local.json','bilibili.local.json','github.local.json','social-write.local.json','capabilities.local'].some(x=>existsSync(x)))return t.skip('local setup')
 const api=createServiceGateway({recipes:true});assert.deepEqual((await api({action:'list'})).items,[])
 assert.deepEqual((await api({action:'integrations'})).items,[]);assert.equal(localToolsets().size,0)
 assert.equal(loadBili(),undefined);assert.equal(localGithub({}),null);assert.deepEqual(localWrites(),{})
})
import {loadToolsets} from '../src/toolset.js'
import {readFileSync,writeFileSync,mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
const templates=name=>[...readFileSync('docs/gateway-'+name+'.md','utf8').matchAll(/```json\r?\n([^`]+)```/g)].map(x=>JSON.parse(x[1]))
test('template manifests use placeholders; explicitly bound fixture routes can be inspected offline',async()=>{
 const [dy,dr]=templates('douyin'),[bb,br]=templates('bilibili'),[gh]=templates('github')
 assert.equal(bb.enabled,false);assert.deepEqual(Object.keys(gh),['uid','exe','sha']);assert.throws(()=>loadToolsets(JSON.stringify(dy)))
 const root=mkdtempSync(join(tmpdir(),'mnemos-template-')),fake='0'.repeat(64)
 Object.assign(dy[0],{executable:join(root,'python.exe'),script:join(root,'demo.py'),sha256:fake,scriptHash:fake})
 const sets=loadToolsets(JSON.stringify(dy));sets.bindings=[...dr,...br]
 const file=join(root,'fixture.json');writeFileSync(file,JSON.stringify({...bb,enabled:true,node:process.execPath,entry:join(root,'demo.js'),entryHash:fake,nodeHash:fake,safetyHash:fake}))
 const api=createServiceGateway({toolsets:sets,builtin:loadBili(file)})
 for(const [service,tool] of [['douyin','hot'],['bili','search_hot']]){
  const r=await api({action:'inspect',service},{agent:{session:{id:'fixture'}}});assert.equal(r.ok,true,r.code);assert.ok(r.items.some(x=>x.tool===tool&&x.access!=='direct'))
 }
})
