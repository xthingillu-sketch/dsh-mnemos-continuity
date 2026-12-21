import {mkdtempSync,readFileSync,writeFileSync,renameSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'
import {generate} from './generate.mjs'
import {liveDirectory} from '../../src/toolset.js'
import {createServiceGateway} from '../../src/service-gateway.js'
const root=join(mkdtempSync(join(tmpdir(),'mnemos-demo-')),'staging')
generate(root)
const manifest=join(root,'toolsets.local.json'), routes=join(root,'modules.local.json')
const dir=liveDirectory(()=>null,warning=>{throw Error(warning)},manifest,routes)
const config={toolsetGrants:[]}, session={id:'offline-demo'}
const api=createServiceGateway({config,readToolsets:dir.read,recipes:true,recipeDirectory:join(root,'capabilities.local')})
const ask=payload=>api(payload,{agent:{session}})
const call=(tool,text='网关AI')=>ask({action:'call',service:'editor',tool,args:{text}})
const enable=()=>{const row=dir.read().get('text-metrics');config.toolsetGrants=['on:module:editor',...row.service.tools.map(t=>'on:tool:editor:'+row.key+':'+t.name)]}
const replace=rows=>{writeFileSync(manifest+'.next',JSON.stringify(rows));renameSync(manifest+'.next',manifest)}
const rows=JSON.parse(readFileSync(manifest,'utf8'))
assert.equal((await call('title_length')).code,'PERMISSION_DENIED')
enable() // in-memory fixture only; never modify a real profile
const found=await ask({action:'search',service:'editor',query:'标题 字节'})
assert.ok(found.items.some(i=>i.tool==='title_bytes'||i.tool==='bytes'))
assert.ok((await ask({action:'import',service:'editor',tools:['titles']})).ok)
assert.equal((await call('title_length')).result,'4')
const batch=await call('titles','网关|AI');assert.deepEqual(JSON.parse(batch.result).map(x=>x.bytes),[6,2])
const pipe=await ask({action:'pipeline',steps:['title_length','title_bytes'].map(tool=>({id:tool,service:'editor',tool,args:{text:'网关AI'}}))})
assert.ok(pipe.ok,JSON.stringify(pipe))
const report=await ask({action:'call',service:'recipes',tool:'title_report',args:{text:'网关AI'}})
assert.ok(report.ok,JSON.stringify(report));assert.deepEqual(report.result,{chars:'4',bytes:'8'})
const fresh=createServiceGateway({config,readToolsets:dir.read,recipes:true,recipeDirectory:join(root,'capabilities.local')})
const persisted=await fresh({action:'call',service:'recipes',tool:'title_report',args:{text:'网关AI'}},{agent:{session:{id:'new-session'}}})
assert.deepEqual(persisted.result,{chars:'4',bytes:'8'});fresh.dispose?.()
replace([]);assert.equal((await call('title_length')).ok,false)
rows[0].description+=' v2';replace(rows);assert.equal((await call('title_length')).code,'PERMISSION_DENIED')
enable();assert.equal((await call('title_length')).result,'4')
config.externalModulesEnabled=false;assert.equal((await call('title_length')).ok,false)
api.dispose?.();console.log('OK: deny -> search/import -> CLI -> batch -> pipeline -> recipe -> unload -> upgrade -> reauthorize -> block')
