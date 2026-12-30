import {createHash} from 'node:crypto'
import {lstatSync,readFileSync} from 'node:fs'
import {dirname,join,isAbsolute} from 'node:path'
import {fileURLToPath} from 'node:url'
import {readPackage} from './bili-publish.js'
import {invokeMcp} from './toolset.js'
import {hasSecret} from './secret-patterns.js'
const root=fileURLToPath(new URL('../',import.meta.url))
const sha=b=>createHash('sha256').update(b).digest('hex')
export const probeDef=['仅向 B 站上传封面一次，诊断地址主机名；不传正片、不投稿',{packageId:'outbox id',manifestSHA256:'sha256'}]
// Diagnostic display only: this does not authorize any new publication host.
export function safeProbeHost(host){
  return typeof host==='string'&&host.length<=100&&!hasSecret(host)&&
    /^(?:(?:[a-z][0-9]{1,3}|archive|image|img|cover|bfs|cdn|static|pic|up|upload|storage|i)(?:-[a-z]{1,4})?\.){0,2}(?:hdslb|bilibili|biliimg|biliimage|bilicdn|biliapi|bilivideoimage|bilivideo|b23|acgvideo)\.(?:com|cn|net|tv)$/.test(host)
}
function regular(file,max){
  const st=lstatSync(file)
  if(!st.isFile()||st.nlink!==1||!st.size||st.size>max)throw Error()
  return readFileSync(file)
}
export function coverProbeUnit(native,dir=root){
  const script=join(dir,'bili-cover-probe.local.mjs'),box=join(dir,'outbox.local')
  const cfg=JSON.parse(regular(join(dir,'bili-publish.local.json'),2048))
  if(!isAbsolute(native.script)||!isAbsolute(native.executable))throw Error()
  const home=dirname(native.script)
  const pins=[[script,cfg.probe],[join(home,'env.js'),cfg.env],[join(home,'config.js'),cfg.config],[native.script,native.scriptHash]]
  const audit=()=>{for(const [file,h] of pins)if(typeof h!=='string'||!/^[0-9a-f]{64}$/.test(h)||sha(regular(file,1048576))!==h)throw Error()}
  audit()
  const key=sha(JSON.stringify(['bili.cover_probe.v1',native,pins,probeDef])).slice(0,32)
  const binding={executable:native.executable,sha256:native.sha256,script,scriptHash:cfg.probe,platform:'bilibili',whoami:'identity',tools:[{name:'cover_probe',params:{}}]}
  function checkImage(id,hash){
    if(!lstatSync(box).isDirectory())throw Error()
    const image=regular(join(box,id+'.png'),5242880)
    if(image.length<=16||sha(image)!==hash||image.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')throw Error()
  }
  return {key,prepare(args,uid){
    const {id,manifest}=readPackage(box,args,uid)
    checkImage(id,manifest.coverSHA256)
    return {id,uid,hash:manifest.coverSHA256,detail:manifest.title+'\n封面 SHA256 '+manifest.coverSHA256}
  },async run(pkg,ctx){
    ctx.check();ctx.signal.throwIfAborted();audit();checkImage(pkg.id,pkg.hash)
    if(pkg.uid!==ctx.expectedSubject)throw Error()
    const reply=await invokeMcp(binding,false,'cover_probe',{},ctx,{MNEMOS_PROBE_HOME:home,MNEMOS_PROBE_UID:pkg.uid,
      MNEMOS_PROBE_PACKAGE:pkg.id,MNEMOS_PROBE_COVER:pkg.hash,MNEMOS_PROBE_ENV:cfg.env,MNEMOS_PROBE_CONFIG:cfg.config})
    if(reply.length!==1||reply[0].text.length>150)throw Error()
    const {host,redacted,hostSHA256}=JSON.parse(reply[0].text)
    if(redacted===true&&typeof hostSHA256==='string'&&/^[0-9a-f]{64}$/.test(hostSHA256))return {hostSHA256}
    if(!safeProbeHost(host))throw Error()
    return {host}
  }}
}
