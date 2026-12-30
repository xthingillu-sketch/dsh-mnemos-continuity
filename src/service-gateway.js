import {help} from './help.js'
import {recipeRuntime} from './recipe-runtime.js'
import {propose,history} from './recipe-review.js'
import {recipeCatalog,expandRecipe} from './service-recipes.js'
import {pipeline,diagnose,ServiceFault} from './service-pipeline.js'
import {nativeRows} from './native-identity.js'
import {createHash} from 'node:crypto'
import {directory} from './integration-directory.js'
import {publicProfile} from './account-profiles.js'
import {accountDecision,boundReference,hostRows,credentialMode} from './service-accounts.js'
import { hasSecret } from './secret-patterns.js'
import { callLocal } from './service-local.js'

const id = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/
const forbidden = new Set(['__proto__','constructor','prototype','authorization','password','token','apikey','api_key','cookie','secret'])
const sensitive = k => forbidden.has(k.toLowerCase()) || /(?:secret|password|token|cookie|authorization|api[_-]?key|private[_-]?key)$/i.test(k)
const validId = s => typeof s === 'string' && id.test(s) && !sensitive(s) && !hasSecret(s)
const obj = x => !!x && typeof x === 'object' && Object.getPrototypeOf(x) === Object.prototype
const keys = (x, names) => obj(x) && Object.keys(x).every(k => names.includes(k))
const text = (s,n=240) => typeof s === 'string' && s.trim() && s.length <= n && !hasSecret(s)
const fail = code => ({ok:false,code})
const actions = {stats:['service','tool'],propose:['service','args'],history:['service','tool'],integrations:[],list:[],search:['account','query','service','services'],inspect:['account','service'],import:['account','service','tools'],accounts:['service'],status:['service','account'],permissions:['service','account'],call:['checkpoint','requestOnce','account','service','tool','args','version']}
export const serviceParameters = {type:'object',additionalProperties:false,required:['action'],properties:{
  requestOnce:{type:'boolean',description:'仅 call/write/operate。已获委托且 nextAction=request_once、canRequestOnce=true 才可按原参数申请一次。'},
  action:{type:'string',enum:[...Object.keys(actions),'operate','pipeline','writes','write','repositories','help','discover','describe'],description:'help 查用法；discover/describe 查本机能力与契约；list/search 找外部能力，integrations 看接入清单；import 看参数，call 只读；写先查 writes。配方 status/propose/history/stats 见 gateway.flow。'},
  repo:{type:'string',description:'GitHub 先查 repositories，再填写获准仓库。'},service:{type:'string',description:'使用目录返回的服务标识。'},tool:{type:'string',description:'describe 或 call/write 的单个工具名或 operate 的固定操作名；import 用 tools。'},
  topic:{type:'string',description:'help：分类可配 query；精确条目或完整 mnemos_ 工具名直读 result.text，不传 query/offset。'},
  checkpoint:{type:'string',description:'仅 recipes.call：带原参数显式恢复，失效不会自动重跑。'},
  steps:{type:'array',description:'仅 pipeline：1–12 个只读步骤，id 唯一，首错停止。',items:{type:'object',required:['id','service','tool'],additionalProperties:false,properties:{
    id:{type:'string'},service:{type:'string'},tool:{type:'string'},account:{type:'string'},version:{type:'string'},requestOnce:{type:'boolean'},args:{type:'object',properties:{},additionalProperties:true}
  }}},
  account:{type:'string',description:'仅填 accounts 返回的引用，不传原始凭据。需账号的操作先核对引用、目标和权限。'},
  services:{type:'array',items:{type:'string'},description:'search 限定多个模块，与 service 互斥'},
  query:{type:'string',description:'help 按短词查手册，search 按用途查服务。'},tools:{type:'array',items:{type:'string'},description:'import 填所需工具名数组，省略会展开整个模块。'},
  args:{type:'object',additionalProperties:true,properties:{},description:'按 import / writes 的工具定义填业务参数；配方 propose 在此传提案。'},version:{type:'string',description:'可用目录返回的版本防止改派。'},offset:{type:'integer',description:'目录续页用 nextOffset。'},
}}

// Owner declarations only. No adapter path, package, URL or command comes from a call.
export const ollamaCatalog = {id:'ollama',version:'1',description:'本机模型清单、嵌入模型与运行状态（只读）',
  adapter:'http',origin:'http://127.0.0.1:11434',enabled:true,tools:[
    {name:'models',tags:['嵌入模型','模型清单'],description:'列出本地已安装模型',path:'/api/tags',returns:'模型名称及大小',params:{},risk:'read'},
    {name:'running',tags:['运行中'],description:'查看当前已加载模型',path:'/api/ps',returns:'运行中模型名称及大小',params:{},risk:'read'},
    {name:'version',description:'读取 Ollama 版本',path:'/api/version',returns:'版本号',params:{},risk:'read'},
  ]}

const fold = value => value.normalize('NFKC').trim().toLowerCase()
const labels = values => values===undefined || (Array.isArray(values) && values.length<=16 &&
  values.every(v=>text(v,64)) && new Set(values.map(fold)).size===values.length)

// Only tool-level evidence contributes to relevance. Scope is exact, never a ranking bonus.
function relevance(s,t,terms){
  const name=fold(t.name), aliases=(t.aliases??[]).map(fold), tags=(t.tags??[]).map(fold)
  const local=name.startsWith(fold(s.id)+'_')?name.slice(s.id.length+1):name
  const purpose=fold(t.purpose??t.description)
  let score=0
  for(const term of terms){
    if(term===name||term===local)score+=10
    else if(aliases.includes(term))score+=8
    else if(tags.includes(term))score+=6
    else if(purpose.includes(term))score+=4
    else if(local.includes(term)||aliases.some(a=>a.includes(term))||tags.some(a=>a.includes(term)))score+=2
    else return 0
  }
  // If one source already satisfies the whole query, rank that narrower operation first.
  if(s.adapter==='recipe'&&terms.length&&t.steps.some(x=>relevance(t.source,x.target,terms)>0))return 1
  return score
}

