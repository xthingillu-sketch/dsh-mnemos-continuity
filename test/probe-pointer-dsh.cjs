// Run in a fresh DSH Electron-as-Node process. Do not point this at a configured installation.
const assert = require('node:assert/strict')
const { createRequire, registerHooks } = require('node:module')
const { mkdtempSync, realpathSync, existsSync, readFileSync, promises: fsPromises } = require('node:fs')
const { join, resolve, dirname } = require('node:path')
const { tmpdir } = require('node:os')
const { pathToFileURL } = require('node:url')

async function main() {
  const installation = process.env.DSH_INSTALL_DIR
  assert(installation, 'run with the installed DSH runtime')
  const req = createRequire(join(installation, 'package.json'))
  const dt = req('@deepseek-ai/dsh-tools')
  const { ToolEntries } = req('@deepseek-ai/dsh-tools/pipeline')
  const entries = new ToolEntries('mnemos-local-probe')
  const { renderToolsSdk } = req('@deepseek-ai/dsh-tool-registry-ptc')
  const peer = pathToFileURL(req.resolve('@deepseek-ai/schemastery')).href
  const legacy = process.argv.includes('--legacy')
  const offline = process.argv.includes('--no-sqlite')
  const attachMode = process.argv.includes('--attach')
  const logMode = attachMode || process.argv.includes('--log')
  const mapMode = logMode || process.argv.includes('--map')
  const base = realpathSync(process.cwd())
  const pkg = JSON.parse(readFileSync(join(base, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'dsh-mnemos-continuity')
  for (const path of ['capabilities.local', 'modules.local.json', 'toolsets.local.json', 'bilibili.local.json', 'github.local.json']) {
    assert(!existsSync(join(base, path)), 'configured trees are out of scope')
  }
  const hooks = registerHooks({ resolve(s, context, next) {
    if (s === '@deepseek-ai/schemastery') return { shortCircuit: true, url: peer }
    if (offline && s === 'node:sqlite') throw Object.assign(new Error('deliberate SQLite absence'), {code:'ERR_UNKNOWN_BUILTIN_MODULE'})
    return next(s, context)
  } })
  const tmp = realpathSync(tmpdir())
  const root = mkdtempSync(join(tmp, 'mnemos-ref-probe-'))
  const dataFile = join(root, 'memory.json')
  try {
    const { Config, apply } = await import(pathToFileURL(resolve(base, pkg.main)).href)
    const cfg = Config({ dataFile, constitutionFile: join(root, 'constitution.json'),
      heartbeatEnabled: false, heartbeatIntervalMs: 0,
      reviewEnabled: false, curationEnabled: false, fansearchEnabled: false, externalModulesEnabled: false })
    const effects = new Map(), registered = new Map(), vars = new Map(), sections = new Map()
    const sys = { variable(name, f) { vars.set(name, f) }, section(s) { sections.set(s.name, s) } }
    const ctx = {
      get(key) { if (key === 'profileContext') return {dir: root}; if (key === 'systemPrompt') return sys },
      on() {}, effect(fn, name) { effects.set(name, fn) }, logger: {info() {}, warn() {}},
      tools: {register(tool) {
        assert(!registered.has(tool.name))
        entries.register(tool)
        if (['mnemos_open', 'mnemos_pointer', 'mnemos_remember'].includes(tool.name)) {
          dt.assertSupportedJsonSchema(tool.parameters)
          dt.assertSupportedJsonSchema(tool.output.schema)
        }
        registered.set(tool.name, tool)
      }}
    }
    apply(ctx, cfg)
    // Execute the original registration effects. No watchers, login, timers or maintenance.
    for (const [name, effect] of effects) {
      if (name === 'dsh-mnemos: system prompt section' || name?.startsWith('dsh-mnemos: mnemos_') || name === 'dsh-mnemos: self_narrative variable' || name === 'dsh-mnemos: self section') await effect()
    }
    assert.equal(sections.get('mnemos-self').text, '{{self_narrative}}')
    const render = vars.get('self_narrative')
    assert(registered.has('mnemos_open'))
    assert.equal(registered.has('mnemos_pointer'), !legacy, 'management tool registration')
    assert.equal(entries.getAll().length, registered.size)
    const sdk = renderToolsSdk([...registered.values()].map(t => ({...dt.projectToolSchema(t, true), output:t.output.schema})))
    if (!legacy) for (const text of ['mnemos_pointer:', 'expectedRev', 'resolution', 'targetId']) assert(sdk.includes(text), text)
    if (mapMode) for (const name of ['expectedKeyRev','nextCursor','currentKeyRev','keyRev','hasMore']) assert(sdk.includes(name), 'SDK missing '+name)
    if (logMode) for (const name of ['throughSeq','discussion','actorSessionId','replyTo','after']) assert(sdk.includes(name), 'SDK missing '+name)
    if (attachMode) for (const name of ['attach','attachmentPending','memoryId','memorySaved']) assert(sdk.includes(name), 'SDK missing '+name)
    async function call(name, args, who='keeper') {
      const tool = registered.get(name)
      assert.deepEqual(dt.validateJsonSchemaValue(tool.parameters, args), [], name)
      const value = await tool.execute(args, {agent:{session:{id:who}}})
      assert.deepEqual(dt.validateJsonSchemaValue(tool.output.schema, value), [], name+JSON.stringify(value))
      assert(tool.output.render(args, value).some(row => row.text?.length))
      return value
    }
    if(process.argv.includes('--teaching')) {
      const heading=sections.get('mnemos').text
      const names=[...registered.keys()].sort()
      assert.deepEqual([...new Set(heading.match(/mnemos_[a-z_]+/g))].sort(),names)
      assert(heading.length<6500)
      const topics=[...new Set(heading.match(/\b(?:memory|identity|task|gateway|maintenance|skills|start|trust)\.[a-z-]+\b/g))]
      for(const topic of [...names,...topics]){
        const answer=await call('mnemos_service',{action:'help',topic})
        assert.ok(answer.ok && answer.result.text.length>0,topic)
      }
      for (const tool of registered.values()) {dt.assertSupportedJsonSchema(tool.parameters);dt.assertSupportedJsonSchema(tool.output.schema)}
      const bad=await call('mnemos_validate',{info:' '})
      assert.equal(bad.status,'failed');assert.equal(bad.code,'INPUT_EMPTY');assert.equal(bad.validated,false)
      assert.equal((await call('mnemos_heartbeat_toggle',{})).enabled,false)
      assert.ok(dt.validateJsonSchemaValue(registered.get('mnemos_task_update').parameters,{taskId:'t',assign:'x',status:'finished'}).length)
      const rec=await call('mnemos_remember',{summary:'demo',content:'fixture',tags:['alpha','beta']})
      const replacement=await call('mnemos_remember',{summary:'new demo',content:'revised',supersedes:[rec.id]})
      assert.equal((await call('mnemos_open',{id:rec.id})).supersededBy,replacement.id)
      assert.equal((await call('mnemos_open',{id:rec.id,limit:2})).code,'INVALID_ARGS')
      const task=await call('mnemos_task_open',{goal:'isolated check'})
      const hand=await call('mnemos_task_done',{taskId:task.taskId,text:'demo'})
      assert.equal(hand.ok,true)
      assert.equal((await call('mnemos_task_close',{taskId:task.taskId,conclusion:'done'})).ok,true)
      console.log(JSON.stringify({version:pkg.version,tools:names.length,chars:heading.length,sdkChars:sdk.length,topics:topics.length,checked:names.length+topics.length}))
      return
    }
    // Run the same deterministic data through both separately loaded package roots.
    if (process.argv.includes('--remember-contract')) {
      const { createHash }=require('node:crypto')
      const memories=[]
      for (const payload of [{summary:'prior',content:'old'},{summary:'external',content:'origin',source:'external',tags:['a']},{summary:'review',content:'annotation',salience:'high',source:'validation'}]) {
        const out=await call('mnemos_remember',payload)
        assert.equal(typeof out.id,'string')
        const record=await call('mnemos_open',{id:out.id})
        for (const k of ['recency','createdAt']) delete record[k]
        const sample=[out,registered.get('mnemos_remember').output.render(payload,out),record]
        memories.push(JSON.stringify(sample).replaceAll(out.id,'<ID>'))
      }
      console.log('REMEMBER_CONTRACT',memories.length,createHash('sha256').update(JSON.stringify(memories)).digest('hex'))
      return
    }
    if (process.argv.includes('--contract')) {
      const fs = require('node:fs')
      const { createHash } = require('node:crypto')
      const uuid = n => 'abcd0000-aaaa-4aaa-8bbb-'+String(n).padStart(12,'0')
      const sample = (n, extra={}) => ({id:uuid(n),version:1,summary:'probe '+n,detail:'detail '+n,
        tags:['probe'],layer:'short',salience:'normal',sessionId:'keeper',source:'internal',
        createdAt:1700000000000,recency:1700000000000,...extra})
      const records = [sample(1),sample(2,{source:'external'}),sample(3,{source:'deprecated',supersededBy:uuid(1)}),
        sample(4,{tags:['task-graph','open','task:t-demo','task'],
          task:{id:'t-demo',goal:'test projection',assignments:[],notes:'fixture',openedAt:1700000000000,
            done:[],uses:[],links:[],lastActivityAt:1700000000000}}),
        sample(5,{source:'autobiography',layer:'permanent',category:'identity',identityStatus:'core'})]
      fs.writeFileSync(dataFile, JSON.stringify(records), {flag:"wx"})
      const values=[]
      for (const id of [...records.map(r=>r.id),uuid(6),'skill:unknown']) {
        const v = await call('mnemos_open',{id})
        const {recency,...fixed}=v
        assert.equal(v.found, records.some(r=>r.id===id))
        if (id===uuid(4)) assert(v.detail.includes('test projection') && v.detail !== 'detail 4')
        values.push([fixed, registered.get('mnemos_open').output.render({id},v)])
      }
      console.log('LEGACY_CONTRACT', values.length, createHash('sha256').update(JSON.stringify(values)).digest('hex'))
      return
    }
    if (attachMode) {
      // Dispatch through the installed pipeline as well as the local schema
      // tests below, with only synthetic identity and storage mounted.
      const { Context }=req('@deepseek-ai/cordis')
      const { NativeToolRegistry }=req('@deepseek-ai/dsh-tools/pipeline')
      const runtime=new Context()
      runtime.provide('systemPrompt',{tools(){}})
      const fiber=runtime.plugin(dt.ToolsService)
      if(fiber.inertia) await fiber.inertia
      const unroot=runtime.tools.setRoot(new NativeToolRegistry())
      const dispose=[]
      try {
        for (const key of ['mnemos_remember','mnemos_open']) dispose.push(runtime.tools.register(registered.get(key)))
        const request={summary:'native',content:'dispatch',attach:{id:'ptr:global/probe-native',action:'create',type:'ref',opId:'native'}}
        let index=0
        async function invoke(name,input,who='keeper') {
          const id=`native-${++index}`
          const batch=await runtime.tools.execute({calls:[{type:'tool_call',id,name,arguments:JSON.stringify(input)}],
            signal:new AbortController().signal,agent:{session:{id:who}}})
          assert.equal(batch.results.length,1)
          assert.equal(batch.results[0].callId,id)
          const result=batch.results[0].result
          assert.equal(result.isError,false,JSON.stringify(result))
          assert.equal(result.content[0].type,'text')
          assert.deepEqual(dt.validateJsonSchemaValue(registered.get(name).output.schema,result.value),[])
          return result.value
        }
        assert.equal((await invoke('mnemos_remember',request,'')).code,'UNAVAILABLE')
        const first=await invoke('mnemos_remember',request)
        if (offline) assert.equal(first.code,'STORE_UNAVAILABLE')
        else {
          assert.equal(first.ok,true,JSON.stringify(first))
          assert.deepEqual(await invoke('mnemos_remember',request),first)
          assert.equal((await invoke('mnemos_open',{id:request.attach.id},'other')).id,first.id)
          assert.equal((await invoke('mnemos_remember',{...request,summary:'changed'})).code,'OP_REUSED')
        }
        console.log('NATIVE_ATTACH',index,offline?'offline':'online')
      } finally {
        for(const remove of dispose.reverse()) await remove()
        await unroot()
        await fiber.dispose()
      }
    }
    const remember = (summary,fields={})=>call('mnemos_remember',{summary,content:summary,...fields})
    const old = await remember('first record')
    const newer = await remember('second record',{source:'external'})
    const open = id => call('mnemos_open',{id})
    assert.equal((await open(old.id)).detail, 'first record')
    assert.deepEqual(await open('absent'), {found:false})
    if (legacy) { console.log('Legacy baseline:', registered.size, 'entries; UUID OK; no Ref'); return }
    const id='ptr:global/window/demo'
    const create = {action:'create',type:'ref',id,target:old.id,opId:'init'}
    const manage = (args,who)=>call('mnemos_pointer',args,who)
    const schema = registered.get('mnemos_pointer').parameters
    assert(dt.validateJsonSchemaValue(schema,{...create,maintainer:true}).length > 0)
    assert.equal((await manage(create,'')).code,'UNAVAILABLE')
    const first = await manage(create, 'other')
    if (attachMode) {
      const base = {summary:'P4 real tool',content:'synthetic P4 record',source:'external'}
      const address = 'ptr:global/compound'
      const req = {...base,attach:{action:'create',type:'ref',id:address,opId:'host/create'}}
      const tool = registered.get('mnemos_remember')
      const count = () => JSON.parse(readFileSync(dataFile,'utf8')).length
      const prior = count()
      const denied = await call('mnemos_remember',req,'')
      assert.deepEqual(denied,{ok:false,code:'UNAVAILABLE',attachmentPending:false})
      assert.equal(count(),prior)
      const saved = await call('mnemos_remember',req)
      if (offline) {
        assert.equal(saved.code,'STORE_UNAVAILABLE')
        assert.equal(count(),prior)
      } else {
        assert.equal(saved.ok,true,JSON.stringify(saved))
        assert.equal(saved.attachmentPending,false)
        assert.equal(saved.attachment.targetId,saved.id)
        assert.equal(saved.id,saved.memoryId)
        assert.equal((await open(address)).source,'external')
        assert.deepEqual(await call('mnemos_remember',req),saved)
        assert.equal((await call('mnemos_remember',{...req,content:'reused'})).code,'OP_REUSED')
        assert.equal(count(),prior+1)
        const next=await remember('replacement',{attach:{id:address,action:'set',expectedRev:1,opId:'host/set'}})
        assert.equal(next.attachment.rev,2)
        assert.equal((await open(address+'@1')).id,saved.id)
        assert.deepEqual(await call('mnemos_remember',req),saved)
        assert.equal((await open(address)).id,next.id)
        const id='ptr:global/compound-map'
        assert((await manage({action:'create',type:'map',id,opId:'host/map'})).ok)
        const put=await remember('put',{attach:{id,action:'put',key:'卡',expectedKeyRev:0,opId:'host/put'}})
        assert.equal(put.attachment.keyRev,1)
        assert.equal((await open(id+'#卡')).id,put.id)
        const {taskId}=await call('mnemos_task_open',{goal:'P4 composite host'})
        const room=`ptr:task/${taskId}/discussion`
        assert((await manage({action:'create',type:'log',id:room,opId:'host/room'})).ok)
        const post={...base,taskId,tags:['task:'+taskId],attach:{id:room,action:'append',opId:'host/post'}}
        const item=await call('mnemos_remember',post)
        assert.equal(item.attachment.seq,1)
        assert.equal((await open(room+'#1')).id,item.id)
        assert.equal((await call('mnemos_task_close',{taskId,conclusion:'complete'})).discussion.throughSeq,1)
        assert.deepEqual(await call('mnemos_remember',post),item)
        assert.equal((await call('mnemos_remember',{...post,attach:{...post.attach,opId:'late'}})).code,'CLOSED')
      }
      assert(dt.validateJsonSchemaValue(tool.parameters,{...req,attach:{...req.attach,target:old.id}}).length>0)
    }
    if (offline) {
      assert.equal(first.code,'STORE_UNAVAILABLE')
      if (mapMode) assert.equal((await manage({action:'create',type:'map',id:'ptr:global/empty',opId:'missing'})).code,'STORE_UNAVAILABLE')
      assert.equal((await open(id)).found,false)
      if (logMode) {
        const opened = await call('mnemos_task_open',{goal:'offline fallback'})
        const thread = `ptr:task/${opened.taskId}/discussion`
        assert.equal((await manage({action:'create',type:'log',id:thread,opId:'log-absent'})).code,'STORE_UNAVAILABLE')
        assert.equal((await call('mnemos_task_close',{taskId:opened.taskId,conclusion:'no logs'})).ok,true)
      }
      assert.equal((await open(old.id)).id,old.id)
      console.log('SQLite unavailable: Ref rejected; UUID still readable'); return
    }
    assert.equal(first.rev,1,JSON.stringify(first))
    const short='ptr:session/shared'
    const own=await manage({...create,id:short,opId:'mine'},'author')
    const readable='ptr:session-id/'+own.pointerId
    assert.equal((await open(readable)).id,old.id)
    assert.equal((await open(short)).code,'UNAVAILABLE')
    assert.equal((await manage({action:'close',id:readable,opId:'not-writer',expectedRev:1})).code,'UNAVAILABLE')
    const hook = '测试时读取，换版时核对 open:'+id
    await remember(hook,{source:'autobiography',category:'identity',identityStatus:'core',tags:['identity-pointer']})
    const before = render()
    assert(before.includes(hook))
    const snapshot = readFileSync(dataFile)
    assert.equal((await open(id)).id,old.id)
    const set = {action:'set',id,target:newer.id,expectedRev:1,opId:'move'}
    const moved = await manage(set)
    assert.equal(moved.rev,2)
    assert.deepEqual(await manage(set),moved)
    assert.equal((await manage({...set,opId:'stale'})).code,'CONFLICT')
    const next = await open(id)
    assert.equal(next.source,'external')
    assert.equal(next.id,newer.id)
    assert.equal(next.resolution.rev,2)
    assert.equal((await open(id+'@1')).id,old.id)
    assert.equal((await manage({action:'history',id})).items.length,2)
    assert.deepEqual(readFileSync(dataFile),snapshot)
    assert.equal(render(),before)
    assert(!before.includes('未进本段') && !before.includes('尚未注入'))
    if (mapMode) {
      const map = 'ptr:global/demo/threads'
      const init = {action:'create', type:'map', id:map, opId:'m-init'}
      const key='视频'
      const put=(name,target,expectedKeyRev,opId)=>({action:'put',key:name,id:map,target,expectedKeyRev,opId})
      assert.equal((await manage(init, 'editor')).rev, 1)
      assert.equal((await manage(init)).code, 'CONFLICT')
      assert.equal((await manage(put('数学',old.id,0,'m-1'),'other')).keyRev,1)
      const r=await manage(put(key,newer.id,0,'m-2'),'editor')
      assert.equal(r.rev,3,JSON.stringify(r))
      assert.equal((await manage({action:'close',id:map,opId:'m-close',expectedRev:2},'editor')).code,'CONFLICT')
      const batch=await call('mnemos_open',{id:map,limit:1})
      assert.equal(batch.kind,'collection')
      assert(batch.found && batch.hasMore && batch.nextCursor && !batch.detail)
      assert.equal(batch.items[0].source,'external')
      assert.equal(batch.items[0].key,key)
      assert(!Object.hasOwn(batch.items[0],'detail'))
      assert.equal((await open(map+"#"+key)).id,newer.id)
      assert.deepEqual(readFileSync(dataFile),snapshot)
      assert.equal(render(),before)
      const task = await call('mnemos_task_open',{goal:'synthetic evidence, P2'})
      assert(task.ok)
      const card = await remember('result',{taskId:task.taskId,tags:['task:'+task.taskId]})
      const cite = ids => call('mnemos_task_cite',{taskId:task.taskId,ids})
      assert.equal((await cite([map+'#'+key, map])).ok,false)
      assert.equal((await open(task.graphId)).task.uses.length,0)
      assert.equal((await cite([map+'#'+key,id+'@1'])).added,2)
      assert.equal((await manage(put(key,card.id,1,'m-3'),'editor')).rev,4)
      const more=await call('mnemos_open',{id:map,limit:1,cursor:batch.nextCursor})
      assert.deepEqual([more.rev,more.items[0].key,more.hasMore],[3,'数学',false])
      const done = await call('mnemos_task_done',{taskId:task.taskId,text:'pinned output',memoryId:map+'@4#'+key})
      assert.equal(done.ok,true,JSON.stringify(done))
      assert.equal((await manage(put(key,old.id,2,'m-4'),'editor')).rev,5)
      const graph=(await open(task.graphId)).task
      assert.equal(graph.uses[0].id,newer.id)
      assert.equal(graph.uses[0].evidence.targetId,newer.id)
      assert.equal(graph.uses[0].evidence.rev,3)
      assert.equal(graph.uses[1].id,old.id)
      assert.equal(graph.done[0].id,card.id)
      assert.equal(graph.done[0].evidence.rev,4)
      assert(graph.done[0].evidence.digest)
      assert.equal((await open(map+"#"+key)).id,old.id)
      assert.equal((await open(map+"@3#"+key)).id,newer.id)
      assert.equal(render(),before)
    }
    if (logMode) {
      const result = await call('mnemos_task_open',{goal:'synthetic task log',assignments:[{id:'critique',task:'test the claim'}]})
      assert.equal(result.ok,true)
      const {taskId,graphId} = result
      const thread = `ptr:task/${taskId}/discussion`
      const act = (args,who) => manage({id:thread,...args},who)
      const bind = await call('mnemos_task_update',{taskId,assign:'critique',workerSessionId:'critic',status:'pending'})
      assert.equal(bind.ok,true)
      const first = await act({action:'create',type:'log',opId:'log-init'})
      assert.equal(first.rev,1,JSON.stringify(first))
      const subject = await remember('an idea',{taskId})
      const rebuttal = await call('mnemos_remember',{taskId,tags:[`task:${taskId}`,'scratch'],summary:'a counterexample',content:'not the final answer',source:'external'},'critic')
      const correction = await remember('an amended claim',{taskId})
      assert.equal((await act({action:'append',target:subject.id,opId:'idea'})).seq,1)
      const answer = {action:'append',target:rebuttal.id,opId:'check',replyTo:1}
      assert.equal((await act(answer,'random-session')).code,'UNAVAILABLE')
      const posted = await act(answer,'critic')
      assert.equal(posted.seq,2,JSON.stringify(posted))
      assert.deepEqual(await act(answer,'critic'),posted)
      const rejected = await call('mnemos_task_update',{taskId,assign:'critique',status:'done',handoffId:rebuttal.id})
      assert.equal(rejected.ok,false)
      const image = readFileSync(dataFile)
      const slice = await call('mnemos_open',{id:thread,after:0,limit:1},'critic')
      assert.equal(slice.throughSeq,2)
      assert(slice.hasMore && slice.nextCursor)
      assert.equal((await act({action:'append',target:correction.id,opId:'verify',replyTo:2})).seq,3)
      const second = await call('mnemos_open',{id:thread,cursor:slice.nextCursor},'critic')
      assert.deepEqual(second.items.map(row=>row.seq),[2])
      assert.equal(second.hasMore,false)
      assert.equal(second.items[0].source,'external')
      assert.equal(second.items[0].actorSessionId,'critic')
      assert.equal(second.items[0].replyTo,1)
      assert(!Object.hasOwn(second.items[0],'detail'))
      const delta = await call('mnemos_open',{id:thread,after:slice.throughSeq})
      assert.deepEqual(delta.items.map(row=>row.seq),[3])
      const outsider = await call('mnemos_open',{id:thread,cursor:slice.nextCursor},'random-session')
      assert.deepEqual(outsider.items.map(x=>x.seq),[2])
      assert.equal((await call('mnemos_open',{id:thread+'@3#2'},'random-session')).id,rebuttal.id)
      const single = await open(thread+'@3#2')
      assert.equal(single.id,rebuttal.id)
      assert.equal(single.resolution.seq,2)
      assert.equal(single.detail,'not the final answer')
      assert.deepEqual(readFileSync(dataFile),image)
      assert.equal((await call('mnemos_task_cite',{taskId,ids:[thread+'#2']})).added,1)
      assert.equal((await call('mnemos_task_done',{taskId,text:'amended',memoryId:thread+'#3'})).ok,true)
      const packet = await call('mnemos_task_handoff',{taskId,assign:'critique',summary:'checked',content:'separate signed receipt'},'critic')
      assert(packet.ok && packet.handoffId)
      assert.equal((await call('mnemos_task_update',{taskId,assign:'critique',status:'done',handoffId:packet.handoffId})).ok,true)
      const closed = await call('mnemos_task_close',{taskId,conclusion:'synthetic verified'})
      assert.equal(closed.ok,true,JSON.stringify(closed))
      assert.equal(closed.discussion.throughSeq,3)
      assert.equal(closed.discussion.closed,true)
      assert.equal((await act({action:'append',target:correction.id,opId:'late'})).code,'CLOSED')
      const frozen = await act({action:'freeze'})
      assert.equal(frozen.throughSeq,3)
      const graph = (await open(graphId)).task
      assert.equal(graph.discussion.pointerId,first.pointerId)
      assert.equal(graph.uses[0].id,rebuttal.id)
      assert.equal(graph.uses[0].evidence.seq,2)
      assert.equal(graph.done[0].evidence.seq,3)
      assert.equal((await open(rebuttal.id)).found,true)
      assert.equal(render(),before)
    }
    assert.equal((await manage({action:'close',id,opId:'end',expectedRev:2})).rev,3)
    assert.equal((await open(id)).code,'CLOSED')
    assert.equal((await open(newer.id)).id,newer.id)
    console.log(JSON.stringify({node:process.version,host:req('./package.json').version,version:pkg.version,registered:registered.size,ref:true,map:mapMode,taskLog:logMode,attach:attachMode,sdk:true,permission:true,unchangedMemory:true,stablePrompt:true}))
  } finally {
    hooks.deregister()
    assert.equal(dirname(realpathSync(root)), tmp)
    assert.equal(realpathSync(root),root)
    assert(root.startsWith(join(tmp,'mnemos-ref-probe-')))
    await fsPromises.rm(root,{recursive:true,force:true,maxRetries:8,retryDelay:100})
  }
}
main().then(()=>console.log('PROBE_OK')).catch(e=>{console.error(e);process.exit(1)})
