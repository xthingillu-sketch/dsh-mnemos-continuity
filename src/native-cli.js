import {ServiceFault} from './service-pipeline.js'
import {checkPrincipal,platformId} from './native-identity.js'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {dirname,basename} from 'node:path'
import {hasSecret} from './secret-patterns.js'
const run=promisify(execFile)
const plain=x=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===1
const word=x=>typeof x==='string'&&/^[a-z][a-z0-9-]{0,39}$/.test(x)
const subject=x=>typeof x==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(x)&&!hasSecret(x)
function template(argv,params,native){
  if(!Array.isArray(argv)||!argv.length||argv.length>48||!word(argv[0]))throw Error()
  const used=new Set();let refs=0
  for(const a of argv){
    if(typeof a==='string'){if(!a||a.length>128||/[\x00-\x1f]/.test(a)||hasSecret(a))throw Error();continue}
    if(!plain(a))throw Error()
    if(a.account===true){refs++;continue}
    if(typeof a.param!=='string'||!Object.hasOwn(params,a.param)||used.has(a.param)||!params[a.param].required)throw Error()
    used.add(a.param)
  }
  if(refs!==Number(native)||used.size!==Object.keys(params).length)throw Error()
}
export function nativeCli(m,key,verify){
  const accounts=m.accounts??[],selectable=accounts.length>0,native=selectable||m.platform!==undefined||m.whoami!==undefined,exe=basename(m.executable)
  if(!platformId(m.platform??m.id)||new Set(accounts.map(x=>x.subject)).size!==accounts.length)throw Error()
  if(!Array.isArray(accounts)||accounts.length>32||new Set(accounts.map(x=>x.ref)).size!==accounts.length||
    accounts.some(x=>!word(x.ref)||hasSecret(x.ref)||!subject(x.subject)||Object.keys(x).length!==2))throw Error()
  if(native)template(m.whoami,{},selectable)
  const python=/^python(?:3(?:[.]\d+)?)?(?:[.]exe)?$/i.test(exe)
  if(m.script){
    if(python?!/[.]py$/i.test(m.script):!/^node(?:[.]exe)?$/i.test(exe)||!/[.](js|mjs|cjs)$/i.test(m.script))throw Error()
  }else if(python||/^(node|bash|sh|cmd|powershell|pwsh|wscript|cscript)([.]exe)?$/i.test(exe)||process.platform==='win32'&&!/[.]exe$/i.test(exe))throw Error()
  const tools=m.tools.map(({argv,...t})=>{
    if(t.auth!==(native?'required':'none')||t.risk!=='read')throw Error()
    template(argv,t.params,selectable);return t
  })
  const env=process.platform==='win32'?{SystemRoot:process.env.SystemRoot}:{LANG:'C.UTF-8'}
  if(native)for(const k of ['HOME','USERPROFILE','LOCALAPPDATA','APPDATA','XDG_CONFIG_HOME'])if(process.env[k])env[k]=process.env[k]
  async function invoke(argv,args,ctx){
    const {signal,check,account}=ctx
    const values=argv.map(a=>{
      if(typeof a==='string')return a
      if(a.account){if(!ctx.selector)throw Error();return ctx.selector}
      const v=String(args[a.param]);if(/^\s*[-@]|[\x00-\x1f]/.test(v))throw new ServiceFault('INVALID_ARGUMENTS');return v
    })
    await verify(m.executable,m.sha256,signal)
    if(m.script)await verify(m.script,m.scriptHash,signal)
    check()
    const prefix=m.script?(python?['-I','-X','utf8',m.script]:[m.script]):[]
    const {stdout}=await run(m.executable,[...prefix,...values],{signal,env,shell:false,windowsHide:true,timeout:8000,cwd:dirname(m.script??m.executable),maxBuffer:65536}).catch(e=>{throw new ServiceFault(e.killed?'TIMEOUT':e.code==='ENOENT'?'SOURCE_UNAVAILABLE':'CLI_FAILED')})
    check();return stdout.trim()
  }
  const dispatch=(name,args,ctx)=>invoke(m.tools.find(t=>t.name===name).argv,args,ctx)
  if(native)dispatch.prepareIdentity=async(name,ctx)=>{
    const selected=selectable?accounts.find(x=>x.ref===ctx.selector&&x.subject===ctx.expectedSubject):{subject:ctx.expectedSubject};if(!selected)throw Error()
    const who=JSON.parse(await invoke(m.whoami,{},ctx))
    const error=checkPrincipal(who,selected.subject);if(error)return {error}
    return {authentication:'authenticated',account:ctx.account,subject:selected.subject,run:async(tool,args,bound)=>{
      const result=await dispatch(tool,args,bound)
      bound.verifyPrincipal(checkPrincipal(JSON.parse(await invoke(m.whoami,{},bound)),selected.subject))
      return result
    }}
  }
  return {key,kind:'cli',...(native?{platform:m.platform??m.id,selectors:selectable?accounts:undefined}:{}),service:{id:m.id,description:m.description,adapter:'plugin',enabled:true,version:'1',tools},run:dispatch}
}
