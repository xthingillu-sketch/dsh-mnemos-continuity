import {ServiceFault} from './service-pipeline.js'
import {platformId,checkPrincipal} from './native-identity.js'
import {nativeCli} from './native-cli.js'
import {createHash} from 'node:crypto'
import {spawn} from 'node:child_process'
import {createReadStream,readFileSync,statSync} from 'node:fs'
import {basename,dirname,isAbsolute} from 'node:path'
import {createInterface} from 'node:readline'
const exact=(o,fields)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).every(k=>fields.includes(k))
const local=p=>typeof p==='string'&&isAbsolute(p)&&!/^[/\\]{2}/.test(p)
const hash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x)
export function loadToolsets(raw){
  const sets=new Map(),items=JSON.parse(raw)
  if(!Array.isArray(items)||items.length>32)throw Error()
  for(const m of items){
    const cli=m?.kind==='cli'
    if(!exact(m,['direct','id','description','executable','sha256','script','scriptHash','tools','platform','whoami',...(cli?['kind','accounts']:[])])||
      !/^[a-z][a-z0-9-]{0,39}$/.test(m.id)||typeof m.id!=='string'||['ollama','bilibili','bili-video','bili-author','npm'].includes(m.id)||sets.has(m.id)||
      !local(m.executable)||!hash(m.sha256)||
      (!(cli&&m.script===undefined&&m.scriptHash===undefined)&&(!local(m.script)||!hash(m.scriptHash)))||
      !Array.isArray(m.tools)||!m.tools.length||m.tools.length>128)throw Error()
    // Reviewed local launch manifests only. Never accept policy from MCP metadata.
    const {direct,...source}=m
    const names=direct===true?m.tools.map(t=>t.name):direct
    if(direct!==undefined&&(!Array.isArray(names)||!names.length||names.length>m.tools.length||
      new Set(names).size!==names.length||m.platform!==undefined||m.whoami!==undefined||m.accounts!==undefined||
      names.some(name=>typeof name!=='string'||!m.tools.some(t=>t?.name===name&&t.auth==='none'&&t.risk==='read'))))throw Error('INVALID_DIRECT')
    const key=m.id+'@'+createHash('sha256').update(JSON.stringify(source)).digest('hex').slice(0,32)
    const policy=names?{direct:Object.freeze([...names].sort())}:{}
    if(cli){sets.set(m.id,{...nativeCli(source,key,verify),...policy});continue}
    const native=m.whoami!==undefined||m.platform!==undefined
    if(native&&(!platformId(m.platform)||typeof m.whoami!=='string'||!/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(m.whoami)||m.tools.some(t=>t.name===m.whoami)))throw Error()
    if(m.tools.some(t=>!t||t.risk!=='read'||(native?t.auth!=='required':!['optional','none'].includes(t.auth))))throw Error()
    const exe=basename(m.executable),python=/^python(?:3(?:[.]\d+)?)?(?:[.]exe)?$/i.test(exe)
    if(python?!/[.]py$/i.test(m.script):!/^node(?:[.]exe)?$/i.test(exe)||!/[.](mjs|cjs|js)$/i.test(m.script))throw Error()
    const service={id:m.id,adapter:'plugin',description:m.description,enabled:true,version:'1',tools:m.tools}
    sets.set(m.id,{key,service,...policy,...(native?{platform:m.platform,probe:true}:{}),run:(name,args,ctx)=>invokeMcp(m,python,name,args,ctx)})
  }
  return sets
}
export function localToolsets(){
  const url=new URL('../toolsets.local.json',import.meta.url)
  try{if(statSync(url).size>524288)throw Error();return loadToolsets(readFileSync(url,'utf8'))}
  catch(err){if(err.code==='ENOENT')return new Map();throw Error('INVALID_TOOLSETS')}
}
// Static inventories are display-only. Never promote their contents into a launch spec.
export function previews(raw){
  const rows=JSON.parse(raw)
  if(!Array.isArray(rows)||rows.length>32)throw Error()
  const id=x=>typeof x==='string'&&/^[A-Za-z_][A-Za-z0-9_.-]{0,79}$/.test(x)
  return rows.map((r,i)=>{
    if(!id(r.source)||!hash(r.sha256)||!Array.isArray(r.items)||r.items.length>512)throw Error()
    const tools=r.items.map(t=>{
      if(!id(t.name)||!Number.isSafeInteger(t.line)||!Array.isArray(t.parameters)||t.parameters.length>64||!t.parameters.every(id))throw Error()
      return {name:t.name,parameters:t.parameters,description:'静态声明 · 行 '+t.line}
    })
    return {preview:true,key:'preview-'+i,id:r.source,description:id(r.label)?r.label:'Python MCP',tools}
  })
}
export function localPreviews(){
  const url=new URL('../toolset-preview.local.json',import.meta.url)
  try{if(statSync(url).size>524288)throw Error();return previews(readFileSync(url,'utf8'))}catch{return []}
}
async function verify(path,expected,signal){
  const digest=createHash('sha256')
  for await(const bytes of createReadStream(path,{signal}))digest.update(bytes)
  if(digest.digest('hex')!==expected)throw new ServiceFault('SOURCE_CHANGED')
}
export async function invokeMcp(m,python,name,args,{signal,check,verifyPrincipal,expectedSubject,beforeWrite},fixedEnv){
  const entry=m.tools.find(t=>t.name===name);if(!entry)throw Error()
  await Promise.all([verify(m.executable,m.sha256,signal),verify(m.script,m.scriptHash,signal)])
  check()
  const env=process.platform==='win32'?{SystemRoot:process.env.SystemRoot}:{LANG:'C.UTF-8'}
  if(fixedEnv)Object.assign(env,fixedEnv)
  else if(m.platform)for(const k of ['HOME','USERPROFILE','LOCALAPPDATA','APPDATA','XDG_CONFIG_HOME'])if(process.env[k])env[k]=process.env[k]
  const child=spawn(m.executable,python?['-I','-X','utf8',m.script]:[m.script],{shell:false,cwd:dirname(m.script),env,windowsHide:true,stdio:['pipe','pipe','ignore']})
  const stop=()=>{if(child.exitCode===null&&!child.killed)child.kill()}
  const closed=new Promise(resolve=>{child.once('error',stop);child.once('close',resolve)})
  signal.addEventListener('abort',stop,{once:true});child.stdin.on('error',stop);child.stdout.on('error',stop)
  let size=0;child.stdout.on('data',chunk=>{size+=chunk.length;if(size>1048576)stop()})
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity})
  const stream=lines[Symbol.asyncIterator]();let seq=0
  function send(fields){check();child.stdin.write(JSON.stringify({jsonrpc:'2.0',...fields})+'\n')}
  async function rpc(method,params){
    const id=++seq;send({id,method,params})
    for(;;){
      const line=await stream.next();if(line.done||size>1048576)throw new ServiceFault(size>1048576?'RESULT_TOO_LARGE':'MCP_CLOSED')
      let msg;try{msg=JSON.parse(line.value)}catch{throw new ServiceFault('MCP_PROTOCOL')}
      if(msg?.jsonrpc!=='2.0')throw new ServiceFault('MCP_PROTOCOL')
      if(msg.id===undefined&&msg.method?.startsWith('notifications/'))continue
      if(msg.id!==id||msg.error||!msg.result)throw new ServiceFault(msg.id===id&&msg.error?'MCP_REJECTED':'MCP_PROTOCOL')
      return msg.result
    }
  }
  try{
    const hello=await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'mnemos',version:'1'}})
    if(!['2025-06-18','2025-03-26','2024-11-05'].includes(hello.protocolVersion)||!hello.capabilities?.tools)throw new ServiceFault('MCP_PROTOCOL')
    send({method:'notifications/initialized'})
    const found=new Map();let cursor
    for(let i=0;i<16;i++){
      const page=await rpc('tools/list',cursor?{cursor}:{})
      if(!Array.isArray(page.tools))throw new ServiceFault('MCP_PROTOCOL')
      for(const t of page.tools){if(typeof t.name!=='string'||found.has(t.name)||found.size>=512)throw Error();found.set(t.name,t.inputSchema)}
      cursor=page.nextCursor;if(!cursor)break
      if(typeof cursor!=='string'||cursor.length>1024)throw Error()
    }
    const schema=found.get(name)
    if(cursor||schema?.type!=='object'||(schema.required??[]).some(k=>!Object.hasOwn(args,k)))throw new ServiceFault('MCP_SCHEMA')
    for(const [key,p] of Object.entries(entry.params)){
      const declared=schema.properties?.[key]?.type
      // The Bili adapter accepts only validated integer inputs, a subset of MCP number.
      if(declared!==p.type&&!(fixedEnv&&declared==='number'&&p.type==='integer'))throw new ServiceFault('MCP_SCHEMA')
    }
    async function probeIdentity(){
      const probe=found.get(m.whoami)
      if(!probe)verifyPrincipal('IDENTITY_UNVERIFIED')
      if(probe?.type!=='object'||probe.required?.length)throw new ServiceFault('IDENTITY_UNVERIFIED')
      const reply=await rpc('tools/call',{name:m.whoami,arguments:{}})
      let who
      if(!reply.isError){
        if(reply.structuredContent)who=reply.structuredContent
        else if(reply.content?.length===1&&reply.content[0].type==='text'){try{who=JSON.parse(reply.content[0].text)}catch{}}
      }
      verifyPrincipal(checkPrincipal(who,expectedSubject))
    }
    if(m.platform)await probeIdentity()
    beforeWrite?.()
    const result=await rpc('tools/call',{name,arguments:args});check()
    if(m.platform)await probeIdentity()
    if(result.isError||!Array.isArray(result.content)||!result.content.length||result.content.some(b=>b.type!=='text'||typeof b.text!=='string'))throw new ServiceFault(result.isError?'MCP_REJECTED':'INVALID_RESULT')
    return result.content.map(({text})=>({type:'text',text}))
  }finally{signal.removeEventListener('abort',stop);lines.close();child.stdin.destroy();stop();await closed}
}
// Only public display data is mirrored. The host never reads this field as policy.
export function liveDirectory(settings,warn,url=new URL('../toolsets.local.json',import.meta.url),bindings=new URL('./modules.local.json',url instanceof URL?url:new URL('../toolsets.local.json',import.meta.url))){
  let raw,cache=new Map(),invalid=false,desired,dirty=false,publishing=false,disposed=false
  function read(){
    try{
      let text
      try{
        if(statSync(url).size>524288)throw Error()
        text=readFileSync(url,'utf8')
      }catch(e){if(e.code!=='ENOENT')throw e;text='[]'}
      if(raw!==text){
        const rows=JSON.parse(text),next=new Map(),seen=new Set()
        if(!Array.isArray(rows)||rows.length>32)throw Error()
        let rejected=false
        for(const row of rows){
          if(seen.has(row?.id)){next.delete(row?.id);rejected=true;continue}
          seen.add(row?.id)
          try{const parsed=loadToolsets(JSON.stringify([row]));next.set(row.id,parsed.get(row.id))}
          catch{rejected=true}
        }
        if(rejected)warn('Skipped invalid or duplicate independent toolsets')
        cache=next;raw=text
      }
      try{
        if(statSync(bindings).size>65536)throw Error()
        const definitions=JSON.parse(readFileSync(bindings,'utf8'))
        cache.bindings=Array.isArray(definitions)&&definitions.length<=32?definitions:[]
      }catch{cache.bindings=[]}
      invalid=false;return cache
    }catch{
      if(!invalid)warn('Invalid independent toolset manifest; standalone tools disabled')
      invalid=true;raw=undefined;cache=new Map();return cache
    }
  }
  function project(sets){desired=JSON.stringify(sets);dirty=true}
  async function flush(){
    if(disposed||publishing||!dirty)return
    publishing=true
    const value=desired
    try{
      const api=settings(),rows=api?.describe({redactSecrets:true}).filter(r=>['dsh-mnemos','include:dsh-mnemos'].includes(r.ns))
      if(rows?.length!==1||!Number.isSafeInteger(rows[0].revision))return
      const row=rows[0]
      if((row.value.toolsetDisplay||'[]')!==value){
        await api.mutate(row.ns,[{op:'set',path:['toolsetDisplay'],value}],row.revision)
        if(!api.describe({redactSecrets:true}).some(r=>r.ns===row.ns&&r.value.toolsetDisplay===value))return
      }
      dirty=desired!==value
    }catch{/* A concurrent settings edit wins. Retry from a fresh revision. */}
    finally{publishing=false}
  }
  function start(gateway){
    const tick=()=>{gateway.refresh?.();void flush()}
    const timer=setInterval(tick,1000);timer.unref?.()
    return ()=>{disposed=true;clearInterval(timer);gateway.dispose?.()}
  }
  return {read,project,flush,start}
}
