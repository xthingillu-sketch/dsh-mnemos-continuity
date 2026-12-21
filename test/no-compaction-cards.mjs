import {registerHooks} from 'node:module'
import assert from 'node:assert/strict'
import {mkdtemp,readFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
// Only the host configuration builder is stubbed; run the actual event registrations and store.
const shim='data:text/javascript,'+encodeURIComponent('const chain=new Proxy(()=>chain,{get:()=>chain}); export default chain')
const hook=registerHooks({resolve(s,c,next){return s==='@deepseek-ai/schemastery'?{shortCircuit:true,url:shim}:next(s,c)}})
const base=pathToFileURL(join(process.cwd(),'src')+'/')
const {apply}=await import(new URL('index.js',base));hook.deregister()
const {MemoryStore}=await import(new URL('store.js',base))
for(const config of [{},{compactionTrial:false},{compactionTrial:true}]){
 const root=await mkdtemp(join(tmpdir(),'mnemos-retire-')),dataFile=join(root,'memory.json'),db=new MemoryStore(dataFile)
 const prior=await db.remember({summary:'早期历史记录',content:'旧材料',tags:['compaction-snapshot'],sessionId:'demo'})
 const before=await readFile(dataFile,'utf8'),handlers=[]
 apply({get:k=>k==='profileContext'?{dir:root}:undefined,effect(){},on(k,fn){if(k==='session/event')handlers.push(fn)},logger:{warn:console.warn,info(){}}},{...config,dataFile,constitutionFile:join(root,'constitution.json'),heartbeatEnabled:false,reviewEnabled:false,curationEnabled:false})
 assert.ok(handlers.length>0,'other session handlers must still be registered')
 let reads=0;const session={id:'demo',async readEvents(){reads++;return [{seq:2,type:'user/message',data:{role:'user',source:{kind:'user'},content:[{type:'text',text:'请核对本月周报'}]}}]},deriveEventMessage:e=>e.data}
 for(const type of ['compaction/summary','compaction/prune'])for(const fn of handlers)await fn(session,{seq:5,type,data:{compactionId:'sample',shadowedSeqs:[2],shadowedRange:{start:2,end:2},shadowedTokenCount:73}})
 const fresh=new MemoryStore(dataFile);await fresh.load();const cards=[...fresh.memories.values()].filter(x=>x.tags.includes('compaction-snapshot'))
 console.log({config,handlers:handlers.length,reads,newCards:cards.length-1})
 assert.equal(reads,0,'unexpected replay of compacted history');assert.equal(cards.length,1);assert.equal(await readFile(dataFile,'utf8'),before);assert.equal((await fresh.open(prior.id)).detail,'旧材料')
}
