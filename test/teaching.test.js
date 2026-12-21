import test from "node:test"
import assert from "node:assert/strict"
import { TOOL_NAMES } from "../src/tool-output.js"
import { mnemosSystemPromptLines } from "../src/system-prompt.js"
import { help } from "../src/help.js"
const prompt=mnemosSystemPromptLines().join("\n")
const get=input=>help({action:"help",...input})
const words=text=>new Set(text.match(/mnemos_[a-z_]+/g))
test("onboarding: each registered tool has a first contact and an exact page",()=>{
  assert.deepEqual(words(prompt),new Set(TOOL_NAMES))
  for (const topic of TOOL_NAMES) assert.ok(get({topic}).result?.text.includes(topic),topic)
  const topics=new Set(prompt.match(/\b(?:memory|identity|task|gateway|maintenance|skills|start|trust)\.[a-z-]+\b/g))
  assert.ok(topics.size>=25)
  for (const topic of topics) assert.equal(get({topic}).result?.topic,topic,topic)
})
test("routine paths carry inputs, return signals and boundaries without a help prerequisite",()=>{
  for (const token of ['mode:"session"',"mnemos_remember({summary:","content:","mnemos_open({id})","superseded[].ok","unmark:true","newSummary:","resolution.rev","expectedRev:","opId:","status","verdict","skipped","refresh.ok"]) assert.ok(prompt.includes(token),token)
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
  for(const [topic,keys] of Object.entries({mnemos_service:["help","gateway.permissions","gateway.write","gateway.pipeline","integrations"],mnemos_remember:["superseded","attachmentPending","id"],mnemos_validate:["completed","failed","validated:false"],mnemos_heartbeat:["skipped","refresh.ok"],mnemos_curate:["CURATION_MATERIAL_TOO_LARGE","SAVE_UNCONFIRMED"],mnemos_task_handoff:["24000","500"],mnemos_task_update:["workerSessionId","不传 handoffId"],mnemos_pointer:["memory.map","task.log","OP_REUSED"]})) {
    const card=get({topic}).result.text
    for(const k of keys) assert.ok(card.includes(k),topic+":"+k)
  }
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