function findTools(input,registry,modules,describe,enabled,access){
  const {service,services,query,offset=0}=input
  if(service!==undefined&&services!==undefined)return fail('INVALID_SCOPE')
  const keys=service!==undefined?[service]:services
  let scope=[...registry.values()]
  if(keys!==undefined){
    if(!Array.isArray(keys)||!keys.length||keys.length>100||!keys.every(k=>text(k,64)))return fail('INVALID_SCOPE')
    scope=keys.map(k=>modules.get(fold(k)))
    if(scope.includes(undefined))return fail('UNKNOWN_SERVICE')
    if(new Set(scope).size!==scope.length)return fail('INVALID_SCOPE')
  }
  if(query===undefined ? keys===undefined : !text(query,128))return fail('INVALID_QUERY')
  const terms=query===undefined?[]:[...new Set(fold(query).split(/\s+/))]
  const matches=[]
  for(const s of scope){
    if(!enabled(s))continue
    const {description,...meta}=describe(s)
    for(const t of s.tools){
      if(s.adapter==='recipe'&&t.replacedBy)continue
      const score=terms.length?relevance(s,t,terms):0
      if(!terms.length||score)matches.push({...meta,...access(s,t),tool:t.name,auth:t.auth,description:t.description,score})
    }
  }
  matches.sort((a,b)=>b.score-a.score)
  return page(matches,offset)
}

function validateService(s) {
  if(s?.credentialType!==undefined&&(s.credential!=='host'||typeof s.credentialType!=='string'||!validId(s.credentialType)||s.credentialType.includes('---')||!/^[a-z][a-z0-9-]{0,29}$/.test(s.credentialType)))return false
  if(s?.credential!==undefined&&(s.credential!=='host'||s.adapter!=='plugin'||['bilibili','ollama'].includes(s.id)||!/^[a-z][a-z0-9-]{0,29}$/.test(s.id)))return false
  if (!obj(s) || !validId(s.id) || !text(s.version,40) || !text(s.description) || typeof s.enabled!=='boolean' ||
      !Array.isArray(s.tools) || !s.tools.length || s.tools.length>128 || new Set(s.tools.map(t=>t.name)).size!==s.tools.length) return false
  if (!['http','mcp','cli','plugin'].includes(s.adapter)) return false
  const extra = {http:['origin'],mcp:['origin','path'],cli:['executable','sha256'],plugin:['credential','credentialType']}
  if (!labels(s.aliases)||!keys(s,['aliases','id','version','description','enabled','tools','adapter',...extra[s.adapter]])) return false
  if (['http','mcp'].includes(s.adapter)) {
    if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(s.origin) || Number(s.origin.split(':').pop())>65535) return false
  }
  if (s.adapter==='mcp' && !validPath(s.path)) return false
  if (s.adapter==='cli' && (!text(s.executable,1024) || !/^[a-f0-9]{64}$/.test(s.sha256))) return false
  return s.tools.every(t=>{
    const fields = s.adapter==='http'?['path']:s.adapter==='cli'?['argv']:[]
    if(t.auth!==undefined&&(!['none','optional','required'].includes(t.auth)||(t.auth!=='none'&&s.adapter!=='plugin')))return false
    if(!labels(t.aliases)||!labels(t.tags)||!keys(t,['auth','aliases','tags','name','risk','description','params','returns',...fields]))return false
    if (!obj(t)||!validId(t.name)||!text(t.description)||!text(t.returns)||t.risk!=='read'||!obj(t.params)||Object.keys(t.params).length>16) return false
    if(s.adapter==='http' && !validPath(t.path)) return false
    if(s.adapter==='cli' && (!Array.isArray(t.argv)||t.argv.length>20||!t.argv.every(a=>text(a,128))||Object.keys(t.params).length)) return false
    return Object.entries(t.params).every(([k,p])=>validId(k)&&keys(p,['type','description','required','enum'])&&
      ['string','integer','boolean'].includes(p.type)&&text(p.description)&&typeof p.required==='boolean'&&
      (p.enum===undefined||(Array.isArray(p.enum)&&p.enum.length>0&&p.enum.length<=32&&p.enum.every(x=>scalar(x,p.type)))))
  })
}
const validPath = s => typeof s==='string' && /^\/(?!\/)[a-zA-Z0-9_./-]{0,180}$/.test(s) && !s.includes('..')
const scalar = (x,t) => t==='integer'?Number.isSafeInteger(x):t==='boolean'?typeof x==='boolean':text(x,512)
function argumentError(params,args){
  if(!obj(args))return '参数必须是对象'
  if(!keys(args,Object.keys(params)))return '含有工具未声明的参数'
  for(const [k,p] of Object.entries(params)){
    if(!Object.hasOwn(args,k)){if(p.required)return `缺少必填参数 ${k}`;continue}
    if(!scalar(args[k],p.type))return typeof args[k]==='string'&&p.type==='string'?`参数 ${k} 为空、过长或含敏感内容`:`参数 ${k} 应为 ${p.type}`
    if(p.enum&&!p.enum.includes(args[k]))return `参数 ${k} 不在允许的取值中`
  }
}
function page(items,offset) {
  const values=[]; let size=0
  for (const item of items.slice(offset,offset+20)) {
    size+=JSON.stringify(item).length
    if(size>12000)break
    values.push(structuredClone(item))
  }
  if(!values.length && items.length>offset) return fail('DESCRIPTION_TOO_LARGE')
  const next=offset+values.length
  return {ok:true,items:values,...(next<items.length?{nextOffset:next}:{})}
}

