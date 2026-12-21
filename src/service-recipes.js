import {compileFlow} from './recipe-flow.js'
import {createHash} from 'node:crypto'
import {validBiliInput} from './service-bilibili.js'

import {readdirSync,readFileSync,lstatSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'
import {hasSecret} from './secret-patterns.js'
export const local=fileURLToPath(new URL('../capabilities.local/',import.meta.url))
const permitted=new Set(['name','source','revision','tags','purpose','alternative','inputs','steps','flow','reuseSeconds','replacedBy'])
const label=s=>typeof s==='string'&&s.trim()===s&&s.length>0&&s.length<=120&&!/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(s)&&!hasSecret(s)
function validate(p,validId){
  const unique=(xs,limit,fn)=>Array.isArray(xs)&&xs.length<=limit&&xs.every(fn)&&new Set(xs).size===xs.length
  return p&&Object.keys(p).every(k=>permitted.has(k))&&validId(p.name)&&validId(p.source)&&p.source!=='recipes'&&
    (p.reuseSeconds===undefined||Number.isSafeInteger(p.reuseSeconds)&&p.reuseSeconds>0&&p.reuseSeconds<=120&&p.source!=='bili')&&
    (p.replacedBy===undefined||validId(p.replacedBy)&&p.replacedBy!==p.name)&&
    Number.isSafeInteger(p.revision)&&p.revision>0&&label(p.purpose)&&label(p.alternative)&&
    unique(p.tags,16,label)&&unique(p.inputs,16,validId)&&Array.isArray(p.steps)&&p.steps.length>=2&&p.steps.length<=12&&
    p.steps.every(s=>Array.isArray(s)&&s.length===3&&validId(s[0])&&validId(s[1])&&label(s[2]))&&
    unique(p.steps.map(s=>s[0]),12,validId)
}
// Only data files from the installation and the local reviewed directory. No code loading.
const normalize=s=>s.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]/gu,'')
function conflict(plan,plans){
  const [title,what,...rest]=plan.purpose.split('｜')
  if(!title.trim()||!what||rest.length||what.trim().length<8||!plan.tags.length||!plan.alternative.includes(plan.source+'.'))return 'UNCLEAR_PURPOSE'
  const signature=x=>JSON.stringify([x.source,x.steps.map(s=>s[1]).sort(),[...x.inputs].sort()])
  for(const old of plans.values()){
    if(normalize(old.purpose)===normalize(plan.purpose)||normalize(old.purpose.split('｜')[0])===normalize(title))return 'DUPLICATE_PURPOSE'
    if(signature(old)===signature(plan))return 'DUPLICATE_PLAN'
  }
}
export function checkCandidate(d,existing,validId){
  if(!validate(d,validId))return 'INVALID_DEFINITION'
  return conflict(d,new Map(existing.map(p=>[p.name,p])))
}
export function readRecipes(validId,directory=local,issues=[]){
  const plans=new Map()
  for(const root of [directory]){
    let files
    try{if(!lstatSync(root).isDirectory())continue;files=readdirSync(root).filter(f=>f.endsWith('.json')).sort()}catch{continue}
    if(files.length>64){issues.push({code:'TOO_MANY_RECIPES'});continue}
    for(const file of files){
      const name=file.slice(0,-5),reject=code=>issues.push({name:validId(name)?name:'?',code})
      try{
        const path=join(root,file),stat=lstatSync(path)
        if(!stat.isFile()||stat.size>16384){reject('INVALID_FILE');continue}
        const plan=JSON.parse(readFileSync(path,'utf8'))
        if(!validate(plan,validId)||file!==plan.name+'.json'){reject('INVALID_DEFINITION');continue}
        const problem=plans.has(plan.name.toLowerCase())?'DUPLICATE_NAME':conflict(plan,plans)
        if(problem){reject(problem);continue}
        plans.set(plan.name.toLowerCase(),plan)
      }catch{reject('INVALID_JSON')}
    }
  }
  return [...plans.values()]
}
export function recipeCatalog({get,builtin,validId,directory,issues=[],plans}){
  const tools=[]
  for(const plan of plans??readRecipes(validId,directory,issues)){
    const reject=code=>issues.push({name:plan.name,code})
    const source=get(plan.source);if(!source){reject('SOURCE_UNAVAILABLE');continue}
    const steps=plan.steps.map(([id,tool,label])=>({id,tool,label,target:source.tools.find(x=>x.name===tool)}))
    if(!steps.every(x=>x.target?.risk==='read')){reject('UNAVAILABLE_STEP');continue}
    if(!compileFlow(plan,steps,validId)){reject('INVALID_FLOW');continue}
    const bili=source.id==='bili'
    if(bili&&(!builtin||!steps.every(({tool,target:t})=>t.auth==='required'&&
      ['bilibili','bili-author','bili-video'].includes(t.originService)&&t.originTool==='bilibili_'+tool))){reject('INVALID_BINDING');continue}
    if(!bili&&!steps.every(x=>x.target.auth==='none')){reject('UNSUPPORTED_AUTH');continue}
    if(steps.some(({target,flow})=>Object.entries(target.params).some(([key,p])=>p.required&&!Object.hasOwn(flow?.bind??{},key)&&!plan.inputs.includes(key)))){reject('MISSING_INPUT');continue}
    const params={}
    for(const key of plan.inputs){
      const uses=steps.filter(x=>!Object.hasOwn(x.flow?.bind??{},key)&&Object.hasOwn(x.target.params,key)),p=uses[0]?.target.params[key]
      if(!p||uses.some(x=>x.target.params[key].type!==p.type||JSON.stringify(x.target.params[key].enum)!==JSON.stringify(p.enum)))break
      params[key]={...p,required:uses.some(x=>x.target.params[key].required)}
      if(key==='max'&&bili)params[key].description=uses.map(x=>x.label).join('、')+'条数上限（1–20）'
    }
    if(Object.keys(params).length!==plan.inputs.length){reject('INCOMPATIBLE_INPUT');continue}
    tools.push({reuseSeconds:plan.reuseSeconds,replacedBy:plan.replacedBy,revision:plan.revision,name:plan.name,tags:plan.tags,purpose:plan.purpose,description:plan.purpose+plan.alternative,
      source,steps,params,risk:'read',auth:bili?'required':'none',returns:steps.map(x=>x.id+'：'+x.label).join('；')})
  }
  if(!tools.length)return
  const replacementTargets=new Set(tools.filter(t=>!t.replacedBy).map(t=>t.name))
  for(const t of tools)if(t.replacedBy&&!replacementTargets.has(t.replacedBy)){
    issues.push({name:t.name,code:'REPLACEMENT_UNAVAILABLE'});delete t.replacedBy
  }
  const version=createHash('sha256').update(JSON.stringify(tools.map(t=>[t.name,t.revision,t.reuseSeconds,t.replacedBy,t.description,t.tags,t.source.id,t.source.version,t.params,t.steps.map(x=>[x.id,x.tool,x.label,x.flow])]))).digest('hex').slice(0,24)
  return {id:'recipes',description:'组合查询：一次取多份相关结果，单项查询请用来源工具。',adapter:'recipe',enabled:true,version,tools}
}
export function expandRecipe(t,input){
  const steps=[]
  for(const {id,tool,target,flow} of t.steps){
    const args=Object.fromEntries(Object.entries(input.args??{}).filter(([k])=>!Object.hasOwn(flow?.bind??{},k)&&Object.hasOwn(target.params,k)))
    if(t.source.id==='bili'&&!Object.keys(flow?.bind??{}).length&&!validBiliInput(target.originTool,args))return {ok:false,failedStep:id,code:'INVALID_ARGUMENTS',reason:`${id}：`+(args.max!==undefined&&(!Number.isInteger(args.max)||args.max<1||args.max>20)?'max 必须为 1–20 的整数':args.uid!==undefined?'uid 必须为正整数':'请传有效 BV 号或 av 编号')}
    steps.push({id,tool,service:t.source.id,version:t.source.version,args,account:input.account,requestOnce:input.requestOnce})
  }
  return {ok:true,steps}
}
