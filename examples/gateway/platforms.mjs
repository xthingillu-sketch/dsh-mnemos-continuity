// Write only to a NEW staging directory. No account grants and no subprocesses.
import {mkdirSync,readFileSync,writeFileSync,realpathSync} from 'node:fs'
import {resolve,join,dirname} from 'node:path'
import {digest,save} from './generate.mjs'
const read=name=>readFileSync(new URL(name,import.meta.url),'utf8')
const [platform,destination,...args]=process.argv.slice(2)
if(!destination||!['github','bili','douyin','douyin-write'].includes(platform)||args.length!==2)throw Error('platform NEW_DIR executable entry-or-public-id')
const root=resolve(destination),exe=realpathSync(args[0])
const input=platform==='github'?args[1]:realpathSync(args[1])
if(platform==='github'&&!/^[1-9][0-9]+$/.test(input))throw Error('public numeric user id required')
mkdirSync(root,{recursive:false})
if(platform==='github'){
  save(root,'github.local.json',{uid:input,exe,sha:digest(exe)})
}else{
  const kind=platform==='bili'?'bili':'douyin'
  if(platform!=='douyin-write')save(root,'modules.local.json',JSON.parse(read('modules.json.example')).filter(x=>x.id===kind))
  if(kind==='bili'){
    if(!readFileSync(input,'utf8').includes('bilibili_whoami'))throw Error('missing identity extension')
    save(root,'bilibili.local.json',{enabled:false,node:exe,entry:input,nodeHash:digest(exe),entryHash:digest(input),safetyHash:digest(join(dirname(input),'safety.js'))})
    mkdirSync(join(root,'capabilities.local'))
    for(const name of ['bili_hot_and_keywords','bili_video_and_comments','bili_author_and_posts'])save(join(root,'capabilities.local'),name+'.json',JSON.parse(read(name+'.json.example')))
  }else{
    const write=platform==='douyin-write',base=write?'douyin-write':'douyin-native'
    const script=join(root,base+'.local.py')
    const body=read(base+'.py').replace("'__REVIEWED_PATH__'",()=>JSON.stringify(input)).replace('__REVIEWED_SHA256__',digest(input))
    writeFileSync(script,body,{flag:'wx',mode:0o600})
    const binding={executable:exe,sha256:digest(exe),scriptHash:digest(script)}
    if(write)save(root,'social-write.local.json',binding)
    else save(root,'toolsets.local.json',[{id:'douyin-native',description:'抖音独立只读查询',platform:'douyin',whoami:'identity',script,...binding,tools:JSON.parse(read('douyin-tools.json.example'))}])
  }
}
console.log('Generated offline. Review and merge manually; no profile was changed.')