export function createServiceGateway({recipes=false,recipeDirectory,recipeClock,reviewRecipe,builtin,readToolsets,onToolsets=()=>{},toolsets=new Map(),profiles,views=[],onDirectory=()=>{},config={}, configured=async()=>false,approve=async()=>false,catalog=[],providers=new Map(),accountPolicies=new Map(),allowed=()=>true,audit=()=>{},timeoutMs=10000}={}) {
  const runtime=recipeRuntime(recipeDirectory,recipeClock)
  const registry=new Map(), modules=new Map(), busy=new Set(), health=new Map()
  accountPolicies=new Map(accountPolicies)
  try {
    const services=typeof catalog==='string'?JSON.parse(catalog):structuredClone(catalog)
    if(!Array.isArray(services)||services.length>100||JSON.stringify(services).length>524288)throw Error()
    for(const s of services){
      if(!validateService(s)||registry.has(s.id))throw Error()
      registry.set(s.id,s)
      if(s.credential==='host'){
        if(accountPolicies.has(s.id))throw Error()
        accountPolicies.set(s.id,()=>hostRows(config,s))
      }
      for(const t of s.tools)t.auth??=accountPolicies.has(s.id)?'optional':'none'
      for(const label of [s.id,...(s.aliases??[])]){
        if(modules.has(fold(label)))throw Error()
        modules.set(fold(label),s)
      }
    }
  } catch {return async()=>fail('INVALID_REGISTRY')}
  // Host-owned built-in. Dynamic manifests cannot replace or remove this provider.
  if(builtin){
    const s=structuredClone(builtin.service)
    if(!validateService(s)||s.id!=='bilibili'||builtin.platform!==s.id||!builtin.probe||s.tools.some(t=>t.auth!=='required'))return async()=>fail('INVALID_REGISTRY')
    registry.set(s.id,s)
    for(const label of [s.id,...(s.aliases??[])]){
      if(modules.has(fold(label)))return async()=>fail('INVALID_REGISTRY')
      modules.set(fold(label),s)
    }
    accountPolicies.set(s.id,()=>nativeRows(config,builtin).map(({ref,enabled})=>({ref,enabled,default:false,tools:s.tools.map(t=>t.name)})))
  }
  // Never project adapter settings, endpoints or stored values into the browser.
  onDirectory([...registry.values()].filter(s=>s.credentialType).map(s=>({
    id:s.id,type:s.credentialType,tools:s.tools.map(t=>t.name),enabled:s.enabled
  })))
  // Only trusted host code supplies views. A catalog cannot claim another provider.
  const parents=new Map()
  for(const {id,parent,tool,flag,description} of views){
    const source=registry.get(parent),t=source?.tools.find(x=>x.name===tool)
    if(!t||source.adapter!=='plugin'||source.credential||parents.has(parent)||!accountPolicies.has(parent)||
      !validId(id)||modules.has(fold(id))||!/^allow_[a-z_]+$/.test(flag))return async()=>fail('INVALID_REGISTRY')
    const view={id,description,tools:[t],adapter:'plugin',enabled:true,version:source.version}
    registry.set(id,view);modules.set(fold(id),view);parents.set(id,{source,flag})
  }
  const initial=toolsets;toolsets=new Map()
  if(builtin)toolsets.set(builtin.service.id,{...builtin,service:registry.get(builtin.service.id),controller:new AbortController()})
  let previous,disposed=false,bindings=[],scopes=new Map(),legacyModules=new Map()
  function refresh(){
    if(disposed)return
    let next
    try{next=readToolsets?readToolsets():initial;if(!(next instanceof Map))throw Error()}
    catch{next=new Map()}
    bindings=Array.isArray(next.bindings)?next.bindings:[]
    const signature=JSON.stringify([bindings,[...next].map(([id,row])=>[id,row.key,row.direct])])
    if(previous===signature)return
    previous=signature
    for(const [id,row] of toolsets){
      if(id===builtin?.service.id)continue
      if(next.get(id)?.key===row.key&&JSON.stringify(next.get(id).direct)===JSON.stringify(row.direct))continue
      toolsets.delete(id);registry.delete(id);modules.delete(fold(id));health.delete(id)
      if(row.platform)accountPolicies.delete(id)
      row.controller.abort()
    }
    for(const [id,row] of next){
      if(toolsets.has(id)||modules.has(fold(id))||accountPolicies.has(id))continue
      const candidate=structuredClone(row.service)
      if(id!==candidate.id||!validateService(candidate))continue
      registry.set(id,candidate);modules.set(fold(id),candidate)
      toolsets.set(id,{...row,service:candidate,controller:new AbortController()})
      if(row.platform)accountPolicies.set(id,()=>nativeRows(config,row).map(({ref,enabled})=>({
        ref,enabled,default:false,tools:candidate.tools.map(t=>t.name)
      })))
    }
    // One physical operation may belong to multiple business modules. Keep each scope distinct.
    scopes=new Map();legacyModules=new Map()
    for(const b of definitions().values()){
      for(const [alias,ref] of Object.entries(b.routes)){
        if(inherits(b,alias))continue
        if(!validId(alias)||typeof ref!=='string'||ref.split(':').length!==2)continue
        const [source,name]=ref.split(':'),s=registry.get(source)
        if(!s?.tools.some(t=>t.name===name))continue
        const key=(parents.get(source)?.source.id??source)+':'+name
        if(!scopes.has(key))scopes.set(key,new Map())
        scopes.get(key).set(b.id,{id:b.id,label:b.description,alias})
      }
    }
    onToolsets([...toolsets.values()].map(({key,service,platform,selectors,direct})=>({key,...(platform?{platform,...(selectors?{uids:selectors.map(x=>x.subject)}:{})}:{}),id:service.id,description:service.description,
      tools:service.tools.filter(t=>!direct?.includes(t.name)).map(({name,description,auth})=>{
        const links=[...(scopes.get(service.id+':'+name)?.values()??[])]
        if(links.length<=1){
          const moduleId=links[0]?.id??service.id
          if(!legacyModules.has(moduleId))legacyModules.set(moduleId,[])
          legacyModules.get(moduleId).push({id:key+':'+name,platform})
        }
        return {name,description,auth,...(links.length?{links,alias:links[0].alias,business:links[0].label}:{})}
      })})).filter(s=>s.tools.length))
  }
  refresh()
  const owner=s=>parents.get(s.id)?.source??s
  const grants=key=>Array.isArray(config.toolsetGrants)&&config.toolsetGrants.includes(key)
  const toolsetEnabled=s=>!toolsets.has(s.id)||config.externalModulesEnabled!==false
  function flag(key,fallback){
    if(grants('off:'+key))return false
    return grants('on:'+key)||fallback
  }
  // rc.29 grants are a compatibility baseline, never an override of an explicit off.
  function legacy(id,platform,account){
    if(platform){
      if(account)return grants('allow:'+id+':'+account)
      return grants('available:'+id)||Array.isArray(config.toolsetGrants)&&config.toolsetGrants.some(k=>typeof k==='string'&&k.startsWith('allow:'+id+':id-'))
    }
    return !account&&(grants('allow:'+id)||(grants(id.slice(0,id.lastIndexOf(':')))&&grants(id)&&Array.isArray(config.toolsetImports)&&config.toolsetImports.includes(id)))
  }
  function granted(provider,name,account,group,moduleOnly=false){
    const set=toolsets.get(provider);if(!set)return true
    const routes=scopes.get(provider+':'+name)
    if(!set.platform&&!moduleOnly&&set.direct?.includes(name))return true
    if(routes?.size>1&&!group)return false
    const moduleId=group??routes?.keys().next().value??provider
    if(group&&!routes?.has(group))return false
    const id=set.key+':'+name,base='tool:'+moduleId+':'+id
    const prior=ref=>(legacyModules.get(moduleId)??[]).some(x=>legacy(x.id,x.platform,ref))
    const old=ref=>!(routes?.size>1)&&legacy(id,set.platform,ref)
    if(!flag('module:'+moduleId,prior()))return false
    if(!moduleOnly&&!flag(base,old()))return false
    if(!set.platform)return !moduleOnly
    return nativeRows(config,set).some(x=>x.ref===account&&x.enabled)&&
      flag('module:'+moduleId+':'+account,prior(account))&&(moduleOnly||flag(base+':'+account,old(account)))
  }
  const enabled=s=>{
    const link=parents.get(s.id)
    return toolsetEnabled(owner(s))&&(!link||link.source.id===builtin?.service.id||config[link.flag]===true)&&owner(s).enabled&&allowed(owner(s).id)===true
  }
  const describe=s=>({service:s.id,version:s.version,description:s.description,adapter:toolsets.get(s.id)?.kind??(toolsets.has(s.id)?'stdio':s.adapter),count:s.tools.length,
    status:!enabled(s)?'disabled':s.adapter==='plugin'&&!toolsets.has(owner(s).id)&&!providers.has(owner(s).id)?'unavailable':health.get(s.id)||'unchecked'})
  // A business name is a projection, never a separate dispatch or permission owner.
  function inherits(b,name){return b.inherit===true||Array.isArray(b.inherit)&&b.inherit.includes(name)}
  function definitions(){
    const valid=new Map(),seen=new Set()
    for(const b of bindings){
      if(!validId(b?.id))continue
      const id=fold(b.id)
      if(seen.has(id)){valid.delete(id);continue}
      seen.add(id)
      if(modules.has(id)||!keys(b,['id','description','routes','inherit'])||!text(b.description)||!obj(b.routes)||Object.keys(b.routes).length>128)continue
      const list=b.inherit
      if(list!==undefined&&list!==true&&(!Array.isArray(list)||!list.length||new Set(list).size!==list.length||list.some(k=>!validId(k)||!Object.hasOwn(b.routes,k))))continue
      valid.set(id,b)
    }
    return valid
  }
  function mappings(){
    const groups=new Map(),definitionsById=definitions()
    // Resolve only declared routes. Never assign a hidden view its own permission namespace.
    function resolve(b,name,visited=new Set()){
      if(visited.has(b.id)||!validId(name)||!Object.hasOwn(b.routes,name))return
      visited.add(b.id)
      const ref=b.routes[name],inherit=inherits(b,name)
      if(typeof ref!=='string'||ref.split(':').length!==2||!allowed(b.id)||!allowed(b.id,name))return
      const [source,original]=ref.split(':'),s=registry.get(source)
      if(!s){
        const parent=definitionsById.get(fold(source))
        if(inherit&&parent?.id===source)return resolve(parent,original,visited)
        return
      }
      if(!enabled(s))return
      const t=s.tools.find(x=>x.name===original);if(!t)return
      const links=scopes.get(owner(s).id+':'+original)
      const link=inherit&&links?.size===1?links.values().next().value:undefined
      return {...t,originService:source,originTool:original,authority:inherit?link?.id:b.id,authorityAlias:inherit?link?.alias:name}
    }
    for(const b of definitionsById.values()){
      const tools=[]
      for(const name of Object.keys(b.routes)){
        const route=resolve(b,name);if(route)tools.push({...route,name})
      }
      const version=createHash('sha256').update(JSON.stringify(tools.map(t=>[t.name,t.authority,t.authorityAlias,t.originService,t.originTool,toolsets.get(owner(registry.get(t.originService)).id)?.key??registry.get(t.originService).version]))).digest('hex').slice(0,24)
      if(tools.length&&tools.length<=128&&allowed(b.id)&&config.externalModulesEnabled!==false)groups.set(fold(b.id),{id:b.id,description:b.description,version,enabled:true,adapter:'mapped',tools})
    }
    return groups
  }
  function toolPermitted(policy,name,account,group){
    const provider=policy.id
    if(!granted(provider,name,account,group)||allowed(provider,name)!==true)return false
    return provider!=='bilibili'||!!builtin||!/^bilibili_user_(favorites|followings|followers)$/.test(name)||config['allow_bilibili_'+name]===true
  }
  // Discovery reports policy only. Never authorize, launch a provider or probe a login here.
  function accessFor(service,t,input,exec){
    if(service.adapter==='recipe')return recipeAccess(t,input,exec)
    const gated={access:'authorization_required'}
    try{
      const mapped=service.adapter==='mapped'
      const s=mapped?registry.get(t.originService):service
      if(!s||!enabled(s))return gated
      const policy=owner(s),name=mapped?t.originTool:t.name,group=mapped?t.authority:undefined
      const session=exec?.agent?.session?.id,route=toolsets.get(policy.id)
      if(!session||policy.adapter==='plugin'&&!route&&!providers.has(policy.id))return gated
      const permitted=ref=>toolPermitted(policy,name,ref,group)
      if(t.auth==='none')return permitted(undefined)?{access:'direct'}:{...gated,canRequestOnce:false,nextAction:'stop'}
      const canUse=ref=>{
        const result=accountDecision(accountPolicies,policy,session,'call',ref,name)
        return result.ok&&(t.auth!=='required'||result.account)&&permitted(result.account)&&credentialMode(config,policy,result.account,name)==='allow'
      }
      if(input.account!==undefined)return canUse(input.account)?{access:'direct'}:gated
      if(!route?.platform&&canUse(undefined))return {access:'direct'}
      const options=accountDecision(accountPolicies,policy,session,'accounts')
      const available=options.ok&&options.items.some(row=>row.state==='configured'&&canUse(row.ref))
      return {access:available?'direct':'authorization_required',requiresAccount:true}
    }catch{return gated}
  }
  async function mapped(s,input,exec){
    const {service,action,tool,account,tools,offset=0}=input
    if(action==='inspect'||action==='import'){
      if(tools!==undefined&&(!Array.isArray(tools)||!tools.length||new Set(tools).size!==tools.length||tools.some(k=>!s.tools.some(t=>t.name===k))))return fail('INVALID_SELECTION')
      return {...page(s.tools.filter(t=>!tools||tools.includes(t.name)).map(t=>({...accessFor(s,t,input,exec),tool:t.name,description:t.description,risk:t.risk,auth:t.auth,originService:t.originService,originTool:t.originTool,...(action==='import'?{params:t.params,returns:t.returns}:{})})),offset),service,version:s.version}
    }
    if(action==='call'){
      const t=s.tools.find(x=>x.name===tool);if(!t)return fail('UNKNOWN_TOOL')
      if(input.version!==undefined&&input.version!==s.version)return fail('VERSION_MISMATCH')
      const {originService,originTool}=t
      const result=await execute({...input,service:originService,tool:originTool,version:undefined},exec,{group:t.authority,alias:t.authorityAlias,view:service,viewAlias:tool,revision:previous})
      return {...result,service,tool,version:s.version,originService,originTool}
    }
    if(!exec?.agent?.session?.id)return fail('NO_SESSION')
    const rows=[]
    const snapshot=previous
    const sources=new Map()
    for(const t of s.tools){
      const key=JSON.stringify([t.originService,action==='permissions'?t.authority:null])
      if(!sources.has(key))sources.set(key,[])
      sources.get(key).push(t)
    }
    for(const entries of sources.values()){
      const {originService:source,authority}=entries[0]
      let cursor=0
      do{
        const r=await execute({...input,service:source,offset:cursor},exec,{group:authority,revision:snapshot})
        if(snapshot!==previous)return fail('VERSION_MISMATCH')
        if(!r.ok)break
        for(const item of r.items){
          if(action!=='permissions'){
            const provider=owner(registry.get(source)).id
            if(provider===builtin?.service.id&&rows.some(r=>r.originService===provider&&r.ref===item.ref))continue
            rows.push({...item,originService:provider===builtin?.service.id?provider:source})
          }
          else for(const t of entries.filter(t=>t.originService===source&&t.originTool===item.tool))rows.push({...item,tool:t.name,originService:source})
        }
        cursor=r.nextOffset
      }while(cursor!==undefined)
    }
    return {...page(rows,offset),service}
  }
  function recipeAccess(t,input,exec){
    const access=account=>t.steps.every(x=>accessFor(t.source,x.target,{account},exec).access==='direct')
    const direct=t.auth==='required'&&input.account===undefined?nativeRows(config,toolsets.get('bilibili')).some(x=>x.enabled&&access(x.ref)):access(input.account)
    return {access:direct?'direct':'authorization_required',...(t.auth==='required'?{requiresAccount:true}:{})}
  }
  async function recipeRequest(s,input,exec){
    const {action,tools,tool,account,offset=0}=input,meta={service:s.id,version:s.version}
    if(action==='accounts'||action==='status'){
      if(!s.tools.some(x=>x.auth==='required'))return {...meta,ok:true,items:[]}
      return {...await execute({...input,service:'bili'},exec),...meta}
    }
    if(action==='permissions')return {...meta,...page(s.tools.filter(t=>(t.auth==='none'||account!==undefined)&&recipeAccess(t,input,exec).access==='direct').map(t=>({tool:t.name,risk:t.risk})),offset)}
    if(action==='inspect'||action==='import'){
      if(tools!==undefined&&(!Array.isArray(tools)||!tools.length||new Set(tools).size!==tools.length||tools.some(k=>!s.tools.some(t=>t.name===k))))return fail('INVALID_SELECTION')
      return {...meta,...page(s.tools.filter(t=>!tools||tools.includes(t.name)).map(t=>({tool:t.name,description:t.description,...(t.replacedBy?{replacedBy:t.replacedBy}:{}),...(t.reuseSeconds?{reuseSeconds:t.reuseSeconds}:{}),risk:t.risk,auth:t.auth,...recipeAccess(t,input,exec),
        ...(action==='import'?{params:t.params,returns:t.returns,steps:t.steps.map(({id,label,tool,target,flow})=>({id,label,...(flow?{optional:flow.optional,dependsOn:flow.dependsOn,bind:flow.bind}:{}),service:t.source.id,tool,...accessFor(t.source,target,input,exec)}))}:{})})),offset)}
    }
    const t=s.tools.find(t=>t.name===tool);if(!t)return fail('UNKNOWN_TOOL')
    if(input.version!==undefined&&input.version!==s.version)return fail('VERSION_MISMATCH')
    if(t.replacedBy)return {ok:false,code:'RECIPE_REPLACED',reason:`已由 ${t.replacedBy} 替代，请核对用法后另行调用`}
    if(t.auth==='required'&&!account)return fail('ACCOUNT_REQUIRED')
    if(t.auth==='none'&&account!==undefined)return fail('ACCOUNT_NOT_APPLICABLE')
    const reason=argumentError(t.params,input.args===undefined?{}:input.args)
    if(reason)return {...fail('INVALID_ARGUMENTS'),reason}
    const plan=expandRecipe(t,input);if(!plan.ok)return plan
    const live=()=>!disposed&&enabled(s)&&t.steps.every(x=>accessFor(t.source,x.target,input,exec).access==='direct')
    const r=await runtime.execute(t,input,exec,s.version,previous,live,prefix=>
      gateway({action:'pipeline',steps:plan.steps},exec,t.steps.map(s=>s.flow),prefix))
    return {...r,...meta,tool}
  }
  function discovery(result,input,all){
    if(!result.ok||result.items.length)return result
    const hint=(nextAction,reason)=>({...result,nextAction,reason})
    if(input.offset>0)return hint('end_page','已无更多结果，停止翻页')
    if(config.externalModulesEnabled===false)return hint('stop','外部模块总开关已关闭，停止查询。仅查使用说明仍可用 help')
    if(!all.some(enabled))return hint('stop_search','当前通用目录没有可见服务。停止换词搜索；不代表外部数据不存在。需要接入时查 help 的 gateway.integration')
    if(input.service||input.services)return hint('refine_query','指定范围没有匹配项，检查范围和关键词；不代表整个目录为空')
    return hint('refine_query','有可见服务，但当前关键词未命中。减少关键词或用 list 查看目录')
  }
  async function execute(input,exec,mapping) {
    if(disposed)return fail('DISABLED')
    refresh()
    if(!obj(input)||typeof input.action!=='string'||!Object.hasOwn(actions,input.action))return fail('INVALID_ACTION')
    const {action,service,tool,tools,offset=0,version}=input
    if(!keys(input,['action',...actions[action],...(action==='call'?[]:['offset'])])||!Number.isSafeInteger(offset)||offset<0)return fail('INVALID_INPUT')
    if(mapping&&mapping.revision!==previous)return fail('VERSION_MISMATCH')
    const groups=mappings(),all=[...registry.values(),...groups.values()]
    const issues=[]
    const library=recipes&&config.externalModulesEnabled!==false&&!modules.has('recipes')&&!groups.has('recipes')
    const recipeOptions={get:id=>groups.get(fold(id))?.id===id?groups.get(fold(id)):registry.get(id),issues,builtin,validId,directory:recipeDirectory}
    if(action==='stats'||action==='propose'||action==='history'){
      if(!library||service!=='recipes'||!allowed('recipes'))return fail('DISABLED')
      if(!exec?.agent?.session?.id)return fail('NO_SESSION')
      if(action==='stats'){
        if(tool!==undefined&&!validId(tool))return fail('INVALID_INPUT')
        const r=runtime.stats(tool);return r.ok?{...page(r.items,offset),service}:r
      }
      if(action==='history'){
        if(!validId(tool)||!/^[a-z][a-z0-9_-]{0,62}$/.test(tool))return fail('INVALID_INPUT')
        const h=history(tool,recipeDirectory);return h.ok?{...page(h.items,offset),service,tool}:h
      }
      const revision=previous
      return propose(input.args,exec,recipeOptions,reviewRecipe,argumentError,()=>{refresh();return !disposed&&previous===revision&&config.externalModulesEnabled!==false&&allowed('recipes')})
    }
    const named=library?recipeCatalog(recipeOptions):undefined
    if(named&&enabled(named)){all.push(named);groups.set('recipes',named)}
    if(recipes&&service==='recipes'&&action==='status'&&input.account===undefined&&!registry.has('recipes')&&(!groups.has('recipes')||groups.get('recipes')===named)&&!modules.has('recipes')&&config.externalModulesEnabled!==false)return {...page(issues,offset),service}
    if(action==='integrations'){
      if(config.externalModulesEnabled===false)return page([],offset)
      try{
        const cards=directory(config.integrationCards)
        if(cards.some(x=>modules.has(fold(x.id))||groups.has(fold(x.id))))return fail('INVALID_DIRECTORY')
        return page(cards,offset)
      }catch{return fail('INVALID_DIRECTORY')}
    }
    if(action==='list')return discovery(page(all.filter(enabled).map(describe),offset),input,all)
    if(action==='search')return discovery(findTools(input,new Map(all.map(s=>[s.id,s])),new Map([...modules,...groups]),describe,enabled,(s,t)=>accessFor(s,t,input,exec)),input,all)
    const group=typeof service==='string'?groups.get(fold(service)):undefined
    if(input.checkpoint!==undefined&&(!named||group!==named||service!=='recipes'||typeof input.checkpoint!=='string'))return fail('INVALID_INPUT')
    if(group&&group===named&&service===group.id)return recipeRequest(group,input,exec)
    if(group&&service===group.id)return mapped(group,input,exec)
    const s=registry.get(service)
    if(!s)return fail('UNKNOWN_SERVICE')
    if(!enabled(s))return fail('DISABLED')
    const policy=owner(s),providerId=policy.id
    const bili=providerId==='bilibili'&&s.adapter==='plugin'&&providerId!==builtin?.service.id
    const expected=bili&&/^[1-9][0-9]{0,16}$/.test(config.biliExpectedUid??'')?config.biliExpectedUid:undefined
    const native=toolsets.get(providerId)?.platform
    const rows=nativeRows(config,toolsets.get(providerId))
    const refs=rows.map(x=>x.ref)
    const chosen=input.account
    const principal=rows.find(x=>x.ref===chosen)
    const toolEnabled=name=>toolPermitted(policy,name,chosen,mapping?.group)
    const sessionId=exec?.agent?.session?.id
    const account=input.account
    const mode=(ref,name)=>credentialMode(config,policy,ref,name)
    const reference=ref=>boundReference(config,s,ref)
    const present=async ref=>{try{return await configured(reference(ref))===true}catch{return false}}
    if(['accounts','status','permissions'].includes(action)){
      if(action==='permissions'&&toolsets.has(providerId)){
        if(!sessionId)return fail('NO_SESSION')
        if(native&&!chosen)return fail('ACCOUNT_REQUIRED')
        if(native&&!refs.includes(chosen))return fail('ACCOUNT_UNAVAILABLE')
        if(!native&&account!==undefined)return fail('ACCOUNT_NOT_APPLICABLE')
        return {...page(s.tools.filter(t=>toolEnabled(t.name)).map(t=>({tool:t.name,risk:t.risk})),offset),service}
      }
      const result=accountDecision(accountPolicies,policy,sessionId,action,account)
      if(result.ok&&action==='permissions'){
        if(s.credential==='host'&&!await present(result.account))return fail('ACCOUNT_UNAVAILABLE')
        result.items=result.items.filter(row=>s.tools.some(t=>t.name===row.tool)&&toolEnabled(row.tool)&&mode(result.account,row.tool)==='allow')
      }else if(result.ok){
        for(const row of result.items){
          if(native){const x=rows.find(v=>v.ref===row.ref);if(x)Object.assign(row,{platform:native,expectedSubject:x.uid,displayName:x.name})}
          if(profiles&&s.credential==='host'&&row.state==='configured'){
            try{const saved=profiles.get(reference(row.ref));if(saved)row.profile=publicProfile(saved)}catch{}
          }
          if(s.credential!=='host'&&config.credentialRules?.includes(providerId+':'+row.ref+':off'))row.state='revoked'
          else if(s.credential==='host'&&row.state==='configured'&&!await present(row.ref))row.state='unconfigured'
          if(bili&&row.state==='configured'&&row.ref==='bili-primary'){
            if(expected)row.expectedSubject=expected
            try{const saved=profiles?.get('bilibili:bili-primary');if(saved)row.profile=publicProfile(saved)}catch{}
          }
        }
      }
      return result.ok?{...page(result.items,offset),service:s.id}:result
    }
    if(action==='inspect'||action==='import'){
      if(tools!==undefined&&(!Array.isArray(tools)||!tools.length||tools.length>128||new Set(tools).size!==tools.length||tools.some(k=>!s.tools.some(t=>t.name===k))))return fail('INVALID_SELECTION')
      const items=s.tools.filter(t=>!tools||tools.includes(t.name)).map(t=>({...accessFor(s,t,input,exec),tool:t.name,description:t.description,risk:t.risk,auth:t.auth,
        ...(action==='import'?{params:t.params,returns:t.returns}:{})}))
      return {...page(items,offset),service:s.id,version:s.version}
    }
    if(!exec?.agent?.session?.id)return fail('NO_SESSION')
    if(version!==undefined&&version!==s.version)return fail('VERSION_MISMATCH')
    const t=s.tools.find(x=>x.name===tool)
    if(!t)return fail('UNKNOWN_TOOL')
    if(native&&!chosen)return fail('ACCOUNT_REQUIRED')
    if(native&&!principal)return fail('ACCOUNT_UNAVAILABLE')
    if(native&&!principal.enabled)return fail('ACCOUNT_REVOKED')
    const route=toolsets.get(providerId)
    const session=exec.agent.session,revision=previous
    const snapshot=()=>JSON.stringify([config.nativeIdentities,config.toolsetGrants,config.toolsetImports,config.externalModulesEnabled])
    const eligible=()=>native&&route.probe===true&&t.risk==='read'&&enabled(s)&&allowed(providerId,tool)===true&&
      granted(providerId,tool,chosen,mapping?.group,true)
    const once=native&&!toolEnabled(tool)&&eligible()
    const baseline=once?snapshot():undefined
    let confirmed=false
    const permitted=()=>{
      if(route||mapping)refresh()
      if(native&&!nativeRows(config,route).some(x=>x.ref===chosen&&x.uid===principal.uid&&x.enabled))return false
      if(mapping&&(mapping.revision!==previous||config.externalModulesEnabled===false||(mapping.group&&(!allowed(mapping.group)||!allowed(mapping.group,mapping.alias)))||!mappings().get(fold(mapping.view))?.tools.some(x=>x.name===mapping.viewAlias&&x.authority===mapping.group&&x.originService===service&&x.originTool===tool)))return false
      return !disposed&&route===toolsets.get(providerId)&&enabled(s)&&
        (once?confirmed&&revision===previous&&session===exec.agent.session&&session.id===sessionId&&snapshot()===baseline&&eligible():toolEnabled(tool))
    }
    if(!once&&!permitted())return fail('PERMISSION_DENIED')
    const rawArgs=input.args===undefined?{}:input.args
    const reason=argumentError(t.params,rawArgs)
    if(reason)return {...fail('INVALID_ARGUMENTS'),reason}
    const args=structuredClone(rawArgs)
    const plain=t.auth==='none'
    if(plain&&account!==undefined)return fail('ACCOUNT_NOT_APPLICABLE')
    const decide=()=>plain?{ok:true}:accountDecision(accountPolicies,policy,sessionId,'call',account,tool)
    const access=decide()
    const identity=plain?undefined:{provider:providerId,requirement:t.auth,authentication:'unknown'}
    if(access.account)identity.selectedAccount=access.account
    if(native)Object.assign(identity,{expectedSubject:principal.uid,displayName:principal.name})
    if(expected&&access.account==='bili-primary')identity.expectedSubject=expected
    const options=()=>{
      const directory=accountDecision(accountPolicies,policy,sessionId,'accounts')
      if(directory.ok)identity.accountOptions=directory.items.filter(x=>x.state==='configured'&&
        mode(x.ref,tool)!=='deny'&&accountDecision(accountPolicies,policy,sessionId,'call',x.ref,tool).ok).map(x=>x.ref)
    }
    const reject=code=>identity?{ok:false,code,identity}:fail(code)
    if(!access.ok){if(access.code==='ACCOUNT_REQUIRED')options();return reject(access.code)}
    if(t.auth==='required'&&!access.account)return reject('ACCOUNT_REQUIRED')
    const selected=!plain&&s.credential==='host'?reference(access.account):undefined
    if(input.requestOnce!==undefined&&typeof input.requestOnce!=='boolean')return reject('INVALID_INPUT')
    const initial=mode(access.account,tool)
    if(initial==='deny')return reject('PERMISSION_DENIED')
    if((once||initial==='ask')&&input.requestOnce!==true)return reject('APPROVAL_REQUIRED')
    if(selected&&!await present(access.account))return reject('ACCOUNT_UNAVAILABLE')
    if(once||initial==='ask'){
      let answer
      const module=mapping?.group??scopes.get(providerId+':'+tool)?.keys().next().value??providerId
      const scope={module,alias:mapping?.alias??tool,uid:principal?.uid,name:principal?.name,args:structuredClone(args)}
      try{answer=await approve(exec,service,access.account,tool,scope)}catch{}
      if(answer!=='allowed-once')return reject('APPROVAL_DENIED')
      confirmed=true
      if(exec.agent.session!==session||session.id!==sessionId||!permitted())return reject('PERMISSION_DENIED')
    }
    if(exec.signal?.aborted)return reject('CANCELED')
    if(busy.has(providerId)||busy.size>=4)return reject('BUSY')
    const started=Date.now(), deadline=AbortSignal.timeout(timeoutMs)
    const signal=AbortSignal.any([deadline,exec.signal,route?.controller.signal].filter(Boolean))
    const meta={service,tool,version:s.version,source:'external',...(identity?{identity}:{})}
    busy.add(providerId)
    let code='FAILED', stop
    try {
      const aborted=new Promise((_,reject)=>{stop=()=>reject(Error());signal.addEventListener('abort',stop,{once:true})})
      const pending=Promise.resolve().then(async()=>{
        signal.throwIfAborted()
        if(!permitted())throw new ServiceFault('PERMISSION_DENIED')
        if(s.adapter!=='plugin')return callLocal(s,t,args,signal)
        const provider=route?.run??providers.get(providerId)
        if(!provider)throw new ServiceFault('SOURCE_UNAVAILABLE')
        const check=()=>{
          signal.throwIfAborted()
          if(exec.agent.session.id!==sessionId||mode(access.account,tool)!==initial)throw Error()
          if(!permitted())throw new ServiceFault('PERMISSION_DENIED')
          const latest=decide()
          if(bili&&(config.biliExpectedUid||undefined)!==expected)throw Error()
          if(!latest.ok||latest.account!==access.account)throw Error()
          if(selected&&reference(latest.account)!==selected)throw Error()
        }
        if(selected&&!await present(access.account))throw Error()
        check()
        const ctx={signal,sessionId,check,...(access.account?{account:access.account}:{}),...(selected?{credentialRef:selected}:{})}
        if(native){
          ctx.expectedSubject=principal.uid;ctx.selector=principal.selector
          ctx.verifyPrincipal=error=>{
            check();if(error){code=error;throw Error()}
            Object.assign(identity,{authentication:'authenticated',actualAccount:chosen,subject:principal.uid,verifiedAt:Date.now(),basis:'verified'})
          }
          if(route.probe)return provider(tool,structuredClone(args),ctx)
        }
        const fixed=profiles&&selected&&typeof provider.credentialVersion==='function'&&typeof provider.runBound==='function'
        const key=fixed?selected:undefined
        const version=()=>provider.credentialVersion(selected)
        const generation=fixed?version():undefined
        const pinned=()=>{check();if(fixed&&(!generation||version()!==generation))throw Error()}
        const prior=fixed?profiles.get(key):undefined
        const reusable=prior&&!prior.stale&&prior.generation===generation
        async function dispatchProfile(record,basis,dispatch){
          pinned()
          Object.assign(identity,{subject:record.subject,displayName:record.displayName,verifiedAt:record.verifiedAt,basis})
          const verify=()=>{pinned();const now=profiles.get(key);if(!now||now.stale||now.generation!==generation||now.subject!==record.subject)throw Error()}
          verify()
          try{
            const value=await dispatch(tool,structuredClone(args),{...ctx,check:verify,expectedSubject:record.subject,expectedVersion:generation})
            verify();identity.authentication='authenticated';identity.actualAccount=access.account;return value
          }catch(err){
            if(['AUTH_REJECTED','ACCOUNT_MISMATCH'].includes(err?.code)){
              code=err.code;identity.authentication='unknown';delete identity.actualAccount
              await profiles.invalidate(key,generation)
            }
            throw err
          }
        }
        if(reusable)return dispatchProfile(prior,'binding',provider.runBound.bind(provider))
        // Only a trusted adapter can bind the verified principal to this single dispatch.
        // Neither tool arguments nor external response fields establish identity.
        if(!plain&&typeof provider.prepareIdentity==='function'){
          const bound=await provider.prepareIdentity(tool,{...ctx})
          if(native){
            if(bound?.error){code=bound.error;throw Error()}
            if(bound?.subject!==principal.uid){code='ACCOUNT_MISMATCH';throw Error()}
            if(bound.authentication==='mismatch'){code='ACCOUNT_MISMATCH';throw Error()}
            identity.subject=bound.subject;identity.verifiedAt=Date.now();identity.basis='verified'
          }
          check()
          if(bili&&bound?.authentication==='authenticated'){
            const slot='bilibili:bili-primary',prior=profiles?.get(slot)
            if(!profiles||access.account!=='bili-primary'||typeof bound.run!=='function'||typeof bound.subject!=='string'||!/^[1-9][0-9]{0,16}$/.test(bound.subject)){code='IDENTITY_UNVERIFIED';throw Error()}
            if(bound.account!==access.account||(expected&&expected!==bound.subject)||(prior&&prior.subject!==bound.subject)){
              code='ACCOUNT_MISMATCH';if(prior&&!prior.stale)await profiles.invalidate(slot,'client');throw Error()
            }
            const record=prior&&!prior.stale?prior:await profiles.save(slot,{subject:bound.subject,displayName:bound.displayName,generation:'client'},check)
            check();Object.assign(identity,{subject:record.subject,displayName:record.displayName,verifiedAt:record.verifiedAt,basis:'verified'})
          }
          if(fixed&&bound?.authentication==='authenticated'){
            if(bound.account!==access.account||prior&&prior.subject!==bound.subject){
              code='ACCOUNT_MISMATCH'
              if(prior)await profiles.invalidate(key,prior.generation)
              throw Error()
            }
            if(typeof bound.run!=='function'||!bound.subject){code='IDENTITY_UNVERIFIED';throw Error()}
            pinned()
            const saved=await profiles.save(key,{subject:bound.subject,displayName:bound.displayName,generation},pinned)
            return dispatchProfile(saved,'verified',bound.run.bind(bound))
          }
          if(bound?.authentication==='anonymous'||bound?.authentication==='login_required'){
            identity.authentication='anonymous';options()
            if(bound.authentication==='login_required'||account!==undefined||t.auth==='required'){code='LOGIN_REQUIRED';throw Error()}
          }else if(bound?.authentication==='authenticated'){
            if(!access.account||bound.account!==access.account){code='ACCOUNT_MISMATCH';throw Error()}
            identity.authentication='authenticated';identity.actualAccount=access.account
          }else{code='IDENTITY_UNVERIFIED';throw Error()}
          if(typeof bound.run!=='function'){code='IDENTITY_UNVERIFIED';throw Error()}
          const dispatch=bound.run.bind(bound)
          if(selected&&!await present(access.account))throw Error()
          check()
          return dispatch(tool,structuredClone(args),identity.authentication==='anonymous'?{signal,sessionId,check}:ctx)
        }
        if(t.auth==='required'){code='IDENTITY_UNVERIFIED';throw Error()}
        return provider(tool,structuredClone(args),ctx)
      }).finally(()=>busy.delete(providerId))
      const value=await Promise.race([pending,aborted])
      if((route||mapping)&&!permitted())throw new ServiceFault('PERMISSION_DENIED')
      signal.throwIfAborted()
      const raw=JSON.stringify(value,(k,v)=>{
        if (['__proto__','constructor','prototype'].includes(k)) return undefined
        return sensitive(k)?'[redacted]':v
      })
      if(!raw||raw.length>12000){code='RESULT_TOO_LARGE';return {...fail(code),...meta}}
      if(hasSecret(raw)){code='SENSITIVE_RESULT';return {...fail(code),...meta}}
      code='OK';health.set(service,'last-ok')
      return {ok:true,...meta,result:JSON.parse(raw)}
    } catch(error) {
      if(code==='FAILED'&&error instanceof ServiceFault)code=error.code
      if(native){identity.authentication='unknown';delete identity.actualAccount;delete identity.subject;delete identity.verifiedAt;delete identity.basis}
      code=exec.signal?.aborted?'CANCELED':deadline.aborted?'TIMEOUT':code
      if(route===toolsets.get(providerId))health.set(service,'last-failed')
      return {...fail(code),...meta}
    } finally {
      if(stop)signal.removeEventListener('abort',stop)
      try {audit({service,tool,...(mapping?{module:mapping.view,alias:mapping.viewAlias,authority:mapping.group}:{}),version:s.version,source:'external',auth:t.auth,authentication:identity?.authentication,code,elapsedMs:Date.now()-started})}catch{}
    }
  }
  async function gateway(input,exec,flows,prefix){
    if(obj(input)&&input.action==='help')return help(input)
    try{
      if(obj(input)&&input.action==='pipeline'){
        refresh();const pinned=previous
        return await pipeline(input,exec,(step,context)=>{
          refresh();if(previous!==pinned)return fail('VERSION_MISMATCH')
          if(fold(step.service)==='recipes')return fail('NESTED_PIPELINE')
          return gateway(step,context)
        },validId,flows,prefix)
      }
      return diagnose(await execute(input,exec))
    }catch{return diagnose(fail('FAILED'))}
  }
  gateway.refresh=refresh
  gateway.dispose=()=>{disposed=true;runtime.clear();for(const row of toolsets.values())row.controller.abort()}
  return gateway
}
