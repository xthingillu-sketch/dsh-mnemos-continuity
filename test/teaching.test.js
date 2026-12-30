import test from "node:test"
import assert from "node:assert/strict"
import { TOOL_NAMES } from "../src/tool-output.js"
import { LOW_FREQUENCY_TOOLS, OLD_NAME_ALIASES } from "../src/presentation-catalog.js"
import { mnemosSystemPromptLines } from "../src/system-prompt.js"
import { help } from "../src/help.js"
import { readFileSync } from "node:fs"
const prompt=mnemosSystemPromptLines().join("\n")
const get=input=>help({action:"help",...input})
const words=text=>new Set(text.match(/mnemos_[a-z_]+/g))
const expanded=[...TOOL_NAMES,"mnemos_task","mnemos_work","mnemos_context","mnemos_agent"]
const deferred=new Set([...LOW_FREQUENCY_TOOLS,...OLD_NAME_ALIASES])
test("onboarding: only primary names are resident; all original + new registrations have exact help",()=>{
  const named=words(prompt)
  assert.ok(named.delete('mnemos_skill'),'首轮必须教技能体入口名')
  assert.deepEqual(named,new Set(expanded.filter(name=>!deferred.has(name)&&name!=='mnemos_skill')))
  for (const topic of expanded) assert.ok(get({topic}).result?.text.includes(topic),topic)
  const topics=new Set(prompt.match(/\b(?:memory|identity|task|gateway|maintenance|skills|start|trust)\.[a-z-]+\b/g))
  assert.ok(topics.size>=25)
  for (const topic of topics) assert.equal(get({topic}).result?.topic,topic,topic)
})
test("routine paths carry inputs, return signals and boundaries without a help prerequisite",()=>{
  for (const token of ['mode:"session"',"mnemos_remember({summary:","content:","mnemos_open({id})","superseded[].ok","unmark:true","newSummary:","resolution.rev","expectedRev:","opId:","status","verdict","discover","describe","confirmDelete","技能体","保存不是转正","usageId","name@N","首注","工作空间"]) assert.ok(prompt.includes(token),token)
  assert.ok(prompt.length<6500)
})
test("Chinese onboarding questions and unambiguous nearby intents",()=>{
  const cases=[["怎么写记忆？","memory.write"],["怎么纠正旧结论","memory.correct"],["保存并挂接","memory.attach"],["恢复中断","memory.attach"],["上轮进度","task.open"],["如何换窗口","identity.window"],["版本冲突","memory.ref"],["多会话协作","task.parallel"],["备件换版","identity.maintain"],["上次任务做到哪了","task.open"],["如何查询一条记忆","memory.recall"],["怎么把一条记录写进目录","memory.map"],["如何纠正，旧结论？","memory.correct"],["怎么更新备件？","identity.maintain"],["怎么让它暂时不重要","memory.dormant"],["只查心跳状态","maintenance.toggle"],["运行维护","maintenance.run"],["integrations","gateway.integration"]]
  for(const [query,topic] of cases) assert.equal(get({query}).items?.[0]?.topic,topic,query)
  for(const query of ["???","怎么？","不要删除不存在的测试记忆xyz"])assert.deepEqual(get({query}).items,[])
  assert.equal(get({topic:"task",query:"怎么写记忆？"}).items.length,0)
  assert.equal(get({topic:"memory.correct",query:"纠错"}).code,"INVALID_INPUT")
  assert.match(get({topic:"open"}).reason,/memory.open.*task.open/)
  assert.match(get({topic:"write"}).reason,/memory.write.*gateway.write/)
})
test("first page explains branches, not just nouns",()=>{
  for(const [topic,keys] of Object.entries({mnemos_service:["help","gateway.permissions","gateway.write","gateway.pipeline","integrations"],mnemos_remember:["superseded","attachmentPending","id"],mnemos_validate:["completed","failed","validated:false"],mnemos_heartbeat:["skipped","refresh.ok"],mnemos_curate:["CURATION_MATERIAL_TOO_LARGE","SAVE_UNCONFIRMED"],mnemos_task_handoff:["24000","500"],mnemos_task_update:["workerSessionId","不传 handoffId"],mnemos_pointer:["memory.map","task.log","OP_REUSED"],mnemos_skill:["save","open","feedback","retire","delivery","diff","opId"]})) {
    const card=get({topic}).result.text
    for(const k of keys) assert.ok(card.includes(k),topic+":"+k)
  }
})

test("skill body teaching replaces the staging contract and keeps exact state semantics",()=>{
  assert.equal(get({topic:'mnemos_skill'}).result.topic,'skills.overview')
  assert.equal(get({topic:'mnemos_propose_skill'}).result.topic,'skills.legacy')
  for(const topic of ['skills.overview','skills.save','skills.list','skills.open','skills.diff','skills.feedback','skills.retire','skills.delivery','skills.review','skills.legacy']){
    assert.equal(get({topic}).ok,true,topic)
  }
  assert.equal(get({topic:'skills.propose'}).ok,false,'旧固定帮助主题不得继续可读')
  assert.equal(get({topic:'skills.evidence'}).ok,false)
  const allSkillHelp=['skills.overview','skills.save','skills.list','skills.open','skills.diff','skills.feedback','skills.retire','skills.delivery','skills.review','skills.legacy'].map(topic=>get({topic}).result.text).join('\n')
  for(const token of ['pending','formal','rejected','retired','usageId','name@N','opId','skill-proposals','verdict:"saved"']) assert.ok(allSkillHelp.includes(token),token)
  const overview=get({topic:'skills.overview'}).result.text.replaceAll('`','')
  for(const token of ['createWriteBack=false 禁止新接口创建','旧提案仍可暂存','reviewWriteBack=false 不自动正式晋升','投递上限只限制投递，不限制保存']) assert.ok(overview.includes(token),token)
  const promptText=mnemosSystemPromptLines().join('\n')
  assert.doesNotMatch(promptText,/审核会挡错|证据查 skills\.propose|skills\.evidence/)
  assert.match(promptText,/mnemos_skill.*pending.*name@N/s)
  assert.match(promptText,/usageId.*不原地改正文/)
  assert.match(promptText,/createWriteBack=false.*旧提案.*reviewWriteBack=false/s)
})

test("shipped quick-start skill section is not a second stale teaching source",()=>{
  const manual=readFileSync(new URL('../AI快速入门.md',import.meta.url),'utf8')
  const from=manual.indexOf('## `skills`'),to=manual.indexOf('## `maintenance`')
  assert.ok(from>0&&to>from,'速查手册应有 skills 与 maintenance 分节')
  const section=manual.slice(from,to)
  for(const token of ['mnemos_skill','name@N','usageId','pending','skill-proposals','createWriteBack=false','reviewWriteBack=false']) assert.ok(section.includes(token),token)
  for(const stale of ['审核会挡错','默认直接写入任务型技能目录','skills.evidence','mnemos_propose_skill 验证通过后']) assert.ok(!section.includes(stale),stale)
})

test("host-supported pipeline schema still rejects invalid step counts before dispatch",async()=>{
  const {pipeline}=await import("../src/service-pipeline.js")
  const {serviceParameters}=await import("../src/service-gateway.js")
  for(const key of ["minItems","maxItems"])assert.equal(Object.hasOwn(serviceParameters.properties.steps,key),false)
  for(const n of [0,13]){
    const steps=Array.from({length:n},(_,i)=>({id:"s"+i,service:"demo",tool:"read"}))
    const result=await pipeline({action:"pipeline",steps},{},()=>assert.fail("dispatched"),()=>true)
    assert.equal(result.code,"INVALID_PIPELINE")
  }
})
