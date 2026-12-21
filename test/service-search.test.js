import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createServiceGateway,ollamaCatalog} from '../src/service-gateway.js'
import {biliCatalog} from '../src/service-bilibili.js'
const service='bilibili', sub='bilibili_video_subtitle'
const api=createServiceGateway({catalog:[biliCatalog,ollamaCatalog]})
const search=opts=>api({action:'search',...opts})
const names=async opts=>(await search(opts)).items?.map(x=>x.tool)
test('module only, aliases and bounded union',async()=>{
  for(const key of [service,'B站','哔哩哔哩','BILIBILI'])assert.deepEqual(await names({service:key}),biliCatalog.tools.map(t=>t.name))
  assert.deepEqual(await names({services:[service,'ollama']}),[...biliCatalog.tools,...ollamaCatalog.tools].map(t=>t.name))
})
test('purpose alone ignores service description; combined scope never widens',async()=>{
  for(const query of ['字幕','获取视频字幕','提取视频台词','视频 文字稿','subtitle',sub]){
    assert.deepEqual(await names({query}),[sub]);assert.deepEqual(await names({service,query}),[sub])
  }
  assert.deepEqual(await names({service,query:'搜索视频'}),['bilibili_search'])
  assert.deepEqual(await names({service:'ollama',query:'字幕'}),[])
  assert.deepEqual(await names({services:['B站','ollama'],query:'字幕'}),[sub])
  assert.deepEqual(await names({query:'视频翻译'}),[])
})
test('reject malformed filters, including partial unknown scope',async()=>{
  for(const input of [{},{services:[]},{service,services:[service]},{services:[service,'B站']},{services:['ollama','absent']},{service,query:'  '},{service:123}])assert.equal((await search(input)).ok,false)
})
test('custom service aliases and capability terms; pagination after filtering',async()=>{
  const module={id:'archive',aliases:['资料库'],adapter:'plugin',version:'1',description:'字幕',enabled:true,tools:Array.from({length:23},(_,i)=>({name:'item'+i,description:'馆藏',aliases:['藏品'+i],tags:['文献'],risk:'read',params:{},returns:'记录'}))}
  const call=createServiceGateway({catalog:[module,biliCatalog]});const input={action:'search',service:'资料库',query:'文献'}
  const first=await call(input);assert.equal(first.nextOffset,20);assert.equal((await call({...input,offset:first.nextOffset})).items.length,3)
  assert.equal((await call({...input,query:'藏品2'})).items[0].tool,'item2')
  assert.equal((await call({...input,query:'字幕'})).items.length,0)
  assert.equal((await createServiceGateway({catalog:[module,{...module,id:'other'}]})({action:'list'})).code,'INVALID_REGISTRY')
})
