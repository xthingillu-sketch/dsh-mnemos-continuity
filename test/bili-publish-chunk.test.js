import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
const adapter=new URL('../bili-publish.local.mjs',import.meta.url)
const run=existsSync(adapter)?test:test.skip
const unit=262144,marker='MULTIPART_PUT_SUCCESS'
// No real transport: replace fetch before invoking the adapter. The clock also drives old 60s timers.
async function scenario(t,put,size=unit,threads=1){
  const {transfer,declaration}=await import(adapter)
  const video=Buffer.alloc(size);for(let i=0;i<size;i+=unit)video[i]=1+i/unit
  const input={id:'demo',m:{uid:'123',title:'demo',tid:231,tags:['a']},video,image:Buffer.alloc(18),auth:'mock',csrf:'mock'}
  const events=[],calls=[],merged=[]
  t.mock.method(globalThis,'fetch',async(url,o)=>{
    const u=new URL(url),p=u.pathname
    const ok=j=>({ok:true,json:async()=>j}),data=d=>ok({code:0,data:d})
    if(p.endsWith('/nav'))return data({mid:123,isLogin:true})
    if(p.endsWith('/archive/pre'))return data({neutral_mark:{marks:[declaration]},typelist:[{children:[{id:231}]}]})
    if(p.endsWith('/archives'))return data({arc_audits:[]})
    if(p.endsWith('/preupload'))return ok({OK:1,auth:'mock',chunk_size:unit,threads,biz_id:12,endpoint:'//upos-a.bilivideo.com',upos_uri:'upos://a.mp4'})
    if(p==='/a.mp4'&&u.searchParams.has('uploads')){calls.push('open');return ok({OK:1,upload_id:'mock'})}
    if(p==='/a.mp4'&&o.method==='PUT'){
      const n=Number(u.searchParams.get('partNumber'));calls.push(n)
      assert.equal(o.headers.Cookie,undefined);assert.equal(o.redirect,'error')
      return put(o,n,u.searchParams)
    }
    if(p==='/a.mp4'){calls.push('merge');merged.push(...JSON.parse(o.body).parts);return ok({OK:1,key:'/a.mp4'})}
    if(p.endsWith('/cover/up'))return data({url:'https://i0.hdslb.com/demo.png'})
    if(p.endsWith('/add/v3')){calls.push('submit');return data({aid:1,bvid:'BV1234567890'})}
    throw Error('unexpected destination')
  })
  return {calls,events,merged,video,go:()=>transfer({...input,handshake:async()=>{},onPart:e=>events.push(e)})}
}
function clock(t){
  t.mock.timers.enable({apis:['setTimeout']})
  t.mock.method(AbortSignal,'timeout',ms=>{const c=new AbortController();setTimeout(()=>c.abort(new DOMException('','TimeoutError')),ms);return c.signal})
  return ms=>t.mock.timers.tick(ms)
}
async function consume(o){const a=[];for await(const b of o.body)a.push(b);return Buffer.concat(a)}
run('slow continuous progress survives 120s; same bytes, one merge, one submit',async t=>{
  const tick=clock(t)
  const x=await scenario(t,async o=>{
    const body=[]
    if(Buffer.isBuffer(o.body)){tick(120000);o.signal.throwIfAborted()}
    for await(const block of o.body){body.push(block);tick(30000);o.signal.throwIfAborted()}
    assert.deepEqual(Buffer.concat(body),x.video);assert.equal(o.headers['Content-Length'],String(unit));assert.equal(o.duplex,'half')
    return new Response(marker)
  })
  await x.go();assert.deepEqual(x.calls,['open',1,'merge','submit'])
  assert.equal(x.events.at(-1).state,'confirmed');assert.equal(x.events.at(-1).bytes,unit)
})
for(const mode of ['idle','ack'])run('bounded '+mode+' timeout; never replay an ambiguous PUT',async t=>{
  const tick=clock(t)
  const x=await scenario(t,async o=>{
    if(mode==='ack')await consume(o)
    const limit=mode==='ack'?120000:90000
    tick(limit-1);assert.equal(o.signal.aborted,false);tick(1);o.signal.throwIfAborted()
    throw Error('timer did not fire')
  })
  await assert.rejects(x.go(),{name:'TimeoutError'});assert.deepEqual(x.calls,['open',1]);assert.equal(x.events.at(-1).state,mode+'_timeout')
})
run('two workers max; out-of-order completion still merges sequentially with exact last range',async t=>{
  const n=unit*4+17;let active=0,peak=0
  const x=await scenario(t,async(o,k,q)=>{
    peak=Math.max(++active,peak);const b=await consume(o),start=(k-1)*unit
    assert.equal(Number(q.get('start')),start);assert.equal(Number(q.get('end')),start+b.length)
    assert.equal(Number(o.headers['Content-Length']),b.length);assert.deepEqual(b,x.video.subarray(start,start+unit))
    if(k===1)await new Promise(resolve=>setImmediate(resolve));active--;return new Response('')
  },n,8)
  await x.go();assert.equal(peak,2);assert.deepEqual(x.merged.map(p=>p.partNumber),[1,2,3,4,5])
  const done=x.events.filter(e=>e.state==='confirmed');assert.equal(done.length,5);assert.notEqual(done[0].part,1)
  assert.equal(done.reduce((s,e)=>s+e.bytes,0),n)
})
run('negative acknowledgement cancels sibling and stops scheduling immediately',async t=>{
  let sibling
  const x=await scenario(t,async(o,k)=>{
    if(k===1){await consume(o);return new Response('MULTIPART_PUT_FAILED')}
    sibling=o.signal;return new Promise((_,reject)=>{o.signal.addEventListener('abort',()=>reject(o.signal.reason),{once:true});setImmediate(()=>reject(Error('sibling not cancelled')))})
  },unit*6,3)
  await assert.rejects(x.go(),{kind:'invalid_response'});assert.equal(sibling.aborted,true);assert.deepEqual(x.calls,['open',1,2])
})
run('lost reply after body consumption never causes a duplicate PUT',async t=>{
  const x=await scenario(t,async o=>{await consume(o);throw TypeError('disconnected')})
  await assert.rejects(x.go(),TypeError);assert.deepEqual(x.calls,['open',1]);assert.equal(x.events.at(-1).state,'failed')
})
run('a slow trickle still hits the hard per-part limit',async t=>{
  const tick=clock(t)
  const x=await scenario(t,async o=>{
    for await(const block of o.body){assert.ok(block.length);tick(61000);o.signal.throwIfAborted()}
    throw Error('part did not stop')
  })
  await assert.rejects(x.go(),{name:'TimeoutError'});assert.equal(x.events.at(-1).state,'part_timeout')
  assert.deepEqual(x.calls,['open',1])
})
run('Node fetch streams exact synthetic buffers over loopback, no chunked encoding or cookie',async t=>{
  const {createServer}=await import('node:http'),{once}=await import('node:events')
  const native=globalThis.fetch,received=[]
  const server=createServer(async(req,res)=>{
    let n=0;for await(const block of req)n+=block.length
    received.push({n,length:Number(req.headers['content-length']),te:req.headers['transfer-encoding'],cookie:req.headers.cookie})
    res.writeHead(200);res.write(marker.slice(0,5));res.end(marker.slice(5))
  })
  server.listen(0,'127.0.0.1');await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const size=unit*4+23
  const x=await scenario(t,o=>native('http://127.0.0.1:'+server.address().port+'/',o),size,2)
  await x.go();assert.equal(received.length,5)
  for(const r of received){assert.equal(r.n,r.length);assert.equal(r.te,undefined);assert.equal(r.cookie,undefined)}
  assert.equal(received.reduce((n,r)=>n+r.n,0),size)
})
