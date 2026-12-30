import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createServiceGateway,serviceParameters} from '../src/service-gateway.js'
import {serviceResult} from '../src/tool-results.js'
import {mnemosSystemPromptLines} from '../src/system-prompt.js'
const api=createServiceGateway({config:{externalModulesEnabled:false},allowed:()=>false})
const get=async(x={})=>serviceResult(await api({action:'help',...x}))
test('local help remains discoverable with external access off; root and query contain no body',async()=>{
 assert.ok(serviceParameters.properties.action.enum.includes('help'))
 const root=await get();assert.ok(root.ok);assert.ok(root.items.some(x=>x.topic==='memory'));assert.ok(!root.result)
 const found=await get({query:'纠正 旧结论'});assert.equal(found.items[0].topic,'memory.correct');assert.ok(!found.result)
 assert.equal((await get({query:'热重载'})).items[0].topic,'gateway.reload')
 const one=await get({topic:'memory.correct'});assert.match(one.result.text,/supersedes/);assert.doesNotMatch(one.result.text,/热重载/)
 assert.equal((await get({topic:'cli'})).result.topic,'gateway.cli');assert.equal((await get({topic:'recipes'})).result.topic,'gateway.recipes')
 assert.ok((await get({topic:'task',query:'交接'})).items.every(x=>x.topic.startsWith('task.')))
})
test('all top-level tools resolve to one bounded entry, no secrets or arbitrary file lookup',async()=>{
 const names=[...readFileSync('src/tool-output.js','utf8').matchAll(/^  (mnemos_\w+):/gm)].map(m=>m[1]);assert.ok(names.length>=22)
 for(const name of names){const r=await get({topic:name});assert.equal(r.ok,true,name);assert.ok(r.result.text.includes(name),name);assert.ok(r.result.text.length<=1800)}
 for(const bad of [{topic:'../package.json'},{topic:'constructor'},{topic:'memory.correct',query:'别的'},{service:'github'},{args:{}},{query:' '},{query:'x'.repeat(130)},{offset:-1}]) assert.equal((await get(bad)).ok,false)
 assert.deepEqual((await get({query:'zznomatch123'})).items,[])
})
test('Ref help has its own tool alias and preserves the identity-pointer guide',async()=>{
 const ref=await get({topic:'mnemos_pointer'})
 assert.equal(ref.result.topic,'memory.ref')
 for(const word of ['opId','expectedRev','@1','CONFLICT'])assert.ok(ref.result.text.includes(word))
 assert.match(ref.result.text,/ptr:session-id/)
 assert.match(ref.result.text,/无需白名单/)
 assert.ok((await get({topic:'identity.window'})).result.text.includes('open:ptr:global/window/current'))
 assert.equal((await get({topic:'pointer'})).result.topic,'identity.pointer')
 assert.equal((await get({query:'智能指针'})).items[0].topic,'memory.ref')
})
test('Map help distinguishes a directory revision from a key revision and pinned evidence',async()=>{
 assert.equal((await get({query:'按键'})).items[0].topic,'memory.map')
 const card=(await get({topic:'memory.map'})).result.text
 for(const s of ['expectedKeyRev','@2#视频','hasMore','currentKeyRev'])assert.ok(card.includes(s))
 assert.match((await get({topic:'mnemos_task_cite'})).result.text,/TARGET_CHANGED/)
 assert.match((await get({topic:'mnemos_task_done'})).result.text,/@4#报告/)
})
test('task discussion help links append, independent readers, evidence and formal handoff', async()=>{
 const result=await get({query:'任务讨论'})
 assert.equal(result.items[0].topic,'task.log')
 const card=(await get({topic:'task.log'})).result.text
 for(const word of ['replyTo','throughSeq','after','cursor','mnemos_task_handoff','task:T','freeze'])assert.ok(card.includes(word))
 assert.equal((await get({topic:'mnemos_pointer'})).result.topic,'memory.ref')
 assert.ok((await get({topic:'mnemos_task_close'})).result.text.includes('discussion'))
})
test('recoverable attach help is explicit and ordinary remember stays discoverable',async()=>{
 const a=await get({topic:'memory.attach'})
 assert.equal(a.ok,true)
 assert.equal((await get({query:'attachmentPending'})).items[0].topic,'memory.attach')
 for (const k of ['opId','memoryId','memorySaved','attachmentPending','supersedes','不保证原子']) assert.ok(a.result.text.includes(k),k)
 const base=await get({topic:'mnemos_remember'})
 assert.equal(base.result.topic,'memory.write')
 assert.ok(base.result.text.includes('memory.attach'))
})
test('every section is reachable and concise; compact prompt carries routing and consent',async()=>{
 const seen=new Set();for(const group of (await get()).items){let offset=0;do{const page=await get({topic:group.topic,offset});assert.ok(page.items.length>0&&page.items.length<=8);for(const {topic} of page.items){assert.ok(!seen.has(topic));seen.add(topic);const item=await get({topic});assert.equal(item.result.topic,topic);assert.ok(item.result.text.length<=1800);assert.ok(item.result.text.length>20)}offset=page.nextOffset}while(offset)}
 assert.ok(seen.size>=40);const prompt=mnemosSystemPromptLines().join('\n');assert.match(prompt,/action.*help/);assert.match(prompt,/不绕行/);assert.ok(prompt.length<6500)
})
test('routine actions do not depend on fetching help; gateway rules remain in the injected section',()=>{
 const p=mnemosSystemPromptLines().join('\n');const g=p.split('【服务网关与账号权限】')[1]?.split('【七、')[0]
 assert.ok(g,'missing dedicated gateway section')
 const routing=p.split('\n').find(x=>x.startsWith('信息来源分开判断'))??''
 for(const term of ['mnemos_recall','help','search','list','call','记忆未命中','继续查工具'])assert.ok(routing.includes(term),term)
 for(const word of ['mnemos_service','search','import','accounts','inspect','call','write','direct','authorization_required','requestOnce','disabled','不绕行','热重载','配方','不自动重试'])assert.ok(g.includes(word),word)
 for(const word of ['无需每轮','mnemos_consolidate','source=external','mnemos_validate','supersedes','mnemos_task_handoff','身份','回执','未验证处理'])assert.ok(p.includes(word),word)
 assert.ok(p.indexOf('mnemos_recall')<p.indexOf('action:"help"'))
})
test('natural wording locates the intended help card without expanding other bodies',async()=>{
 for(const [query,id] of [['替换','memory.correct'],['替换旧结论','memory.correct'],['更新 旧结论','memory.correct'],['撤销旧记录','memory.deprecate'],['没有权限','gateway.permissions'],['安装插件','gateway.integration'],['组合工具','gateway.recipes']]){const r=await get({query});assert.equal(r.items[0]?.topic,id,query);assert.equal(r.result,undefined)}
})
test('empty, disabled, scoped no-match and end of page are distinct',async()=>{
 const empty=createServiceGateway(), q=async(a,x)=>serviceResult(await a(x))
 for(const req of [{action:'list'},{action:'search',query:'视频'}]){assert.equal((await q(empty,req)).nextAction,'stop_search');assert.equal((await q(api,req)).nextAction,'stop')}
 const {ollamaCatalog}=await import('../src/service-gateway.js');const active=createServiceGateway({catalog:[ollamaCatalog]})
 assert.equal((await q(active,{action:'search',query:'不存在的词'})).nextAction,'refine_query')
 assert.equal((await q(active,{action:'list',offset:501})).nextAction,'end_page')
 assert.ok(!(await q(active,{action:'list'})).nextAction)
 assert.equal((await q(empty,{action:'search',query:''})).code,'INVALID_QUERY')
})
test('no repeated request after denial, no pipeline replay or approval without channel',()=>{
 const result=(code,ctx={},fields={})=>serviceResult({ok:false,code,...fields},ctx)
 for(const code of ['APPROVAL_DENIED','PERMISSION_DENIED','WRITE_DISABLED','OPERATION_DENIED','ACCOUNT_MISMATCH','ACCOUNT_REVOKED','DISABLED']){const out=result(code,{approvalAvailable:true});assert.equal(out.nextAction,'stop',code);assert.equal(out.canRequestOnce,false)}
 const request=result('APPROVAL_REQUIRED',{approvalAvailable:true});assert.equal(request.canRequestOnce,true);assert.equal(request.nextAction,'request_once')
 for(const ctx of [{},{approvalAvailable:false},{approvalAvailable:true,requested:true}])assert.equal(result('APPROVAL_REQUIRED',ctx).canRequestOnce,false)
 assert.equal(result('APPROVAL_REQUIRED',{approvalAvailable:true},{failedStep:'late'}).canRequestOnce,false)
 assert.equal(result('WRITE_UNCONFIRMED').nextAction,'verify_result');assert.equal(result('ACCOUNT_REQUIRED').nextAction,'select_account')
 assert.deepEqual(serviceResult({ok:true,result:'unchanged'}),{ok:true,result:'unchanged'})
})
test('ungranted CLI explains stop in discovery as well as after real dispatch',async t=>{
 const {generate}=await import('../examples/gateway/generate.mjs')
  const {mkdtempSync,realpathSync,rmSync}=await import('node:fs'),{join,dirname,basename}=await import('node:path'),{tmpdir}=await import('node:os')
  const {liveDirectory}=await import('../src/toolset.js')
  const parent=realpathSync(tmpdir()), temp=mkdtempSync(join(parent,'feedback-')),root=join(temp,'sample')
  t.after(()=>{assert.equal(dirname(realpathSync(temp)),parent);assert.equal(realpathSync(temp),temp);assert.ok(basename(temp).startsWith('feedback-'));rmSync(temp,{recursive:true,force:true})})
  // The fixture records process.execPath. Electron is not an allowed CLI interpreter.
  if(process.versions.electron){
    const {execFileSync}=await import('node:child_process')
    const {fileURLToPath}=await import('node:url')
    execFileSync('node',[fileURLToPath(new URL('../examples/gateway/generate.mjs',import.meta.url)),root],{stdio:'inherit'})
  }else generate(root)
 const dir=liveDirectory(()=>null,()=>{},join(root,'toolsets.local.json'),join(root,'modules.local.json'))
 const gateway=createServiceGateway({readToolsets:dir.read,config:{toolsetGrants:[]}})
 const ask=async payload=>serviceResult(await gateway({service:'editor',...payload},{agent:{session:{id:'fixture'}}}),{approvalAvailable:true})
  const imported=await ask({action:'import',tools:['title_length']})
  assert.equal(imported.ok,true,imported.code);assert.equal(imported.items.length,1)
  const item=imported.items[0]
 assert.equal(item.canRequestOnce,false);assert.equal(item.nextAction,'stop')
 const r=await ask({action:'call',tool:'title_length',args:{text:'蓝天'}});assert.equal(r.code,'PERMISSION_DENIED');assert.equal(r.nextAction,'stop');assert.equal(r.canRequestOnce,false)
 assert.equal((await ask({action:'search',query:'不存在的词'})).nextAction,'refine_query')
})
test('identity pointer handbook separates triggers, upkeep, operations and original evidence',async()=>{
 const topic=async name=>(await get({topic:'identity.'+name})).result.text
 assert.equal((await get({query:'身份指针'})).items[0].topic,'identity.pointer')
 for(const id of ['pointer','hook','example','preferences','window']){const body=await topic(id);for(const key of ['触发条件','维护条件','open:'])assert.ok(body.includes(key),id+key)}
 for(const key of ['记录方式','维护方式','查找方式','操作步骤'])assert.ok((await topic('backup')).includes(key))
 assert.match(await topic('maintain'),/supersedes/);assert.match(await topic('design'),/反例/)
 const rule=mnemosSystemPromptLines().find(l=>l.startsWith('⑧.1'));assert.match(rule,/触发条件.*维护条件/)
})
test('skill body help is a single live source for versions, use and legacy staging',async()=>{
 const overview=await get({topic:'mnemos_skill'})
 assert.equal(overview.result.topic,'skills.overview')
 for(const [query,id] of [['技能体','skills.overview'],['保存新技能或新版本','skills.save'],['比较两个版本','skills.diff'],['按实际使用版本留评价','skills.feedback'],['作废版本但保留地址','skills.retire'],['设置引用或目录投递','skills.delivery'],['异步评审与未通过状态','skills.review'],['旧 propose 兼容入口','skills.legacy']]){
   assert.equal((await get({query})).items[0]?.topic,id,query)
 }
 assert.equal((await get({topic:'skills.propose'})).ok,false)
 assert.equal((await get({topic:'skills.evidence'})).ok,false)
 const legacy=(await get({topic:'mnemos_propose_skill'}));assert.equal(legacy.result.topic,'skills.legacy')
 for(const word of ['verdict:"saved"','id','version','status','skill-proposals','memory-recurring','至少 1 个'])assert.ok(legacy.result.text.includes(word),word)
 const open=(await get({topic:'skills.open'})).result.text
 for(const word of ['skill:name@N','purpose:"use"','usageId','rejected','retired'])assert.ok(open.includes(word),word)
 const save=(await get({topic:'skills.save'})).result.text
 for(const word of ['parent','evidence','createWriteBack=false','投递上限不限制保存'])assert.ok(save.includes(word),word)
})
