import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,readFileSync} from 'node:fs'
const adapter=new URL('../bili-publish.local.mjs',import.meta.url)
const run=existsSync(adapter)?test:test.skip
const m={title:'试验',desc:'含 AI 生成内容',tid:231,tags:['技术'],uid:'123'}
const declaration='作者声明：该视频使用人工智能合成技术'
const fakePre={neutral_mark:{marks:[declaration]},tid_list:[{children:[{id:231}]}]}
// The live creator-center response uses typelist; the older SDK fixture uses tid_list.
run('live category shape: allow a listed child, reject hidden, malformed or stale fallback',async()=>{
  const {checkPre}=await import(adapter)
  const live={neutral_mark:fakePre.neutral_mark,typelist:[{id:188,name:'科技',children:[{id:231,name:'计算机技术',show:true}]}]}
  assert.doesNotThrow(()=>checkPre(live,m))
  assert.doesNotThrow(()=>checkPre(fakePre,m))
  for(const typelist of [[],null,{},[{id:231}],[{children:[{id:231,show:false}]}],[{children:[{id:'231'}]}],[{children:[{id:201}]}]]){
    assert.throws(()=>checkPre({...fakePre,typelist},m),{safeCode:'BILI_CATEGORY_UNAVAILABLE'})
  }
  assert.throws(()=>checkPre({...live,neutral_mark:{marks:[]}},m),{safeCode:'BILI_DECLARATION_UNAVAILABLE'})
})
const fakeStorage={OK:1,endpoint:'//upos-cs-upcdnbda2.bilivideo.com',upos_uri:'upos://demo.mp4',auth:'demo',biz_id:12,threads:3,chunk_size:262144}
async function session(t,options={}){
  const api=await import(adapter);const calls=[],hand=[],post=[];let identities=0
  // Replaces *all* fetch calls. No credentials, no live transport.
  t.mock.method(globalThis,'fetch',async (url,opt={})=>{
    const u=new URL(url),p=u.pathname,verb=opt.method??'GET';calls.push([verb,p]);assert.equal(opt.redirect,'error')
    const ok=json=>({ok:true,json:async()=>json,arrayBuffer:async()=>new ArrayBuffer(0)})
    const data=d=>ok({code:0,data:d})
    if(u.host.endsWith('.bilivideo.com')){
      assert.equal(opt.headers.Cookie,undefined);assert.equal(opt.headers['x-upos-auth'],'demo')
      if(u.searchParams.has('uploads'))return ok({OK:1,upload_id:'upload'})
      if(verb==='PUT'){for await(const b of opt.body)assert.ok(b.length>0);return ok({})}
      assert.equal(JSON.parse(opt.body).parts.length,2);return ok({OK:1,key:'/demo.mp4'})
    }
    assert.equal(opt.headers.Cookie,'fake');assert.ok(['api.bilibili.com','member.bilibili.com'].includes(u.host))
    if(p==='/x/web-interface/nav')return data({mid:++identities===options.wrongAt?456:123,isLogin:true})
    if(p==='/x/vupre/web/archive/pre')return data(options.pre??fakePre)
    if(p==='/x/web/archives')return data({arc_audits:options.duplicate||options.lateDuplicate&&identities===2?[{Archive:{title:m.title}}]:[]})
    if(p==='/preupload')return ok({...fakeStorage,...options.storage})
    if(p==='/x/vu/web/cover/up'){
      assert.deepEqual(hand,['upload']);assert.equal(opt.method,'POST')
      assert.equal(opt.body.get('csrf'),'fake');assert.match(opt.body.get('cover'),/^data:image\/png;base64,/)
      return data(options.coverReply??{url:'https://i0.hdslb.com/demo.png'})
    }
    if(p==='/x/vu/web/add/v3'){post.push(JSON.parse(opt.body));return data(options.badReceipt?{}:{bvid:'BV1234567890',aid:24})}
    throw Error('unexpected request')
  })
  const execute=()=>api.transfer({m,id:'demo',video:Buffer.alloc(265000),image:Buffer.alloc(20),auth:'fake',csrf:'fake',handshake:async(a,b)=>{hand.push(b);if(options.stop===b)throw Error('stopped')}})
  return {calls,post,hand,execute}
}
const coverEndpoint='/x/vu/web/cover/up'
for(const [kind,url,normalized] of [
  ['archive HTTPS','https://archive.biliimg.com/bfs/archive/test.jpg','https://archive.biliimg.com/bfs/archive/test.jpg'],
  ['archive relative','//ARCHIVE.BILIIMG.COM/bfs/archive/demo.png','https://archive.biliimg.com/bfs/archive/demo.png'],
  ['scheme-relative','//i0.hdslb.com/bfs/archive/abc.jpg','https://i0.hdslb.com/bfs/archive/abc.jpg'],
  ['HTTPS','https://I1.HDSLB.COM/bfs/archive/a.png?size=1','https://i1.hdslb.com/bfs/archive/a.png?size=1'],
  ['HTTP','http://i2.hdslb.com/a.png','https://i2.hdslb.com/a.png']
 ])run('approved cover precedes video, normalized once: '+kind,async t=>{
  const x=await session(t,{coverReply:{url}});await x.execute()
  const writes=x.calls.filter(([verb])=>verb!=='GET')
  assert.deepEqual(writes[0],['POST',coverEndpoint]);assert.equal(writes.filter(([,p])=>p===coverEndpoint).length,1)
  assert.deepEqual(x.hand,['upload','video','submit']);assert.equal(x.post.length,1);assert.equal(x.post[0].cover,normalized)
})
for(const [index,[field,value]] of [
  ['host','https://biliimg.com/a.png'],['host','https://i0.biliimg.com/a.png'],
  ['host','https://private.archive.biliimg.com/a.png'],['host','//archive.biliimg.com.evil.invalid/a.png'],
  ['host','https://fakearchive.biliimg.com/a.png'],['authority','https://archive.biliimg.com:443/a.png'],
  ['authority','https://archive.biliimg.com@evil.invalid/a.png'],['path','https://archive.biliimg.com/'],
  ['missing',undefined],['type',null],['type',['//i0.hdslb.com/a.png']],['type',19],
  ['scheme','data:image/png;base64,abc'],['scheme','javascript:alert(1)'],['scheme','/bfs/archive/a.png'],
  ['authority','//user:pass@i0.hdslb.com/a.png'],['authority','https://i0.hdslb.com:444/a.png'],
  ['host','//i0.hdslb.com.evil.invalid/a.png'],['host','https://evilhdslb.com/a.png'],
  ['host','https://a..hdslb.com/a.png'],['authority','https://%69.hdslb.com/a.png'],
  ['syntax','https://i0.hdslb.com/a.png\n'],['syntax','//i0.hdslb.com/a.png#fake'],
  ['syntax','//i0.hdslb.com\\@evil.invalid/a.png'],['syntax','////i0.hdslb.com/a.png'],
  ['path','//i0.hdslb.com/'],['path','https://i0.hdslb.com/../'],['syntax','']
 ].entries())run('invalid cover cannot start a video session: '+index+' '+field,async t=>{
  const coverReply=value===undefined?{image_url:'https://i0.hdslb.com/fallback.png'}:{url:value}
  const x=await session(t,{coverReply});await assert.rejects(x.execute(),{kind:'cover_'+field})
  assert.deepEqual(x.hand,['upload']);assert.deepEqual(x.calls.filter(([v])=>v!=='GET'),[['POST',coverEndpoint]])
  assert.equal(x.post.length,0)
})
run('revocation after a valid cover prevents all video transfers',async t=>{
  const x=await session(t,{stop:'video'});await assert.rejects(x.execute(),/stopped/)
  assert.deepEqual(x.hand,['upload','video']);assert.deepEqual(x.calls.filter(([v])=>v!=='GET'),[['POST',coverEndpoint]])
})
run('repeat title detected after upload still prevents submission',async t=>{
  const x=await session(t,{lateDuplicate:true});await assert.rejects(x.execute(),{safeCode:'BILI_DUPLICATE'})
  assert.deepEqual(x.hand,['upload','video']);assert.equal(x.post.length,0)
})
run('offline positive: same principal, upload then exactly one tagged submission',async t=>{
  const x=await session(t);const r=await x.execute();assert.equal(r.aid,24);assert.deepEqual(x.hand,['upload','video','submit']);assert.equal(x.post.length,1);assert.equal(x.post[0].neutral_mark,declaration);assert.equal(x.post[0].no_reprint,1);assert.equal(x.post[0].tid,231);assert.equal(x.calls.filter(([v])=>v==='PUT').length,2)
})
for(const [why,options] of Object.entries({account:{wrongAt:1},mark:{pre:{...fakePre,neutral_mark:{marks:[]}}},category:{pre:{...fakePre,tid_list:[]}},duplicate:{duplicate:true},noConsent:{stop:'upload'},foreign:{storage:{endpoint:'//example.invalid'}}}))run('no writes: '+why,async t=>{
  const x=await session(t,options);await assert.rejects(x.execute());assert.ok(x.calls.every(([v])=>v==='GET'));assert.equal(x.post.length,0)
})
for(const [why,options,count] of [['mid-transfer',{wrongAt:2},0],['second guard',{stop:'submit'},0],['bad receipt',{badReceipt:true},1],['post-check',{wrongAt:3},1]])run('no retry: '+why,async t=>{
  const x=await session(t,options);await assert.rejects(x.execute());assert.equal(x.post.length,count)
})
run('pinned media: wrong cover and changed video both stop before transport',async t=>{
  const {loadMedia}=await import(adapter)
  const {createHash}=await import('node:crypto')
  const {mkdtempSync,writeFileSync,rmSync,realpathSync,lstatSync}=await import('node:fs')
  const {join,dirname}=await import('node:path')
  const root=realpathSync(process.cwd()),dir=mkdtempSync(join(root,'.publish-media-'))
  t.after(()=>{if(dirname(dir)===root&&realpathSync(dir)===dir&&!lstatSync(dir).isSymbolicLink())rmSync(dir,{recursive:true})})
  const hash=b=>createHash('sha256').update(b).digest('hex')
  const video=Buffer.alloc(32),image=Buffer.alloc(32);video.write('ftyp',4);image.write('89504e470d0a1a0a',0,'hex')
  const params={id:'demo',manifest:{videoSHA256:hash(video),coverSHA256:hash(image)}}
  const mp4=join(dir,'demo.mp4'),png=join(dir,'demo.png')
  writeFileSync(mp4,video);writeFileSync(png,video);assert.throws(()=>loadMedia(dir,params))
  writeFileSync(png,image);const pinned=loadMedia(dir,params);assert.deepEqual(pinned,{video,image})
  writeFileSync(mp4,image);assert.throws(()=>loadMedia(dir,params));assert.deepEqual(pinned.video,video)
})
