// Read only the packaged manual. Never resolve user text as a path or execute an example.
import {readFileSync} from 'node:fs'
const fail=(code,reason)=>({ok:false,code,reason})
let cached
function index(){
  if(cached)return cached
  const groups=new Map(),entries=new Map(),aliases=new Map()
  let group,current,fence=false
  // The quick-start manual is the stable source for most help cards.  The
  // skill-body contract has its own shipped document; skipping the old
  // `skills` group keeps a single live source instead of teaching both the
  // retired staging flow and the versioned skill body at once.
  function ingest(md,skipGroup){
    let skipping=false
    for(const line of md.replaceAll('\r','').split('\n')){
      if(/^```/.test(line))fence=!fence
      const m=!fence&&/^(##|###) `([a-z][a-z0-9.-]*)` (.+)$/.exec(line)
      if(m){
        const [,level,topic,title]=m
        if(level==='##'){
          current=null
          if(topic===skipGroup){skipping=true;group=null;continue}
          skipping=false
          if(groups.has(topic))throw Error()
          group=topic;groups.set(topic,{topic,title});continue
        }
        if(skipping)continue
        if(entries.has(topic)||groups.has(topic))throw Error()
        current=null
        if(!group||!topic.startsWith(group+'.'))throw Error()
        current={topic,title,group,keys:'',lines:[]};entries.set(topic,current);const short=topic.slice(group.length+1);if(!aliases.has(short))aliases.set(short,topic);else aliases.set(short,null);continue
      }
      if(skipping||!current)continue
      if(!fence&&line.startsWith('<!-- help: ')&&line.endsWith(' -->')){
        current.keys=line.slice(11,-4)
        for(const word of current.keys.split(' '))if(word.startsWith('mnemos_')){if(aliases.has(word))throw Error();aliases.set(word,current.topic)}
      }else current.lines.push(line)
    }
  }
  ingest(readFileSync(new URL('../AI快速入门.md',import.meta.url),'utf8'),'skills')
  ingest(readFileSync(new URL('../docs/技能体.md',import.meta.url),'utf8'))
  if(fence||!groups.size||!entries.size)throw Error()
  for(const item of entries.values()){item.text=item.lines.join('\n').trim();delete item.lines;if(!item.text||item.text.length>1800)throw Error()}
  cached={groups,entries,aliases};return cached
}
function page(rows,offset){
  const items=rows.slice(offset,offset+8).map(({topic,title})=>({topic,title}))
  return {ok:true,items,...(offset+8<rows.length?{nextOffset:offset+8}:{}),...(!items.length?{reason:rows.length?'已到目录末尾。':'无匹配。缩短关键词，或只传 action:help 查看分类。'}:{})}
}
export function help(input){
  const {topic,query,offset=0}=input
  if(Object.keys(input).some(k=>!['action','topic','query','offset'].includes(k))||!Number.isSafeInteger(offset)||offset<0||
     topic!==undefined&&(typeof topic!=='string'||!/^[a-z0-9_.-]{1,80}$/.test(topic))||
     query!==undefined&&(typeof query!=='string'||!query.trim()||query.length>128))return fail('INVALID_INPUT','help 只接受 topic（小写英文、数字、点、横线或下划线，1–80）、非空 query（≤128）和目录 offset（非负整数）。')
  try{
    const {groups,entries,aliases}=index()
    const key=groups.has(topic)?topic:aliases.get(topic)??topic,leaf=entries.get(key)
    if(leaf){
      if(query!==undefined||offset!==0)return fail('INVALID_INPUT','精确读取只传 topic。')
      return {ok:true,result:{topic:key,title:leaf.title,text:leaf.text}}
    }
    if(topic!==undefined&&!groups.has(topic)){
      const options=aliases.get(topic)===null?[...entries.keys()].filter(k=>k.endsWith("."+topic)):[]
      return fail('UNKNOWN_TOPIC',options.length?'短名有歧义，请指定 '+options.join(' 或 '):'主题不存在。用 query 查关键词，或省略 topic 查看目录。')
    }
    if(topic===undefined&&query===undefined)return page([...groups.values()],offset)
    // Normalize only discovery text. Never rewrite a topic, tool argument, or pointer.
    const normalized=query?.toLowerCase().replace(/[，。！？、；,?!;]+/gu," ").trim()
      .replace(/^(?:请问|我想|如何|怎样|怎么|请帮我)+\s*/u,"")
    const words=normalized?.split(/\s+/).filter(Boolean)??[]
    if(query!==undefined&&!words.length)return page([],offset)
    const matches=[]
    for(const row of entries.values()){
      if(topic&&row.group!==topic)continue
      const fields=[row.topic,row.title,row.keys,row.text].map(x=>x.toLowerCase())
      const ranks=words.map(w=>fields.findIndex(x=>x.includes(w)))
      if(ranks.includes(-1))continue
      const exact=words.length===1&&fields[2].split(/\s+/).includes(words[0])
      const score=ranks.reduce((sum,n)=>sum+4-n,0)+(aliases.get(query)===row.topic?20:0)+(exact?4:0)
      matches.push({topic:row.topic,title:row.title,score})
    }
    matches.sort((a,b)=>b.score-a.score);return page(matches,offset)
  }catch{return fail('HELP_UNAVAILABLE','未能读取随包手册。检查安装完整性；不要改用外部来源替代。')}
}
