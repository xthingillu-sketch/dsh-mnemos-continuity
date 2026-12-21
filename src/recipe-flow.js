import {hasSecret} from './secret-patterns.js'
const record=x=>x!==null&&typeof x==='object'&&Object.getPrototypeOf(x)===Object.prototype
const control=/^(account|service|tool|version|requestOnce|identity|authority|command|executable|argv|selector|credentials?)$/i
// Earlier references only: the declaration order is a topological order.
export function compileFlow(plan,steps,validId){
  if(plan.flow===undefined)return true
  if(!record(plan.flow)||Object.keys(plan.flow).some(k=>!steps.some(s=>s.id===k)))return false
  const seen=new Set()
  for(const s of steps){
    const f=Object.hasOwn(plan.flow,s.id)?plan.flow[s.id]:{}
    if(!record(f)||Object.keys(f).some(k=>!['dependsOn','bind','optional'].includes(k)))return false
    const {dependsOn=[],bind={},optional=false}=f
    if(typeof optional!=='boolean'||!record(bind)||!Array.isArray(dependsOn)||dependsOn.length>12||dependsOn.some(k=>!seen.has(k)))return false
    const required=new Set(dependsOn)
    for(const [key,path] of Object.entries(bind)){
      if(!validId(key)||control.test(key)||!Object.hasOwn(s.target.params,key)||!Array.isArray(path)||path.length<2||path.length>8||!seen.has(path[0]))return false
      if(path.slice(1).some(k=>!(Number.isSafeInteger(k)&&k>=0&&k<10000)&&!(validId(k)&&!control.test(k))))return false
      required.add(path[0])
    }
    s.flow={optional,dependsOn:[...required],bind,params:s.target.params};seen.add(s.id)
  }
  return steps.some(s=>!s.flow.optional)
}
function matches(value,p){
  if(p.enum&&!p.enum.includes(value))return false
  if(p.type==='integer')return Number.isSafeInteger(value)
  if(p.type==='boolean')return typeof value==='boolean'
  return p.type==='string'&&typeof value==='string'&&value.trim().length>0&&value.length<=512&&!hasSecret(value)&&
    !/^(?:\s*[-@])|[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value)
}
export function bindInputs(flow,results,args){
  for(const [key,path] of Object.entries(flow.bind)){
    let value=results
    for(const segment of path){
      if(!(Array.isArray(value)?Number.isInteger(segment):record(value)&&typeof segment==='string')||!Object.hasOwn(value,segment))
        return {ok:false,code:'BINDING_MISSING',reason:`上游 ${path.join('.')} 不存在，无法填入 ${key}`}
      value=value[segment]
    }
    if(!matches(value,flow.params[key]))return {ok:false,code:'BINDING_TYPE',reason:`上游 ${path.join('.')} 不符合 ${key} 的 ${flow.params[key].type} 类型或取值限制`}
    args[key]=value
  }
}
// Explicit allowlist: authority, identity, safety and cancellation failures are always fatal.
export const recoverable=new Set(['TIMEOUT','CLI_FAILED','HTTP_FAILED','CONNECTION_FAILED','MCP_CLOSED','MCP_REJECTED','INVALID_RESULT','BINDING_TYPE','BINDING_MISSING','DEPENDENCY_FAILED'])
