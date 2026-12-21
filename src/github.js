import {execFile} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {hasSecret} from './secret-patterns.js'
const fail=code=>({ok:false,code})
const id=x=>Number.isSafeInteger(x)&&x>0
const name=x=>typeof x==='string'&&!hasSecret(x)&&/^[a-z0-9-]{1,39}\/[a-z0-9_.-]{1,100}$/i.test(x)&&!['.','..'].includes(x.split('/')[1])
const path=x=>typeof x==='string'&&x.length<=240&&x.split('/').every(s=>/^[a-z0-9_.-]+$/i.test(s)&&s!=='.'&&s!=='..'&&!/^\.git(?:hub)?$/i.test(s))
const sha=x=>typeof x==='string'&&/^[0-9a-f]{40}$/.test(x)
const text=x=>typeof x==='string'&&!!x.trim()&&x.length<=650&&!/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(x)&&!hasSecret(x)
const branch=x=>typeof x==='string'&&/^[a-z0-9][a-z0-9_-]{0,79}$/i.test(x)
const rules={id,path,sha,text,branch}
// Fixed endpoint, method and argument contract. No raw URLs or shell arguments.
const ops={
 info:['仓库信息',1,{},()=>['']],
 files:['目录与文件',1,{path:'path?'},a=>['/contents'+(a.path?'/'+a.path:'')]],
 commits:['提交记录',1,{},()=>['/commits?per_page=20']],
 compare:['对比提交',1,{base:'sha',head:'sha'},a=>['/compare/'+a.base+'...'+a.head]],
 branches:['分支列表',1,{},()=>['/branches?per_page=50']],
 issues:['查看 Issue',1,{},()=>['/issues?per_page=20']],
 pulls:['查看 PR',1,{},()=>['/pulls?per_page=20']],
 releases:['发布记录',1,{},()=>['/releases?per_page=20']],
 runs:['工作流运行记录',1,{},()=>['/actions/runs?per_page=20']],
 issue_create:['创建 Issue',2,{title:'text',body:'text?'},a=>['/issues','POST',a]],
 issue_comment:['评论 Issue 或 PR',2,{number:'id',body:'text'},a=>['/issues/'+a.number+'/comments','POST',{body:a.body}]],
 pull_create:['创建同仓库 PR',2,{head:'branch',base:'branch',title:'text'},a=>['/pulls','POST',a]],
 branch_create:['创建分支',3,{branch:'branch',sha:'sha'},a=>['/git/refs','POST',{ref:'refs/heads/'+a.branch,sha:a.sha}]],
 file_commit:['向非默认分支提交单个文本文件',3,{branch:'branch',path:'path',message:'text',content:'text',sha:'sha?'},a=>['/contents/'+a.path,'PUT',{branch:a.branch,message:a.message,content:Buffer.from(a.content).toString('base64'),sha:a.sha}]],
 issue_close:['关闭 Issue',4,{number:'id'},a=>['/issues/'+a.number,'PATCH',{state:'closed'}]],
 merge:['按指定提交合并 PR',4,{number:'id',sha:'sha'},a=>['/pulls/'+a.number+'/merge','PUT',{sha:a.sha}]],
 release_draft:['创建发布草稿',4,{tag_name:'branch',name:'text'},a=>['/releases','POST',{...a,draft:true}]],
 release_publish:['发布已有草稿',4,{release:'id'},a=>['/releases/'+a.release,'PATCH',{draft:false}]],
 run_cancel:['取消工作流',4,{run:'id'},a=>['/actions/runs/'+a.run+'/cancel','POST',{}]],
 run_dispatch:['触发工作流',4,{workflow:'id',ref:'branch'},a=>['/actions/workflows/'+a.workflow+'/dispatches','POST',{ref:a.ref}]],
}
const catalog=Object.entries(ops).map(([tool,[description,level,params]])=>({tool,description,level,params,risk:level===1?'read':'write'}))
function project(r){
 if(!id(r.id)||!name(r.full_name)||r.disabled||r.permissions?.pull!==true)return null
 return {id:r.id,name:r.full_name,private:r.private!==false,archived:!!r.archived,push:r.permissions.push===true}
}
export function github({uid,api,config,approve}){
 const account='gh-'+uid,principal=async signal=>{const me=await api('user','GET',undefined,signal);if(!id(me.id)||String(me.id)!==uid||!/^[-a-z0-9]{1,39}$/i.test(me.login))throw Error('ACCOUNT_MISMATCH');return me.login}
 const enabled=()=>config.externalModulesEnabled!==false&&config.githubEnabled===true
 async function sync(signal,extra){
   if(config.externalModulesEnabled===false)throw Error()
   const login=await principal(signal),rows=await api('user/repos?per_page=100','GET',undefined,signal,true)
   if(!Array.isArray(rows)||rows.length>1000)throw Error()
   const byId=new Map();for(const item of rows){const r=project(item);if(r)byId.set(r.id,r)}
   let prior;try{prior=JSON.parse(config.githubDirectory)}catch{}
   const manual=new Set(prior?.account===account&&Array.isArray(prior.manual)?prior.manual.filter(name):[])
   if(extra){if(!name(extra)||manual.size>=30&&!manual.has(extra))throw Error();manual.add(extra)}
   for(const repo of manual){
     if([...byId.values()].some(r=>r.name===repo))continue
     try{const x=project(await api('repos/'+repo,'GET',undefined,signal));if(!x||x.name!==repo)throw Error();byId.set(x.id,x)}
     catch{if(repo===extra)throw Error()}
   }
   if(await principal(signal)!==login)throw Error()
   return {login,account,manual:[...manual],repos:[...byId.values()],catalog}
 }
 const busy=new Set()
 async function handle(input,exec){
   const {action,tool,repo}=input,signal=exec?.signal
   let dir;try{dir=JSON.parse(config.githubDirectory)}catch{return fail('SYNC_REQUIRED')}
   if(dir?.account!==account||!Array.isArray(dir.repos))return fail('SYNC_REQUIRED')
   if(action==='list')return {ok:true,items:[{service:'github',description:'GitHub · 按仓库授权',count:catalog.length,status:enabled()?'configured':'disabled'}]}
   if(action==='accounts')return {ok:true,items:[{ref:account,displayName:dir.login,provider:'github'}]}
   const base='gh:'+account+':',grants=()=>Array.isArray(config.githubGrants)?config.githubGrants:[]
   const permitted=r=>enabled()&&grants().includes(base+'enabled')&&grants().includes(base+r.id+':'+r.name+':enabled')
   if(action==='repositories')return {ok:true,source:'external',service:'github',tool:'repositories',items:dir.repos.map(r=>({...r,enabled:permitted(r)}))}
   const r=dir.repos.find(x=>x.name===repo&&id(x.id)),prefix=r&&base+r.id+':'+r.name+':'
   const access=t=>{
     if(!r||!permitted(r)||input.account!==account||grants().includes('off:'+t))return 'disabled'
     if(ops[t][1]>1&&(r.archived||(!r.push&&ops[t][1]>=3)))return 'disabled'
     return grants().includes(prefix+t)?'direct':'authorization_required'
   }
   if(['search','inspect','import','permissions','writes'].includes(action))return {ok:true,items:catalog.filter(t=>action!=='search'||(t.tool+' '+t.description).toLowerCase().includes(String(input.query??'').toLowerCase())).map(t=>({...t,access:access(t.tool)})).filter(t=>(action!=='writes'||t.risk==='write')&&(action!=='permissions'||t.access==='direct'))}
   if(!['call','write'].includes(action)||typeof tool!=='string'||!Object.hasOwn(ops,tool)||Object.keys(input).some(k=>!['action','service','account','repo','tool','args','requestOnce'].includes(k)))return fail('INVALID_INPUT')
   const [label,level,params,route]=ops[tool],write=level>1,mode=access(tool),session=exec?.agent?.session,sid=session?.id
   if(mode==='disabled'||!sid||write!==(action==='write'))return fail('PERMISSION_DENIED')
   const args=structuredClone(input.args??{})
   if(!args||Object.getPrototypeOf(args)!==Object.prototype||Object.keys(args).some(k=>!Object.hasOwn(params,k))||Object.entries(params).some(([k,v])=>!(v.endsWith('?')&&!Object.hasOwn(args,k))&&!rules[v.replace('?','')](args[k])))return fail('INVALID_ARGUMENTS')
   if(mode!=='direct'&&input.requestOnce!==true)return fail('APPROVAL_REQUIRED')
   if(busy.has(r.id))return fail('BUSY')
   busy.add(r.id);let sent=false
   const check=()=>{if(signal?.aborted||exec.agent.session!==session||session.id!==sid||mode!==access(tool)||JSON.parse(config.githubDirectory).account!==account||!JSON.parse(config.githubDirectory).repos.some(x=>x.id===r.id&&x.name===r.name))throw Error()}
   try{
     check();if(mode!=='direct'&&await approve(exec,['GitHub · '+dir.login+' · '+repo,label,JSON.stringify(args)].join('\n'))!=='allowed-once')return fail('APPROVAL_DENIED')
     check();if(await principal(signal)!==dir.login)return fail('ACCOUNT_MISMATCH')
     check();const root='repositories/'+r.id
     const info=await api(root,'GET',undefined,signal),live=project(info)
     if(!live||live.id!==r.id||live.name!==repo||write&&(live.archived||level>=3&&!live.push)||tool==='file_commit'&&args.branch===info.default_branch)return fail('REPOSITORY_CHANGED_OR_DENIED')
     if(await principal(signal)!==dir.login)return fail('ACCOUNT_MISMATCH')
     const [suffix,method='GET',body]=route(args);check();sent=write
     const value=suffix?await api(root+suffix,method,body,signal):live
     check();if(await principal(signal)!==dir.login)throw Error();check()
     if(write){if((tool==='merge'&&value?.merged!==true)||(tool==='issue_close'&&value?.state!=='closed'))throw Error();return {ok:true,service:'github',tool,source:'external',result:{accepted:true}}}
     const raw=tool==='files'&&value?.encoding==='base64'?Buffer.from(value.content,'base64').toString('utf8'):JSON.stringify(value)
     if(hasSecret(raw))return fail('SENSITIVE_RESULT')
     return {ok:true,service:'github',tool,source:'external',result:{text:raw.slice(0,12000),truncated:raw.length>12000}}
   }catch(e){return fail(sent?'WRITE_UNCONFIRMED':e.message==='ACCOUNT_MISMATCH'?'ACCOUNT_MISMATCH':'GITHUB_CHECK_FAILED')}finally{busy.delete(r.id)}
 }
 return {handle,sync}
}
export function localGithub(config,approve){
 try{
  const {uid,exe,sha:pin}=JSON.parse(readFileSync(new URL('../github.local.json',import.meta.url),'utf8'))
  if(!/^[1-9][0-9]+$/.test(uid)||!/^([a-z]:[\\/]|\/).+gh(?:[.]exe)?$/i.test(exe))throw Error()
  const env={GH_PROMPT_DISABLED:'1',GH_NO_UPDATE_NOTIFIER:'1',GH_PAGER:'cat'}
  for(const k of ['HOME','USERPROFILE','SystemRoot','APPDATA','LOCALAPPDATA','XDG_CONFIG_HOME'])if(process.env[k])env[k]=process.env[k]
  const api=(endpoint,method,body,signal,paginate=false)=>new Promise((resolve,reject)=>{
    if(createHash('sha256').update(readFileSync(exe)).digest('hex')!==pin)throw Error()
    const argv=['api','--hostname','github.com','--method',method,endpoint]
    if(paginate)argv.push('--paginate','--slurp')
    if(body)argv.push('--input','-')
    const child=execFile(exe,argv,{env,signal,windowsHide:true,timeout:18000,maxBuffer:4194304},(err,out)=>{
      if(err)return reject(Error());try{const data=out.trim()?JSON.parse(out):null;resolve(paginate?data.flat():data)}catch{reject(Error())}
    });child.stdin.on('error',()=>{});child.stdin.end(body?JSON.stringify(body):undefined)
  })
  return github({uid,api,config,approve})
 }catch{return null}
}
export function startSync(ctx,config,gh){
 if(!gh)return ()=>{}
 const abort=new AbortController();let running=false,seen='',initial=true
 const tick=async()=>{
  if(running||abort.signal.aborted||config.externalModulesEnabled===false)return
  const request=config.githubSync||''
  if(!initial&&(!request||seen===request))return
  initial=false;running=true;seen=request
  try{
    const settings=ctx.get('settings'),get=()=>settings?.describe({redactSecrets:true}).filter(x=>['include:dsh-mnemos','dsh-mnemos'].includes(x.ns))
    let directory
    try{directory=await gh.sync(abort.signal,request.split('|')[1])}catch{}
    const rows=get();if(rows?.length!==1||abort.signal.aborted||config.externalModulesEnabled===false||(config.githubSync||'')!==request)return
    const row=rows[0],ops=[{op:'set',path:['githubStatus'],value:directory?'同步完成 · '+directory.repos.length+' 个仓库':'同步失败，请核对当前 GitHub 账号和仓库名称。'}]
    if(directory)ops.push({op:'set',path:['githubDirectory'],value:JSON.stringify(directory)})
    if(request)ops.push({op:'set',path:['githubSync'],value:''})
    if(request||ops.some(x=>row.value[x.path[0]]!==x.value))await settings.mutate(row.ns,ops,row.revision)
  }catch{/* A concurrent edit wins. */}finally{running=false}
 }
 const timer=setInterval(tick,1500);timer.unref?.();return ()=>{clearInterval(timer);abort.abort()}
}
