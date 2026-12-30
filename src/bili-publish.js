// A separate, optional B-site writer. The existing comment client and its permission key never change.
import {createHash} from 'node:crypto'
import {spawn} from 'node:child_process'
import {readFileSync,lstatSync,openSync,writeSync,fsyncSync,closeSync} from 'node:fs'
import {join,dirname,isAbsolute} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createInterface} from 'node:readline'
import {hasSecret} from './secret-patterns.js'
const root=fileURLToPath(new URL('../',import.meta.url))
const sum=x=>createHash('sha256').update(x).digest('hex')
const hex=/^[0-9a-f]{64}$/
const label=/^[a-z0-9][a-z0-9_-]{0,54}$/
const object=x=>x&&Object.getPrototypeOf(x)===Object.prototype
export const publishDef=['公开投稿视频（自制、AI 声明、禁止转载）',{packageId:'outbox id',manifestSHA256:'sha256'}]
function regular(path,limit){
  const st=lstatSync(path)
  if(!st.isFile()||st.nlink!==1||st.size<=0||st.size>limit)throw Error()
  return readFileSync(path)
}
export function readPackage(box,args,uid){
  if(!object(args)||Object.keys(args).sort().join(',')!=='manifestSHA256,packageId'||
     typeof args.packageId!=='string'||!label.test(args.packageId)||typeof args.manifestSHA256!=='string'||!hex.test(args.manifestSHA256))throw Error()
  if(!lstatSync(box).isDirectory())throw Error()
  const raw=regular(join(box,args.packageId+'.json'),12000)
  if(sum(raw)!==args.manifestSHA256)throw Error()
  const m=JSON.parse(raw.toString('utf8'))
  if(!object(m)||Object.keys(m).sort().join(',')!=='coverSHA256,desc,tags,tid,title,uid,videoSHA256'||m.uid!==uid||!/^[0-9]{1,17}$/.test(uid))throw Error()
  const text=(x,n)=>typeof x==='string'&&x.trim()===x&&x.length>0&&x.length<=n&&!/[\x00-\x09\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(x)&&!hasSecret(x)&&!/(?:SESSDATA|bili_jct|cookie|authorization|refresh_token)\s*[:=]/i.test(x)
  if(!text(m.title,80)||m.title.includes('\n')||!text(m.desc,1000)||!m.desc.includes('AI 生成')||
    !Array.isArray(m.tags)||m.tags.length<1||m.tags.length>10||new Set(m.tags).size!==m.tags.length||
    !m.tags.every(s=>text(s,20)&&!/[，,\n]/.test(s))||!Number.isSafeInteger(m.tid)||m.tid<1||m.tid>99999||
    ![m.videoSHA256,m.coverSHA256].every(h=>typeof h==='string'&&hex.test(h)))throw Error()
  return {id:args.packageId,manifest:m,detail:[m.title,'分区 '+m.tid+' · '+m.tags.join('、'),m.desc,'正片 SHA256 '+m.videoSHA256,'封面 SHA256 '+m.coverSHA256].join('\n')}
}
// Reserve *before* the first upload. An interruption never releases the reservation automatically.
export function reserve(box,m){
  const path=join(box,`sent-${m.uid}-${m.videoSHA256}.lock`)
  const fd=openSync(path,'wx',0o600)
  try{writeSync(fd,JSON.stringify({start:new Date().toISOString(),sha256:m.videoSHA256})+'\n');fsyncSync(fd)}finally{closeSync(fd)}
}
// `phase` belongs to the parent: a child cannot claim that a released submit never happened.
const stages=[['identity','category','duplicates'],
  ['preupload','cover','open','chunk','complete','recheck_identity','recheck_category','recheck_duplicates'],
  ['submit','postcheck']]
const knownCodes=['IDENTITY_UNVERIFIED','ACCOUNT_MISMATCH','BILI_DECLARATION_UNAVAILABLE','BILI_CATEGORY_UNAVAILABLE','BILI_DUPLICATE','BILI_PRECHECK_FAILED','BILI_MEDIA_CHANGED']
function failureDetails(msg){
  const kind=['validation','transport','timeout','aborted','invalid_response','invalid_json','platform','storage','http','submit_error',
    'cover_data','cover_missing','cover_type','cover_syntax','cover_scheme','cover_authority','cover_host','cover_path'].includes(msg.kind)?msg.kind:'unknown'
  const detail={kind}
  if(kind==='http'&&Number.isInteger(msg.httpStatus)&&msg.httpStatus>=300&&msg.httpStatus<=599)detail.httpStatus=msg.httpStatus
  const n=msg.platformCode
  if(['platform','storage','submit_error'].includes(kind)&&Number.isSafeInteger(n)&&n!==0&&Math.abs(n)<=2147483647)detail.platformCode=n
  return detail
}
// Progress is advisory and must never grant upload or submit authority.
function trackParts(){
  const active=new Map(),finished=new Set()
  let total=0,confirmedBytes=0,failure
  const bounded=(n,max)=>Number.isSafeInteger(n)&&n>=0&&n<=max
  function update({part,chunks,bytes,produced,elapsedMs,state}){
    if(!bounded(chunks,2048)||!chunks||!bounded(part,chunks)||!part||!bounded(bytes,33554432)||!bytes||
      !bounded(produced,bytes)||!bounded(elapsedMs,600000)||(total&&chunks!==total)||failure)throw Error()
    total=chunks
    if(state==='started'){
      if(produced||active.size>=2||active.has(part)||finished.has(part))throw Error()
      active.set(part,{bytes,produced})
    }else{
      const before=active.get(part)
      if(!before||before.bytes!==bytes||produced<before.produced)throw Error()
      before.produced=produced
      if(state==='confirmed'){
        if(produced!==bytes||confirmedBytes+bytes>536870912)throw Error()
        active.delete(part);finished.add(part);confirmedBytes+=bytes
      }else if(['idle_timeout','ack_timeout','part_timeout','failed'].includes(state)){
        failure={part,elapsedMs,produced,partBytes:bytes}
        if(state!=='failed')failure.timeoutScope=state.slice(0,-8)
      }else if(state!=='streaming')throw Error()
    }
    return {step:'chunk',part,chunks,bytes,produced,state,elapsedMs,confirmed:finished.size,confirmedBytes}
  }
  return {update,summary:()=>total?{chunks:total,confirmed:finished.size,confirmedBytes,...failure}:{},
    incomplete:()=>total>0&&finished.size!==total}
}
function validReceipt(msg){
  return typeof msg.bvid==='string'&&/^BV[A-Za-z0-9]{10}$/.test(msg.bvid)&&Number.isSafeInteger(msg.aid)&&msg.aid>0
}
// The exclusive lock elects a single writer. A separate create-only record survives a killed child.
function journal(box,m){
  const fd=openSync(join(box,`sent-${m.uid}-${m.videoSHA256}.receipt.jsonl`),'wx',0o600)
  return {close:()=>closeSync(fd),record(event){
    const bytes=Buffer.from(JSON.stringify({time:new Date().toISOString(),...event})+'\n')
    if(writeSync(fd,bytes)!==bytes.length)throw Error()
    fsyncSync(fd)
  }}
}
export class PublicationFailure extends Error {
  constructor(code,step,outcome,detail){
    super('B-site publication interrupted')
    this.code=code;this.step=step;this.outcome=outcome;this.detail=detail
  }
}
export function publishUnit(native,dir=root){
  const file=join(dir,'bili-publish.local.mjs'), box=join(dir,'outbox.local')
  const conf=JSON.parse(regular(join(dir,'bili-publish.local.json'),2048).toString('utf8'))
  if(!isAbsolute(native.script)||!isAbsolute(native.executable)||!hex.test(native.sha256)||!hex.test(native.scriptHash))throw Error()
  const cwd=dirname(native.script)
  const pins=[[file,conf.adapter],[join(cwd,'env.js'),conf.env],[join(cwd,'config.js'),conf.config],[native.script,native.scriptHash]]
  const audit=()=>{for(const [path,h] of pins)if(typeof h!=='string'||!hex.test(h)||sum(regular(path,1048576))!==h)throw Error()}
  audit()
  const key=sum(JSON.stringify(['bili.publish.v1',native,pins,publishDef])).slice(0,32)
  return {key,prepare:(args,uid)=>readPackage(box,args,uid),async run(pkg,ctx){
    audit();if(sum(readFileSync(native.executable))!==native.sha256)throw Error()
    ctx.check();ctx.signal.throwIfAborted()
    const child=spawn(native.executable,[file],{cwd,env:process.platform==='win32'?{SystemRoot:process.env.SystemRoot}:{LANG:'C.UTF-8'},windowsHide:true,shell:false,stdio:['pipe','pipe','ignore']})
    const closed=new Promise(resolve=>{child.once('error',()=>resolve(-1));child.once('close',code=>resolve(code))})
    child.stdin.on('error',()=>{});const lines=createInterface({input:child.stdout,crlfDelay:Infinity})
    const kill=()=>{if(child.exitCode===null&&!child.killed)child.kill()}
    const abort=()=>{lines.close();child.stdin.destroy();kill()}
    ctx.signal.addEventListener('abort',abort,{once:true})
    const send=o=>{ctx.check();ctx.signal.throwIfAborted();child.stdin.write(JSON.stringify(o)+'\n')}
    let phase=0,step='prepare',log,provisional,receipt,detail={kind:'interrupted'},causeCode='BILI_PRECHECK_FAILED'
    const parts=trackParts()
    let duplicate=false,videoAllowed=false
    const record=event=>{try{log.record(event)}catch{detail={kind:'journal'};throw Error()}}
    try{
      send({id:pkg.id,manifest:pkg.manifest})
      for await(const line of lines){
        if(line.length>512)throw Error()
        const msg=JSON.parse(line);ctx.check();ctx.signal.throwIfAborted()
        if(msg.type==='error'){
          if(knownCodes.includes(msg.code))causeCode=msg.code
          detail=failureDetails(msg);throw Error()
        }
        if(msg.uid!==ctx.expectedSubject){causeCode='ACCOUNT_MISMATCH';ctx.verifyPrincipal(causeCode)}
        if(msg.type==='part'){
          if(phase!==1||step!=='chunk')throw Error()
          record(parts.update(msg))
        }else if(msg.type==='stage'){
          if(step==='chunk'&&parts.incomplete())throw Error()
          if(!stages[phase]?.includes(msg.step))throw Error()
          if(phase===1){
            if(!videoAllowed){
              if(!((step==='upload'&&msg.step==='preupload')||(step==='preupload'&&msg.step==='cover')))throw Error()
            }else if(msg.step==='preupload'||msg.step==='cover')throw Error()
          }
          if(phase===2&&((msg.step==='postcheck')!==!!provisional))throw Error()
          step=msg.step
          if(phase===1)record({step})
        }else if(phase===0&&msg.type==='ready'){
          ctx.verifyPrincipal(null);ctx.check();step='reserve'
          try{reserve(box,pkg.manifest)}catch(e){
            if(e.code==='EEXIST'){duplicate=true;ctx.fail('BILI_RESERVED')}
            detail={kind:'journal'};throw Error()
          }
          step='journal'
          try{log=journal(box,pkg.manifest)}catch{detail={kind:'journal'};throw Error()}
          step='upload';record({step,outcome:'reserved'})
          ctx.beforeWrite();phase=1;send({go:'upload'})
        }else if(phase===1&&msg.type==='covered'&&step==='cover'&&!videoAllowed){
          // Cover validated. Re-check live consent and fsync evidence before releasing video bytes.
          ctx.check();ctx.signal.throwIfAborted()
          record({step:'video_gate',outcome:'cover_validated'})
          step='video_gate';videoAllowed=true;send({go:'video'})
        }else if(phase===1&&msg.type==='uploaded'){
          if(!videoAllowed||parts.incomplete())throw Error()
          ctx.check();ctx.signal.throwIfAborted();step='submit_gate'
          // Persist the irreversible boundary before writing to the pipe.
          record({step:'submit',outcome:'submit_possible'})
          step='submit';phase=2;send({go:'submit'})
        }else if(phase===2&&msg.type==='receipt'&&!provisional&&validReceipt(msg)){
          provisional={bvid:msg.bvid,aid:msg.aid};step='postcheck'
          record({step,outcome:'receipt_pending_verification',...provisional})
        }else if(phase===2&&msg.type==='submitted'&&validReceipt(msg)){
          if(provisional&&(msg.bvid!==provisional.bvid||msg.aid!==provisional.aid))throw Error()
          ctx.verifyPrincipal(null);receipt={bvid:msg.bvid,aid:msg.aid,state:'submitted'}
          phase=3;step='finish';child.stdin.end()
        }else throw Error()
      }
      ctx.signal.throwIfAborted()
      if(await closed!==0||phase!==3)throw Error()
      ctx.check();ctx.signal.throwIfAborted()
      record({step,outcome:'submitted',bvid:receipt.bvid,aid:receipt.aid})
      return receipt
    }catch{
      if(duplicate)throw Error('BILI_RESERVED')
      if(ctx.signal.aborted)detail={kind:ctx.signal.reason?.name==='TimeoutError'?'timeout':'aborted'}
      if(step==='chunk')Object.assign(detail,parts.summary())
      if(ctx.signal.aborted&&detail.kind==='timeout')detail.timeoutScope='operation'
      if(causeCode==='ACCOUNT_MISMATCH'||causeCode==='IDENTITY_UNVERIFIED')detail.identity=causeCode
      // Only a 2xx submit response with an explicit refusal and no conflicting receipt qualifies.
      const rejected=phase===2&&step==='submit'&&!provisional&&detail.kind==='submit_error'&&
        [-101,-111,-400].includes(detail.platformCode)
      const outcome=phase<2?'not_submitted':rejected?'rejected':'unconfirmed'
      if(detail.kind==='submit_error')detail.kind=rejected?'rejected':'platform'
      const code=phase>0||log||step==='journal'?'WRITE_UNCONFIRMED':step==='reserve'?'BILI_RESERVATION_FAILED':causeCode
      if(log)try{log.record({step,outcome,code,...detail})}catch{detail.journalFailed=true}
      throw new PublicationFailure(code,step,outcome,detail)
    }finally{
      ctx.signal.removeEventListener('abort',abort);abort()
      try{log?.close()}catch{/* already fsynced */}
      if(child.exitCode===null&&child.signalCode===null){
        let timer
        try{await Promise.race([closed,new Promise(resolve=>{timer=setTimeout(resolve,2000)})])}finally{clearTimeout(timer)}
      }
    }
  }}
}
