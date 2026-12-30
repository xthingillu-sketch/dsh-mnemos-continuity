import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
const read=name=>readFileSync(new URL('../'+name,import.meta.url),'utf8')
test('native settings page matches active volatile fields, scopes and staged inputs',()=>{
  const manifest=JSON.parse(read('package.json'))
  assert.equal(manifest.exports['./client'],'./client.js')
  let mod,page,fields=[],disposed=0;const pages=new Map()
  runInNewContext(read('client.js'),{window:{__ModuleLoader__:{load:m=>{mod=m}}}})
  assert.equal(mod.id,manifest.name)
  class Model{constructor(scope,specs){fields.push(...specs)}bind(fn){return fn()}shell(){return {available:true,writable:true}}field(key){return {text:String(['externalModulesEnabled','allow_bilibili'].includes(key))}}actions(){return {}}dispose(){disposed++}}
  const number=field=>({field,parse:t=>t?{kind:'set',value:Number(t)}:{kind:'clear'}})
  const entry=mod.factory(name=>name==='react'?{useState:x=>[x,()=>{}],createElement:(type,props,...children)=>({type,props,children})}:{SettingsFormModel:Model,settingsNumberField:number,settingsTextField:field=>({field}),SettingsForm:'Form',SettingsValueField:'Field',Switch:'Switch'})
  let stop
  entry.apply({remote:{credentials:{}},effect:f=>{stop=f()},configForms:{get:id=>assert.equal(id,'dsh-mnemos'),whileServed:(ids,f)=>f(new Set(['dsh-mnemos']))},slots:{inject:(key,f)=>f(),register:(s,component)=>{pages.set(s.id,component({useMnemosForm:()=>s.inject().hooks.mnemosForm}));return ()=>{}}}})
  assert.equal(pages.size,3)
  const render=id=>{const p=pages.get(id);return p.type(p.props)}
  page=render('mnemos');assert.equal(page.type,'Form')
  const ext=render('mnemos-external');assert.equal(ext.type,'div');assert.equal(ext.props?.onSave,undefined)
  const flatten=node=>[node,...(node?.children??[]).flatMap(flatten)]
  assert.equal(flatten(page).filter(x=>x?.type==='Switch').length,5)
  assert.equal(flatten(ext).filter(x=>x?.type==='Switch').length,1)
  assert.doesNotMatch(read('client.js'),/bili-primary|biliExpectedUid|allow_bili/)
  assert.ok(!flatten(page).some(x=>x?.props?.key==='vault'))
  assert.ok(!flatten(ext).some(x=>x?.props?.key==='vault'))
  const center=render('mnemos-credentials')
  for(const key of ['shared','operations','vault'])assert.ok(flatten(center).some(x=>x?.props?.key===key))
  for(const key of ['npm-login','github'])assert.ok(!flatten(center).some(x=>x?.props?.key===key))
  assert.equal(flatten(page).filter(row=>row?.type==='Field').length,21)
  assert.equal(flatten(page).filter(x=>x?.type==='section').length,5)
  const advanced=center.children.find(x=>x?.props?.key==='advanced')
  assert.equal(advanced.type,'details');assert.ok(!advanced.props.open)
  assert.deepEqual(advanced.children.filter(x=>x?.type==='details').map(x=>x.props.key),['operations','shared','vault'])
  assert.equal(center.children.findIndex(x=>x?.props?.key==='native-identities')<center.children.indexOf(advanced),true)
  assert.ok(!flatten(ext).some(x=>x?.props?.['aria-label']==='Ollama 模块'))
  const schemaKeys=read('src/index.js').split('\n').filter(line=>line.includes('.volatile()')&&!/(gateway(Ollama|Npm)|github(Directory|Enabled|Grants|Status|Sync)|nativeIdentities|toolsetDisplay|toolsetImports|toolsetGrants|integrationCards|accountGroups|biliExpectedUid|accountProfiles|npmIdentityDirect|operationSlots|operationDirect|credential(Slots|Rules)|shared(Slots|Disabled|Rules|Bindings)):/.test(line)).map(line=>line.trim().split(':')[0])
  assert.equal(schemaKeys.sort().join(','),fields.map(f=>f.field).sort().join(','))
  const keys=fields.map(x=>x.field);assert.equal(new Set(keys).size,31)
  assert.ok(keys.includes('missMaxPerCycle'))
  for(const key of ['curationProvider','curationModel','curationFailureCooldownMinutes']) assert.ok(keys.includes(key),key)
  for(const key of ['curationProvider','curationModel','curationFailureCooldownMinutes']) assert.match(read('client.js'),new RegExp('\\["自动整理","'+key+'"'))
  const cooldown=fields.find(f=>f.field==='curationFailureCooldownMinutes')
  assert.equal(cooldown.parse('0'),undefined)
  assert.equal(cooldown.parse('1.5'),undefined)
  assert.equal(cooldown.parse('60').value,60)
  for(const k of ['serviceCatalog','constitutionFile','fansearchEmbeddingKeyFile','dataFile','externalSkillWriteBack'])assert.ok(!keys.includes(k))
  const age=fields.find(f=>f.field==='archiveMinAgeMs');assert.equal(age.parse('-1'),undefined);assert.equal(age.parse('1.5'),undefined);assert.equal(age.parse('0').value,0)
  assert.equal(fields.find(f=>f.field==='reviewEnabled').parse('false').value,false)
  stop();assert.equal(disposed,3)
})
test('credential component uses only scoped host API, confirms deletion and reports fallback',async()=>{
  let mod,tree,store=[],cursor=0,effect,configured=false,source,malformed=false;const writes=[]
  const react={createElement:(type,props,...children)=>({type,props,children}),useState:x=>{const i=cursor++;if(!(i in store))store[i]=x;return [store[i],v=>{store[i]=v}]},useRef:x=>{const i=cursor++;return store[i]??={current:x}},useEffect:fn=>{effect=fn}}
  runInNewContext(read('client.js'),{window:{__ModuleLoader__:{load:m=>{mod=m}}}})
  const api={describe:async([ref])=>({ok:true,value:{[ref]:{configured,writable:true,source,masked:'never-show'}}}),set:async(ref,v)=>{assert.equal(v,'synthetic');configured=true;source='file';writes.push(ref);return {ok:true}},unset:async ref=>{writes.push(ref);source='env';return {ok:true}}}
  class Model{bind(fn){return fn()}shell(){return {available:true,writable:true}}field(){return {text:'true'}}actions(){return {}}}
  const ui=mod.factory(n=>n==='react'?react:{SettingsFormModel:Model,settingsTextField:()=>({}),settingsNumberField:()=>({}),Button:'btn',SettingsSecretField:'secret'})
  const scope={getSnapshot:()=>({revision:1,value:{credentialSlots:[malformed?'invalid':'demo:main']}}),mutate:()=>assert.fail('secret must not enter ordinary settings')}
  ui.apply({remote:{credentials:api},effect:fn=>fn(),configForms:{get:()=>scope,whileServed:(ids,fn)=>fn(new Set(ids))},slots:{inject:(id,fn)=>fn(),register:(s,fn)=>{if(s.id==='mnemos-credentials')tree=fn({useMnemosForm:()=>s.inject().hooks.mnemosForm});return ()=>{}}}})
  tree=tree.type(tree.props)
  const vault=tree.children.find(c=>c?.props?.key==='advanced').children.find(c=>c?.props?.key==='vault').children[1]
  const render=()=>{cursor=0;return vault.type(vault.props)}
  const row=render().children.at(-1);malformed=true;assert.equal(render().type,'p');store=[]
  const draw=()=>{cursor=0;return row.type(row.props).children.filter(Boolean)}
  const click=label=>draw().find(c=>c.children?.includes(label)).props.onClick()
  draw();effect();await new Promise(r=>setImmediate(r));draw().find(c=>c.type==='secret').props.onEdit('synthetic')
  await click('保存凭据');assert.deepEqual(writes,['MNEMOS_SVC_DEMO___MAIN']);assert.doesNotMatch(JSON.stringify(draw()),/synthetic|never-show/)
  await click('删除凭据');assert.equal(writes.length,1);await click('确认删除本地凭据');assert.equal(writes.length,2)
  assert.match(JSON.stringify(draw()),/其他来源/)
})
test('native rule editor replaces only same-service default and fences writes',async()=>{
  let mod,tree;const calls=[]
  const react={createElement:(type,props,...children)=>({type,props,children}),useState:x=>[x===null?{configured:true}:x,()=>{}],useRef:x=>({current:x}),useEffect:()=>{}}
  runInNewContext(read('client.js'),{window:{__ModuleLoader__:{load:m=>{mod=m}}}})
  class Model{bind(fn){return fn()}shell(){return {available:true,writable:true}}field(){return {text:'true'}}actions(){return {}}}
  const ui=mod.factory(n=>n==='react'?react:{SettingsFormModel:Model,settingsTextField:()=>({}),settingsNumberField:()=>({}),Button:'btn',Switch:'switch'})
  const scope={getSnapshot:()=>({writable:true,revision:7,value:{credentialSlots:['demo:t1'],credentialRules:['demo:t2:default','other:t2:default']}}),mutate:async(ops,rev)=>{calls.push([ops,rev]);return true}}
  ui.apply({remote:{credentials:{}},effect:f=>f(),configForms:{get:()=>scope,whileServed:(_,f)=>f(new Set(['dsh-mnemos']))},slots:{inject:(_,f)=>f(),register:(s,f)=>{if(s.id==='mnemos-credentials')tree=f({useMnemosForm:()=>s.inject().hooks.mnemosForm});return ()=>{}}}})
  const vault=tree.type(tree.props).children.find(c=>c?.props?.key==='advanced').children.find(c=>c?.props?.key==='vault').children[1]
  const flat=n=>Array.isArray(n)?n.flatMap(flat):[n,...(n?.children??[]).flatMap(flat)]
  const row=vault.type(vault.props).children.at(-1)
  const policy=flat(row.type({...row.props,api:{}})).find(n=>n?.type?.name==='Permissions')
  assert.ok(policy)
  const local=flat(policy.type({name:'demo:t1',scope,locked:false}));await local.find(n=>n?.props?.label==='作为该服务默认账号').props.onChange(true)
  assert.equal(calls[0][1],7);assert.equal(calls[0][0][0].value.join(','),'other:t2:default,demo:t1:default')
})
test('shared center views edit one revision-fenced relationship',async()=>{
  let mod,tree;const calls=[]
  const react={createElement:(type,props,...children)=>({type,props,children}),useState:x=>[x,()=>{}]}
  runInNewContext(read('client.js'),{window:{__ModuleLoader__:{load:m=>{mod=m}}}})
  class Model{bind(fn){return fn()}shell(){return {available:true,writable:true}}field(){return {text:'true'}}actions(){return {}}}
  const ui=mod.factory(n=>n==='react'?react:{SettingsFormModel:Model,settingsTextField:()=>({}),settingsNumberField:()=>({}),Button:'btn',Switch:'switch'})
  const value={sharedSlots:['media:main'],sharedBindings:['stats:media:main'],sharedRules:['stats:media:main:default']}
  const scope={getSnapshot:()=>({writable:true,revision:4,value}),mutate:async(ops,rev)=>{assert.equal(rev,4);for(const op of ops)value[op.path[0]]=op.value;return true}}
  const modules=['reader','stats'].map(id=>({id,type:'media',tools:['lookup'],enabled:true}))
  ui.apply({remote:{credentials:{}},effect:f=>f(),configForms:{describe:()=>({getSnapshot:()=>({view:{namespaces:[{ns:'dsh-mnemos',schema:{refs:{a:{meta:{mnemosModules:modules}}}}}]}})}),get:()=>scope,whileServed:(_,f)=>f(new Set(['dsh-mnemos']))},slots:{inject:(_,f)=>f(),register:(s,f)=>{if(s.id==='mnemos-credentials')tree=f({useMnemosForm:()=>s.inject().hooks.mnemosForm});return ()=>{}}}})
  const vault=tree.type(tree.props).children.find(c=>c?.props?.key==='advanced').children.find(c=>c?.props?.key==='shared').children[1]
  const draw=()=>vault.type(vault.props)
  const flat=n=>Array.isArray(n)?n.flatMap(flat):[n,...(n?.children??[]).flatMap(flat)]
  const button=(n,text)=>flat(n).find(c=>c?.children?.includes(text))
  await button(draw(),'绑定').props.onClick()
  assert.equal(value.sharedBindings.length,2)
  const row=()=>draw().children.at(-1).props
  assert.equal(row().affected.length,2)
  await button(row().settings,'解除绑定').props.onClick()
  assert.equal(value.sharedBindings.join(','),'stats:media:main');assert.equal(value.sharedRules.length,1)
  await row().clearRules();assert.equal(value.sharedBindings.length,0);assert.equal(value.sharedRules.length,0);assert.equal(value.sharedSlots.length,1)
})
test('operation credential: isolated host write, direct switch and revoke on delete',async()=>{
  let mod,tree,store=[],cursor=0,effect,configured=false,source,malformed=false;const writes=[]
  const react={createElement:(type,props,...children)=>({type,props,children}),useState:x=>{const i=cursor++;if(!(i in store))store[i]=x;return [store[i],v=>{store[i]=v}]},useRef:x=>{const i=cursor++;return store[i]??={current:x}},useEffect:fn=>{effect=fn}}
  runInNewContext(read('client.js'),{window:{__ModuleLoader__:{load:m=>{mod=m}}}})
  const api={describe:async([ref])=>({ok:true,value:{[ref]:{configured,writable:true,source,masked:'never-show'}}}),set:async(ref,v)=>{assert.equal(v,'synthetic');configured=true;source='file';writes.push(ref);return {ok:true}},unset:async ref=>{writes.push(ref);source='env';return {ok:true}}}
  class Model{bind(fn){return fn()}shell(){return {available:true,writable:true}}field(){return {text:'true'}}actions(){return {}}}
  const ui=mod.factory(n=>n==='react'?react:{SettingsFormModel:Model,settingsTextField:()=>({}),settingsNumberField:()=>({}),Switch:'toggle',Button:'btn',SettingsSecretField:'secret'})
  const id='0123456789abcdef0123456789abcdef',value={operationSlots:[id+':发布测试']}
  const scope={getSnapshot:()=>({revision:1,writable:true,value}),mutate:async(ops,rev)=>{assert.equal(rev,1);assert.doesNotMatch(JSON.stringify(ops),/synthetic/);for(const op of ops)value[op.path[0]]=op.value;return true}}
  ui.apply({remote:{credentials:api},effect:fn=>fn(),configForms:{get:()=>scope,whileServed:(ids,fn)=>fn(new Set(ids))},slots:{inject:(id,fn)=>fn(),register:(s,fn)=>{if(s.id==='mnemos-credentials')tree=fn({useMnemosForm:()=>s.inject().hooks.mnemosForm});return ()=>{}}}})
  const ops=tree.type(tree.props).children.find(c=>c?.props?.key==='advanced').children.find(c=>c?.props?.key==='operations').children[1]
  const list=ops.type(ops.props);const row=list.children.at(-1);store=[]
  const draw=()=>{cursor=0;return row.type(row.props).children.filter(Boolean)}
  draw();effect();await new Promise(r=>setImmediate(r));draw().find(c=>c.type==='secret').props.onEdit('synthetic')
  await draw().find(c=>c.children?.includes('保存凭据')).props.onClick()
  assert.deepEqual(writes,['MNEMOS_OP_0123456789ABCDEF0123456789ABCDEF'])
  assert.doesNotMatch(JSON.stringify(draw()),/synthetic|never-show/)
  const toggle=()=>draw().find(c=>c.type==='toggle').props
  assert.equal(toggle().checked,false);await toggle().onChange(true);assert.equal(value.operationDirect.join(),id)
  assert.equal(toggle().checked,true);await toggle().onChange(false);assert.equal(value.operationDirect.length,0)
  await toggle().onChange(true);draw().find(c=>c.type==='secret').props.onEdit('synthetic')
  await draw().find(c=>c.children?.includes('保存凭据')).props.onClick()
  await draw().find(c=>c.children?.includes('确认覆盖')).props.onClick();assert.equal(value.operationDirect.length,0)
  await toggle().onChange(true);await draw().find(c=>c.children?.includes('删除凭据')).props.onClick()
  await draw().find(c=>c.children?.includes('确认删除本地凭据')).props.onClick();assert.equal(value.operationDirect.length,0)
})
