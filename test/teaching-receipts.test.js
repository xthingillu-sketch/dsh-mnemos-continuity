import {test} from "node:test"
import assert from "node:assert/strict"
import {heartbeatResult,validateResult,curationResult} from "../src/tool-results.js"
import {checkToolOutput,buildOutputSchema} from "../src/tool-output.js"
import {readFile} from "node:fs/promises"
import {renderProposeSkillResult} from "../src/skill-propose-text.js"
const src=await readFile(new URL("../src/index.js",import.meta.url),"utf8")
// Exercise the registered renderers without loading any account or memory store.
function renderer(name){
  const from=src.indexOf(`function make${name}Tool(`)
  assert.ok(from>0)
  const factory=src.slice(from,src.indexOf("\n}",from)+2)
  const tool=Function("buildOutputSchema",factory+`; return make${name}Tool`) (buildOutputSchema)({}, {}, {})
  return value=>{assert.deepEqual(checkToolOutput(tool.name,value).errors,[]);return tool.output.render({},value)[0].text}
}
test('assessment completed differs from transport failure even when no external fact was verified',()=>{
  const show=renderer("Validate")
  const checked=validateResult(false,"材料有冲突",{status:"completed",verdict:"conflict"})
  assert.equal(checked.verdict,"conflict");assert.equal(checked.validated,false)
  assert.match(show(checked),/核对完成/);assert.doesNotMatch(show(checked),/验证未完成|已验证：/)
  const failed=validateResult(false,"通道不可用",{status:"failed",code:"NO_CHANNEL"})
  assert.equal(failed.status,"failed");assert.match(show(failed),/NO_CHANNEL/)
})
test('skipped heartbeat does not become an empty successful run',()=>{
  const show=renderer("Heartbeat")
  const skipped=heartbeatResult({ranAt:1,skipped:true,reason:"heartbeat already running",results:[]})
  assert.equal(skipped.skipped,true);assert.equal(skipped.reason,"heartbeat already running")
  assert.match(show(skipped),/跳过/);assert.doesNotMatch(show(skipped),/完成/)
  assert.doesNotMatch(show(heartbeatResult({ranAt:2,results:[]})),/跳过/)
})
test('failed refresh and partial task failures are not a clean run',()=>{
  const show=renderer("Heartbeat")
  const message=show(heartbeatResult({ranAt:1,refresh:{ok:false,error:"failed"},results:[{name:"test",ok:false,error:"fixture"}]}))
  assert.match(message,/刷新失败/);assert.doesNotMatch(message,/没有外部变化|心跳完成/)
  assert.match(show(heartbeatResult({ranAt:1,refresh:{ok:true,refreshed:false},results:[]})),/没有外部变化/)
})
test('curation retains failure code and never conflates a proposal with application',()=>{
  const show=renderer("Curate")
  const failed=curationResult({ok:false,action:"experience",code:"CURATION_MATERIAL_TOO_LARGE",reason:"材料过长"})
  assert.equal(failed.code,"CURATION_MATERIAL_TOO_LARGE");assert.match(show(failed),/CURATION_MATERIAL_TOO_LARGE/)
  assert.doesNotMatch(show(curationResult({ok:true,action:"experience",proposalId:"p"})),/已应用/)
})
test('legacy proposal saved receipt carries id, version and status without claiming promotion',()=>{
  const message=renderProposeSkillResult({verdict:'saved',id:'skill:demo@2',version:2,status:'pending'}).join('\n')
  assert.match(message,/skill:demo@2/)
  assert.match(message,/版本 2/)
  assert.match(message,/状态 pending/)
  assert.match(message,/保存不等于转正/)
  assert.doesNotMatch(message,/已进技能目录|本次会话即可用/)
})
