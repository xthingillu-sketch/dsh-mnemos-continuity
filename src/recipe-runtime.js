import {createHash,randomUUID} from 'node:crypto'
import {lstatSync,mkdirSync,readFileSync,readdirSync,renameSync,unlinkSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {local} from './service-recipes.js'
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
const transient=new Set(['HTTP_FAILED','CONNECTION_FAILED','TIMEOUT','MCP_CLOSED'])
const scalar=x=>typeof x==='boolean'||Number.isSafeInteger(x)||typeof x==='string'&&/^[a-zA-Z0-9_-]{1,80}$/.test(x)
const folder=path=>{mkdirSync(path,{recursive:true,mode:0o700});if(!lstatSync(path).isDirectory())throw Error()}
function load(path){
  const st=lstatSync(path);if(!st.isFile()||st.size>16384)throw Error()
  const x=JSON.parse(readFileSync(path,'utf8'))
  if(!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(x.tool)||!x.errors||Array.isArray(x.errors)||typeof x.errors!=='object')throw Error()
  const out={tool:x.tool,errors:{}}
  for(const k of ['attempts','complete','partial','failed','elapsedMs','lastRun','reused','revision']){if(!Number.isSafeInteger(x[k])||x[k]<0)throw Error();out[k]=x[k]}
  for(const [k,v] of Object.entries(x.errors)){if(!/^[A-Z][A-Z_0-9]{1,48}$/.test(k)||!Number.isSafeInteger(v)||v<0)throw Error();out.errors[k]=v}
  return out
}
export function recipeRuntime(root=local,now=Date.now){
  const points=new Map(),dir=join(root,'.usage')
  function stats(tool){
    try{
      if(!lstatSync(root).isDirectory()||!lstatSync(dir).isDirectory())throw Error()
      const items=readdirSync(dir).filter(f=>/^[a-f0-9]{64}\.json$/.test(f)&&(!tool||f===hash(tool)+'.json')).map(f=>{
        const row=load(join(dir,f));if(hash(row.tool)+'.json'!==f)throw Error();return row
      });return {ok:true,items:items.sort((a,b)=>b.lastRun-a.lastRun||a.tool.localeCompare(b.tool))}
    }catch(e){return e.code==='ENOENT'?{ok:true,items:[]}:{ok:false,code:'STATS_UNAVAILABLE',reason:'统计文件不可读，未覆盖原数据'}}
  }
  function record(t,r,start){
    const path=join(dir,hash(t.name)+'.json'),lock=path+'.lock',tmp=path+'.'+randomUUID()+'.tmp'
    folder(root);folder(dir);writeFileSync(lock,'',{flag:'wx',mode:0o600})
    try{
      let row;try{row=load(path)}catch(e){if(e.code!=='ENOENT')throw e;row={tool:t.name,attempts:0,complete:0,partial:0,failed:0,reused:0,elapsedMs:0,errors:{}}}
      if(row.tool!==t.name)throw Error()
      row.attempts++;row[r.outcome]++;row.revision=t.revision;row.lastRun=now();row.elapsedMs+=Math.max(0,row.lastRun-start)
      row.reused+=r.steps.filter(x=>x.status==='reused').length
      for(const code of new Set(r.steps.filter(x=>x.status==='failed'||x.code==='DEPENDENCY_FAILED').map(x=>x.code))){
        if(/^[A-Z][A-Z_0-9]{1,48}$/.test(code))row.errors[code]=(row.errors[code]??0)+1
      }
      writeFileSync(tmp,JSON.stringify(row),{mode:0o600,flag:'wx'})
      try{renameSync(tmp,path)}catch(e){unlinkSync(tmp);throw e}
    }finally{unlinkSync(lock)}
  }
  function forget(id){clearTimeout(points.get(id)?.timer);points.delete(id)}
  async function execute(t,input,exec,version,revision,permitted,dispatch){
    const start=now(),session=exec?.agent?.session,sid=session?.id
    for(const [id,p] of points)if(p.expires<=start)forget(id)
    const key=hash([version,t.name,input.args??{},sid]),eligible=()=>t.reuseSeconds&&t.auth==='none'&&sid&&!input.requestOnce&&!exec.signal?.aborted&&permitted()
    let point
    if(input.checkpoint!==undefined){
      point=points.get(input.checkpoint)
      if(!point||point.session!==session||point.key!==key||point.revision!==revision||!eligible())return {ok:false,code:'CHECKPOINT_INVALID',reason:'恢复点无效：请核对会话、输入、版本、权限和有效期。未自动重跑。'}
      forget(input.checkpoint)
    }
    const result=await dispatch(point?.prefix)
    if(!result.steps||!result.outcome)return result
    if(!result.ok&&transient.has(result.code)&&eligible()&&session.id===sid&&exec.agent.session===session){
      const prefix=[]
      for(const row of result.steps){
        if(!['ok','reused'].includes(row.status)||!scalar(result.result[row.id]))break
        prefix.push({id:row.id,value:result.result[row.id],originService:row.originService,originTool:row.originTool})
      }
      const expires=point?.expires??start+t.reuseSeconds*1000
      if(prefix.length&&expires>now()){
        if(points.size>=32)forget(points.keys().next().value)
        const id=randomUUID(),timer=setTimeout(()=>forget(id),expires-now());timer.unref()
        points.set(id,{session,key,revision,prefix,expires,timer});result.checkpoint=id
      }
    }
    try{record(t,result,start)}catch{result.statsWarning='统计写入失败，执行结果不受影响'}
    return result
  }
  return {stats,execute,clear(){for(const id of points.keys())forget(id)}}
}
