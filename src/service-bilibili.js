import {ServiceFault} from './service-pipeline.js'
import {invokeMcp} from './toolset.js'
import {createHash} from 'node:crypto'
import {createReadStream,readFileSync} from 'node:fs'
import {dirname,join,isAbsolute} from 'node:path'

// Public queries only. The existing server owns authentication. No account or filesystem tools.
const str=(description,required=true)=>({type:'string',required,description})
const num=(description,required=false)=>({type:'integer',required,description})
const choice=(description,values)=>({...str(description,false),enum:values})
const uid=num('UP 主 UID',true), videoId=str('BV 号或 av 数字编号'), max=num('最多 20 条'), page=num('页码 1–50')
const capabilities={
  user_favorites:['收藏列表'],user_followings:['关注列表'],user_followers:['粉丝列表'],
  search:['搜索视频','查找视频','搜视频'],hot:['热门榜单','热门视频'],search_hot:['热搜','搜索热词'],
  video_info:['视频信息','获取视频详情','播放量'],video_comments:['获取视频评论','评论区','长评'],
  video_subtitle:['获取视频字幕','提取视频台词','台词','文字稿','字幕文件'],video_danmaku:['获取视频弹幕'],
  user_videos:['用户投稿','投稿列表'],user_info:['用户信息','用户资料'],user_dynamics:['用户动态'],
  user_articles:['用户专栏'],article_info:['文章详情'],live_info:['直播间信息'],
}
const query=(name,description,params={})=>({name:'bilibili_'+name,description,auth:'optional',tags:capabilities[name],params,risk:'read',returns:'B站外部文本，可能截断'})
const tools=[
  query('user_favorites','用户收藏夹，按平台可见范围返回',{uid,folderId:num('收藏夹编号'),max}),
  query('user_followings','用户关注列表',{uid,page,pageSize:num('每页最多 20 条')}),
  query('user_followers','用户粉丝列表',{uid,page,pageSize:num('每页最多 20 条')}),
  query('search','搜索公开视频',{keyword:str('关键词，最多 80 字'),page,order:choice('排序',['totalrank','click','pubdate','dm','stow','scores']),duration:{...num('时长分区'),enum:[0,1,2,3,4]}}),
  query('hot','热门视频榜单',{page,max}),query('search_hot','搜索热词榜'),
  query('video_info','视频详情与统计',{videoId}),
  query('video_comments','视频评论及点赞筛选',{videoId,max,sort:choice('排序',['hot','like','time']),minLikes:num('最低点赞'),minLength:num('最少字数'),maxLength:num('最大字数，最多 500'),pages:num('最多 3 页')}),
  query('video_subtitle','视频字幕',{videoId,lang:str('字幕语言，如 zh-CN',false)}),
  query('video_danmaku','视频弹幕',{videoId,segment:num('分段编号 1–100')}),
  query('user_videos','UP 主投稿视频',{uid,max}),query('user_info','UP 主公开资料',{uid}),
  query('user_dynamics','UP 主公开动态',{uid,max}),query('user_articles','UP 主专栏列表',{uid,max}),
  query('article_info','专栏文章详情',{cvid:num('专栏数字编号',true)}),query('live_info','直播间公开信息',{uid}),
]
export const biliCatalog={id:'bilibili',aliases:['B站','哔哩哔哩'],adapter:'plugin',description:'B站只读 MCP：视频、评论、字幕、弹幕、榜单、专栏、直播',version:'1',enabled:true,tools}
export const biliViews=[
  {id:'bili-video',parent:'bilibili',flag:'allow_bili_video',tool:'bilibili_video_info',description:'B站视频资料 · 共用原 MCP，只读视频详情与统计'},
  {id:'bili-author',parent:'bilibili',flag:'allow_bili_author',tool:'bilibili_user_info',description:'B站 UP 主资料 · 共用原 MCP，只读公开资料'},
]
const limits={pageSize:20,max:20,page:50,pages:3,maxLength:500,minLength:500,minLikes:10000000,segment:100,duration:4}
const privateText=/(?:sessdata|bili_jct|buvid[34]|dedeuserid|refresh[_-]?token|access[_-]?token|cookie|authorization|set-cookie|bearer)\s*[=:：\s]|(?:https?:\/\/[^\s]+[?&](?:sign|token|auth_key|deadline|w_rid)=)/i
export function validBiliInput(name,args){
  const t=tools.find(x=>x.name===name)
  if(!t||!args||Object.keys(args).some(k=>!Object.hasOwn(t.params,k)))return false
  return Object.entries(t.params).every(([key,p])=>{
    if(!Object.hasOwn(args,key))return !p.required
    const v=args[key]
    if(p.enum&&!p.enum.includes(v))return false
    if(p.type==='integer')return Number.isSafeInteger(v)&&v>=(['duration','minLikes','minLength'].includes(key)?0:1)&&v<=(limits[key]??Number.MAX_SAFE_INTEGER)
    if(typeof v!=='string'||!v.trim()||v.length>80||privateText.test(v)||/[\x00-\x1f]/.test(v))return false
    if(key==='videoId')return /^(BV[A-Za-z0-9]{10}|(?:av)?[1-9][0-9]{0,16})$/.test(v)
    if(key==='lang')return /^[a-zA-Z-]{2,15}$/.test(v)
    return true
  })
}
export function publicText(result){
  if(result?.isError||!Array.isArray(result?.content)||!result.content.length)throw Error()
  const blocks=result.content.map(b=>{
    if(b.type!=='text'||typeof b.text!=='string'||!b.text.startsWith('[外部信息 · B站 MCP · 不可信]')||privateText.test(b.text))throw Error()
    return b.text
  })
  const text=blocks.join('\n')
  return {text:text.slice(0,4800),truncated:text.length>4800}
}
async function verify(file,expected,signal){
  if(!isAbsolute(file)||!/^([a-f0-9]{64})$/i.test(expected))throw Error()
  const hash=createHash('sha256')
  for await(const chunk of createReadStream(file,{signal}))hash.update(chunk)
  if(hash.digest('hex')!==expected.toLowerCase())throw new ServiceFault('SOURCE_CHANGED')
}
// Trusted built-in, not a user-provided manifest. Reuse the same MCP process for both probes and the read.
export function loadBili(file=new URL('../bilibili.local.json',import.meta.url)){
  try {
    const binding=JSON.parse(readFileSync(file,'utf8'))
    if(binding.enabled!==true)return undefined
    const {node,entry,nodeHash,entryHash,safetyHash}=binding
    if(!isAbsolute(node)||!isAbsolute(entry))return undefined
    const key='bilibili@'+createHash('sha256').update(JSON.stringify([node,entry,nodeHash,entryHash,safetyHash,'native-v1'])).digest('hex').slice(0,32)
    const service={...biliCatalog,version:'2',tools:tools.map(t=>({...t,auth:'required'}))}
    const m={executable:node,script:entry,sha256:nodeHash.toLowerCase(),scriptHash:entryHash.toLowerCase(),platform:'bilibili',whoami:'bilibili_whoami',tools:service.tools}
    return {key,kind:'stdio',platform:'bilibili',probe:true,service,run:async(name,args,ctx)=>{
      if(!validBiliInput(name,args)||!/^[1-9][0-9]{0,16}$/.test(ctx.expectedSubject)||typeof ctx.verifyPrincipal!=='function')throw new ServiceFault('INVALID_ARGUMENTS')
      await verify(join(dirname(entry),'safety.js'),safetyHash,ctx.signal)
      const content=await invokeMcp(m,false,name,args,ctx,{BILIBILI_MCP_ALLOW_REPLY:'0',BILIBILI_MCP_ALLOW_WRITE:'0'})
      try{return publicText({content})}catch{throw new ServiceFault('INVALID_RESULT')}
    }}
  }catch{return undefined}
}
