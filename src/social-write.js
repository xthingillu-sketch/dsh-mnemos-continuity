import {coverProbeUnit,probeDef,safeProbeHost} from './bili-cover-probe.js'
import {publishUnit,publishDef,PublicationFailure} from './bili-publish.js'
import {nativeRows} from './native-identity.js'
import {hasSecret} from './secret-patterns.js'
import {createHash} from 'node:crypto'
import {createReadStream,lstatSync,readFileSync} from 'node:fs'
import {join,dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
import {invokeMcp} from './toolset.js'
const platforms={bili:'bilibili',douyin:'douyin'}
const catalog={
  bili:{
    reply:['发布视频评论或回复',{videoId:'video',message:'text',parentRpid:'id?',rootRpid:'id?'}],
    delete_comment:['删除视频评论（不可撤销）',{videoId:'video',rpid:'id'}],
    like_comment:['评论点赞或取消赞（1 赞 / 0 取消）',{videoId:'video',rpid:'id',action:'flag'}],
    user_follow:['关注用户',{uid:'positive'}],user_unfollow:['取消关注',{uid:'positive'}],
    send_danmaku:['发送弹幕（progress 为毫秒）',{videoId:'video',cid:'positive',progress:'time',message:'short'}],
  },
  douyin:{
    like:['作品点赞或取消赞（undo 为 true 则取消）',{aweme_id:'id',undo:'boolean'}],
    comment:['发布作品评论或按评论 ID 回复',{aweme_id:'id',text:'text',reply_cid:'id?'}],
    save_draft:['上传视频并保存草稿（标记 AI）',{filename:'media',title:'short'}],
    publish:['公开发布视频（标记 AI）',{filename:'media',title:'short'}],
  }
}
const plain=x=>x&&typeof x==='object'&&Object.getPrototypeOf(x)===Object.prototype
const type=k=>['flag','positive','time'].includes(k)?'integer':k==='boolean'?'boolean':'string'
function validate(fields,args){
  if(!plain(args)||Object.keys(args).some(k=>!Object.hasOwn(fields,k)))return '仅接受已声明参数'
  for(const [key,spec] of Object.entries(fields)){
    if(spec.endsWith('?')&&!Object.hasOwn(args,key))continue
    const v=args[key],kind=spec.replace('?','')
    if(type(kind)==='integer'){if(!Number.isSafeInteger(v)||v<0||kind==='positive'&&!v||kind==='flag'&&v>1)return key+' 数值无效'}
    else if(kind==='boolean'){if(typeof v!=='boolean')return key+' 必须是布尔值'}
    else if(typeof v!=='string'||!v.trim()||v.length>(kind==='short'?100:500)||hasSecret(v)||/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(v)||
      kind==='video'&&!/^(BV[A-Za-z0-9]{10}|[1-9][0-9]{0,16})$/.test(v)||kind==='id'&&!/^[1-9][0-9]{0,30}$/.test(v)||
      kind==='media'&&!/^[A-Za-z0-9一-鿿_-]{1,80}[.]mp4$/.test(v))return key+' 缺失或格式无效'
  }
  if(Boolean(args.parentRpid)!==Boolean(args.rootRpid))return '楼中楼需同时提供 parentRpid 和 rootRpid'
}
export function writeHints(bindings){
  return Object.entries(bindings).map(([service,b])=>{
    const tools=Object.entries(catalog[service]).map(([name,[description]])=>({name,description}))
    if(service==='bili'&&b.publish)tools.push({name:'publish',key:b.publish.key,description:publishDef[0]})
    if(service==='bili'&&b.coverProbe)tools.push({name:'cover_probe',key:b.coverProbe.key,description:probeDef[0]})
    return {id:service+'-write',key:b.key,platform:platforms[service],write:true,description:'写入 · 按账号授权',tools}
  })
}
const fail=(code,reason)=>({ok:false,code,reason})
export function createSocialWrites({config,bindings,approve}){
  const busy=new Set()
  return async(input,exec)=>{
    if(!plain(input)||!['writes','write'].includes(input.action)||!Object.hasOwn(catalog,input.service)||typeof input.service!=='string'||Object.keys(input).some(k=>!['service','action','tool','account','args','requestOnce'].includes(k)))return fail('INVALID_INPUT','指定平台与操作，不支持批量写入')
    const {service,tool,account}=input,b=bindings[service],platform=platforms[service]
    const pub=service==='bili'&&b?.publish
    const probe=service==='bili'&&b?.coverProbe
    const defs={...catalog[service]}
    if(pub)defs.publish=publishDef
    if(probe)defs.cover_probe=probeDef
    const publishing=pub&&tool==='publish',probing=probe&&tool==='cover_probe'
    const media=probing?probe:publishing?pub:null
    const rows=()=>nativeRows(config,{platform}),user=rows().find(x=>x.ref===account)
    // Only the leaf switch can be replaced by one-time consent.
    const access=name=>{
      const key=probe&&name==='cover_probe'?probe.key:pub&&name==='publish'?pub.key:b.key
      const leaf='write:'+service+':'+key+':'+name
      const grants=config.toolsetGrants??[]
      const on=k=>grants.includes('on:'+k)&&!grants.includes('off:'+k)
      if(!user?.enabled||config.externalModulesEnabled===false||!Array.isArray(grants)||
        !rows().some(x=>x.enabled&&x.ref===account&&x.uid===user.uid&&x.name===user.name)||
        !on('module:'+service)||!on('module:'+service+':'+account)||grants.includes('off:'+leaf))return 'disabled'
      // Diagnostics are never a persistent grant, even if an old settings UI offers one.
      if(probe&&name==='cover_probe')return grants.includes('off:'+leaf+':'+account)?'disabled':'authorization_required'
      return on(leaf+':'+account)?'direct':'authorization_required'
    }
    if(!b)return fail('OPERATION_UNAVAILABLE','未配置本机写入适配器')
    if(input.action==='writes')return {ok:true,service,items:Object.entries(defs).map(([tool,[description,params]])=>({tool,description,params,risk:'write',access:access(tool)}))}
    if(typeof tool!=='string'||!Object.hasOwn(defs,tool))return fail('UNKNOWN_OPERATION','没有该写入操作')
    const mode=access(tool)
    if(mode==='disabled')return fail('WRITE_DISABLED','请检查账号身份、外部模块和账号下的模块开关')
    if(input.requestOnce!==undefined&&typeof input.requestOnce!=='boolean')return fail('INVALID_INPUT','requestOnce 必须为布尔值')
    const session=exec?.agent?.session,sid=session?.id,signal=exec?.signal
    if(!sid||signal?.aborted)return fail('CANCELED','会话无效或已取消')
    const [description,fields]=defs[tool],args=structuredClone(input.args),reason=media?undefined:validate(fields,args)
    if(reason)return fail('INVALID_ARGUMENTS',reason)
    let pkg
    if(media)try{pkg=media.prepare(args,user.uid)}catch{return fail('INVALID_ARGUMENTS','请核对本机发件包、清单摘要和投稿 UID')}
    if(mode!=='direct'&&input.requestOnce!==true)return fail('APPROVAL_REQUIRED','此项未开启直接写入，可申请仅本次授权')
    if(busy.has(service))return fail('BUSY','已有待确认或执行中的操作')
    busy.add(service)
    let sent=false,verified=false,code='PERMISSION_DENIED'
    const check=()=>{if(signal?.aborted||exec.agent.session!==session||session.id!==sid||access(tool)!==mode)throw Error()}
    try{
      const pinned=args.filename?await mediaDigest(args.filename):''
      if(mode!=='direct'){
        const detail=[`写入 ${service} · ${description}`,`账号：${user.name}（${user.uid}）`,JSON.stringify(args),pkg?.detail,pinned&&'文件摘要：'+pinned,'仅本次执行，可能不可撤销。'].filter(Boolean).join('\n')
        check();if(await approve(exec,detail)!=='allowed-once')return fail('APPROVAL_DENIED','未获本人确认，未执行')
      }
      check();const deadline=AbortSignal.timeout(publishing?450000:90000)
      const ctx={expectedSubject:user.uid,check,signal:AbortSignal.any([signal,deadline].filter(Boolean)),
        fail(reason){code=reason;throw Error()},
        verifyPrincipal(error){check();if(error){code=error;throw Error()}verified=true},
        beforeWrite(){check();if(!verified||sent||deadline.aborted)throw Error();sent=true;verified=false}}
      code='OPERATION_UNAVAILABLE'
      if(probing){
        const {host,hostSHA256}=await probe.run(pkg,ctx);check();ctx.signal.throwIfAborted()
        if(!sent||!verified)throw Error()
        if(safeProbeHost(host))return {ok:true,service,tool,source:'external',result:{acknowledged:true,state:'cover_diagnosed',host,trust:'unverified'}}
        if(typeof hostSHA256!=='string'||!/^[0-9a-f]{64}$/.test(hostSHA256))throw Error()
        return {ok:true,service,tool,source:'external',result:{acknowledged:true,state:'cover_host_redacted',hostSHA256}}
      }
      if(publishing){
        const receipt=await pub.run(pkg,ctx);check()
        if(!sent||!verified||receipt?.state!=='submitted'||!/^BV[A-Za-z0-9]{10}$/.test(receipt.bvid)||!Number.isSafeInteger(receipt.aid)||receipt.aid<=0)throw Error()
        return {ok:true,service,tool,source:'external',result:{acknowledged:true,bvid:receipt.bvid,aid:receipt.aid,state:'submitted'}}
      }
      const ok=await b.run(tool,args,ctx,pinned);check()
      if(!sent||!verified||ok!==true)throw Error()
      return {ok:true,service,tool,source:'external',result:{acknowledged:true}}
    }catch(err){
      if(probing&&sent)return {ok:false,service,tool,source:'external',code:'WRITE_UNCONFIRMED',failedStep:'cover',outcome:'probe_unknown',reason:'封面诊断结果未确认，不重试'}
      if(publishing&&err instanceof PublicationFailure){
        // outcome describes the final archive request, not whether media bytes were transferred.
        // After upload dispatch every failure still requires verification, even an explicit refusal.
        const uncertain=sent||err.code==='WRITE_UNCONFIRMED'
        return {ok:false,service,tool,source:'external',code:uncertain?'WRITE_UNCONFIRMED':err.code,
          failedStep:err.step,outcome:err.outcome,result:err.detail,
          reason:uncertain?'投稿操作中断，请核对记录':'投稿前检查失败，未放行本次投稿',
          nextAction:uncertain?'verify_result':'stop',canRequestOnce:false}
      }
      if(sent||code==='BILI_RESERVED')return fail('WRITE_UNCONFIRMED','本次或此前可能已发出，结果未确认，请到客户端核对，勿重试')
      return fail(code,publishing?'未上传，请核对身份、声明、分区和发件包':args.filename?'请核对投稿目录、账号及授权':'账号、权限或来源核验未通过，未发送')
    }
    finally{busy.delete(service)}
  }
}
const base=fileURLToPath(new URL('../outbox.local',import.meta.url))
async function digest(path){const h=createHash('sha256');for await(const part of createReadStream(path))h.update(part);return h.digest('hex')}
async function mediaDigest(filename){
  const path=join(base,filename)
  if(!lstatSync(base).isDirectory()||!lstatSync(path).isFile()||lstatSync(path).nlink!==1)throw Error()
  return digest(path)
}
export function localWrites(){
  const out={}
  for(const service of ['bili','douyin'])try{
    const bili=service==='bili',platform=platforms[service]
    const item=JSON.parse(readFileSync(new URL(bili?'../bilibili.local.json':'../social-write.local.json',import.meta.url),'utf8'))
    const {node,entry,nodeHash,entryHash,safetyHash}=item
    if(bili&&item.enabled!==true)continue
    const m=bili?{executable:node,script:entry,sha256:nodeHash.toLowerCase(),scriptHash:entryHash.toLowerCase()}:{executable:item.executable,script:fileURLToPath(new URL('../douyin-write.local.py',import.meta.url)),sha256:item.sha256,scriptHash:item.scriptHash}
    if(![m.sha256,m.scriptHash].every(h=>/^[a-f0-9]{64}$/.test(h)))continue
    const key=createHash('sha256').update(JSON.stringify([m,safetyHash,catalog[service]])).digest('hex').slice(0,32)
    out[service]={key,async run(tool,args,ctx,pinned){
      if(bili&&await digest(join(dirname(entry),'safety.js'))!==safetyHash.toLowerCase())throw Error()
      const name=platform+'_'+tool
      const params=Object.fromEntries(Object.entries(catalog[service][tool]).map(([k,v])=>[k,{type:type(v)}]))
      if(pinned){params.digest={type:'string'};args.digest=pinned}
      const env=bili?{BILIBILI_MCP_ALLOW_WRITE:'1'}:{MNEMOS_EXPECTED_PUBLIC_ID:ctx.expectedSubject}
      if(!bili)for(const k of ['HOME','USERPROFILE','LOCALAPPDATA','APPDATA'])if(process.env[k])env[k]=process.env[k]
      const result=await invokeMcp({...m,platform,whoami:bili?'bilibili_whoami':'identity',tools:[{name,params}]},!bili,name,args,ctx,env)
      return bili?result.length>0:result.length===1&&result[0].text==='acknowledged'
    }}
    if(bili)try{out[service].publish=publishUnit(m)}catch{/* absent or changed uploader: preserve the original six */}
    if(bili)try{out[service].coverProbe=coverProbeUnit(m)}catch{/* independent optional cover probe */}
  }catch{/* absent source stays unavailable */}
  return out
}
