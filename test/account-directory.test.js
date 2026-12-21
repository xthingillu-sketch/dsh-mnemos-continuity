import test from 'node:test'
import assert from 'node:assert/strict'
import {createServiceGateway} from '../src/service-gateway.js'
import {directory} from '../src/integration-directory.js'
const examples=[
  {id:'proofmesh',label:'ProofMesh CLI',platform:'github',kind:'cli',mode:'client'},
  {id:'dsh-douyin-life',label:'抖音独立插件',platform:'douyin',kind:'plugin',mode:'client',identityTool:'dy_whoami'},
  {id:'douyin-script',label:'抖音独立脚本',platform:'douyin',kind:'script',mode:'client'},
]
test('external registrations are metadata, not grants or executable providers',async()=>{
 const config={integrationCards:examples.map(x=>JSON.stringify(x))}
 const api=createServiceGateway({config});const q=()=>api({action:'integrations'})
 const r=await q();assert.equal(r.items.length,3);assert.equal(r.items[0].platform,'github');assert.equal(r.items[1].identityTool,'dy_whoami')
 for(const x of r.items){assert.equal(x.callable,false);assert.equal((await api({action:'call',service:x.id,tool:'dy_whoami'})).code,'UNKNOWN_SERVICE')}
 config.externalModulesEnabled=false;assert.equal((await q()).items.length,0)
})
test('directory rejects arbitrary executable fields, duplicates, invalid modes and secrets',()=>{
 for(const bad of [{command:'echo'},{password:'fixture'},{mode:'share-all'},{platform:'https://invalid'},{id:'bilibili'},{identityTool:'cmd /c'}])assert.throws(()=>directory([JSON.stringify({...examples[0],...bad})]))
 assert.throws(()=>directory([JSON.stringify(examples[0]),JSON.stringify(examples[0])]))
})
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
test('script remains registered independently, grouping never crosses platforms or changes grants',async()=>{
 let mod,tree;const snapshot={revision:4,writable:true,value:{integrationCards:examples.map(x=>JSON.stringify(x)),credentialSlots:['demo:a','demo:b'],accountProfiles:['A','B'].map(k=>JSON.stringify({key:'MNEMOS_SVC_DEMO___'+k,subject:'42',displayName:'测试',verifiedAt:1})),accountGroups:examples.map(x=>JSON.stringify({key:'external:'+x.id,name:'主号'}))}}
 const scope={getSnapshot:()=>snapshot,mutate:async(ops,r)=>{assert.equal(r,4);for(const op of ops){assert.ok(['integrationCards','accountGroups'].includes(op.path[0]));snapshot.value[op.path[0]]=op.value}return true}}
 runInNewContext(readFileSync('client.js','utf8'),{window:{__ModuleLoader__:{load:x=>{mod=x}}}})
 const react={createElement:(type,props,...children)=>({type,props,children}),useState:x=>[x,()=>{}]}
 class Model{bind(fn){return fn()}shell(){return {available:true,writable:true}}field(){return {}}actions(){return {}}}
 const ui=mod.factory(n=>n==='react'?react:{SettingsFormModel:Model,settingsTextField:()=>({}),settingsNumberField:()=>({})})
 ui.apply({remote:{credentials:{}},effect:f=>f(),configForms:{get:()=>scope,whileServed:(_,f)=>f(new Set(['dsh-mnemos']))},slots:{inject:(_,f)=>f(),register:(s,f)=>{if(s.id==='mnemos-credentials')tree=f({useMnemosForm:()=>s.inject().hooks.mnemosForm});return ()=>{}}}})
 const a=tree.type(tree.props).children.find(x=>x?.props?.key==='accounts')
 const groups=a.type(a.props).children.filter(x=>x?.type==='details')
 const pick=s=>groups.find(x=>x.children[0].children[0].startsWith(s))
 assert.equal(pick('github').children.length,2);assert.equal(pick('demo').children.length,3);assert.equal(pick('douyin').children.length,3)
 const plugin=pick('douyin').children.find(c=>c?.props?.row?.key==='external:dsh-douyin-life')
 await plugin.type(plugin.props).children.at(-1).props.onClick()
 const rows=directory(snapshot.value.integrationCards);assert.ok(rows.some(x=>x.kind==='script'));assert.ok(!rows.some(x=>x.kind==='plugin'))
})
test('external and identity switches stay editable when parents are off and save independently',async()=>{
 let mod,tree,vault;const snapshot={revision:4,writable:true,value:{gatewayOllama:true,toolsetGrants:['k','k:read'],toolsetImports:['k:read']}}
 const scope={getSnapshot:()=>snapshot,mutate:async(ops,r)=>{assert.equal(r,snapshot.revision++);for(const op of ops){assert.ok(['toolsetGrants','externalModulesEnabled','allow_ollama'].includes(op.path[0]));snapshot.value[op.path[0]]=op.value}return true}}
 runInNewContext(readFileSync('client.js','utf8'),{window:{__ModuleLoader__:{load:x=>{mod=x}}}})
 const react={createElement:(type,props,...children)=>({type,props,children}),useState:x=>[x,()=>{}]}
 class Model{bind(fn){return fn()}shell(){return {available:true,writable:true}}field(){return {text:'true'}}actions(){return {}}}
 const ui=mod.factory(n=>n==='react'?react:{Switch:'switch',SettingsFormModel:Model,settingsTextField:()=>({}),settingsNumberField:()=>({})})
 ui.apply({remote:{credentials:{}},effect:f=>f(),configForms:{get:()=>scope,whileServed:(_,f)=>f(new Set(['dsh-mnemos']))},slots:{inject:(_,f)=>f(),register:(s,f)=>{if(s.id==='mnemos-external')tree=f({useMnemosForm:()=>s.inject().hooks.mnemosForm});if(s.id==='mnemos-credentials')vault=f({useMnemosForm:()=>s.inject().hooks.mnemosForm});return ()=>{}}}})
 const sets=[{id:'sample',key:'k',description:'demo',tools:[{name:'read',description:'query',params:{},auth:'none'}]},{id:'inventory',key:'x',preview:true,tools:[{name:'hidden',description:'not reviewed',parameters:[]}]}]
 const flat=n=>Array.isArray(n)?n.flatMap(flat):[n,...(n?.children??[]).flatMap(flat)]
 const render=()=>tree.type(tree.props).children.find(x=>x?.props?.key==='toolsets')
 assert.equal(render(),undefined);snapshot.value.toolsetDisplay=JSON.stringify(sets.slice(0,1))
 const switches=()=>{const a=render();return flat(a.type(a.props)).filter(x=>x?.type==='switch')}
 assert.equal(switches().length,2);assert.ok(switches().every(x=>x.props.checked))
 await switches()[0].props.onChange(false);assert.equal(switches()[0].props.checked,false);assert.equal(switches()[1].props.checked,true)
 await switches()[1].props.onChange(false);assert.equal(switches()[1].props.checked,false)
 const fixed=()=>flat(tree.type(tree.props)).filter(x=>x?.type==='switch')
 await fixed()[0].props.onChange(false);await fixed()[1].props.onChange(false)
 assert.equal(snapshot.value.externalModulesEnabled,false);assert.equal(snapshot.value.allow_ollama,false)
 const links=['alpha','beta'].map(id=>({id,label:'same',alias:'find'}))
 snapshot.value.toolsetDisplay=JSON.stringify([{...sets[0],platform:'site',tools:[{...sets[0].tools[0],links}]}])
 assert.equal(switches().length,4);assert.ok(switches().every(x=>!x.props.disabled))
 await switches()[1].props.onChange(true);assert.equal(switches()[1].props.checked,true)
 snapshot.value.nativeIdentities=['first','second'].map(ref=>JSON.stringify({platform:'site',uid:ref,name:ref,ref,enabled:false}))
 const native=vault.type(vault.props).children.find(x=>x?.props?.key==='native-identities')
 const controls=ref=>{const row=flat(native.type(native.props)).find(x=>x?.props?.profile?.ref===ref);return flat(row.type(row.props)).filter(x=>x?.type==='switch')}
 assert.equal(controls('first').length,4);assert.ok(controls('first').every(x=>!x.props.disabled&&!x.props.checked))
 await controls('first')[1].props.onChange(true);await controls('first')[2].props.onChange(true)
 assert.deepEqual(controls('first').map(x=>x.props.checked),[false,true,true,false]);assert.ok(controls('second').every(x=>!x.props.checked))
 assert.deepEqual(switches().map(x=>x.props.checked),[false,true,false,false]);assert.equal(JSON.parse(snapshot.value.nativeIdentities[0]).enabled,false)
 assert.ok(snapshot.value.toolsetGrants.includes('on:tool:alpha:k:read:first'))
 snapshot.value.toolsetDisplay=JSON.stringify([...JSON.parse(snapshot.value.toolsetDisplay),{id:'alpha-write',description:'write',platform:'site',key:'pin',write:true,tools:[{name:'reply',description:'reply'}]}])
 const write=()=>switches().find(x=>x.props.label==='reply')
 assert.equal(switches().length,5);assert.equal(write().props.checked,true);assert.equal(controls('first').find(x=>x.props.label==='reply').props.checked,false)
 await controls('first').find(x=>x.props.label==='reply').props.onChange(true);assert.ok(snapshot.value.toolsetGrants.includes('on:write:alpha:pin:reply:first'))
 await write().props.onChange(false);assert.ok(snapshot.value.toolsetGrants.includes('off:write:alpha:pin:reply'))
 assert.equal(write().props.checked,false);assert.equal(controls('first').find(x=>x.props.label==='reply').props.checked,true)
 assert.equal(controls('second').find(x=>x.props.label==='reply').props.checked,false)
 await write().props.onChange(true);assert.equal(write().props.checked,true)
 snapshot.value.toolsetDisplay='[]';assert.equal(render(),undefined)
})
test('native profile starts disabled and removal clears only the selected grants',async()=>{
 let mod,tree,idx=0;const hooks=[],snapshot={revision:1,writable:true,value:{}}
 const scope={getSnapshot:()=>snapshot,mutate:async(ops,rev)=>{assert.equal(rev,snapshot.revision++);for(const op of ops)snapshot.value[op.path[0]]=op.value;return true}}
 runInNewContext(readFileSync('client.js','utf8'),{crypto:{getRandomValues:a=>a.fill(1)},window:{__ModuleLoader__:{load:x=>mod=x}}})
 const react={createElement:(type,props,...children)=>({type,props,children}),useState:init=>{const key=idx++;return [hooks[key]??init,v=>hooks[key]=v]}}
 class Model{bind(fn){return fn()}shell(){return {available:true,writable:true}}field(){return {}}actions(){return {}}}
 const ui=mod.factory(n=>n==='react'?react:{Input:'input',Button:'button',Switch:'switch',SettingsFormModel:Model,settingsTextField:()=>({}),settingsNumberField:()=>({})})
 ui.apply({remote:{credentials:{}},effect:f=>f(),configForms:{get:()=>scope,whileServed:(_,f)=>f(new Set(['dsh-mnemos']))},slots:{inject:(_,f)=>f(),register:(s,f)=>{if(s.id==='mnemos-credentials')tree=f({useMnemosForm:()=>s.inject().hooks.mnemosForm});return ()=>{}}}})
 const comp=tree.type(tree.props).children.find(x=>x?.props?.key==='native-identities')
 const draw=()=>{idx=0;const children=comp.type(comp.props).children;return [...children,...children.find(x=>x?.type==='details').children[1].children]}
 const click=label=>draw().find(x=>x?.children?.includes(label)).props.onClick()
 for(const [i,value] of ['personal','123','账号 A'].entries())draw().filter(x=>x?.type==='input')[i].props.onChange({target:{value}})
 await click('登记身份');const item=JSON.parse(snapshot.value.nativeIdentities[0]);assert.equal(item.enabled,false)
 snapshot.value.toolsetDisplay=JSON.stringify([{id:'source',description:'Source',key:'k',platform:'personal',tools:[{name:'lookup',description:'test'}]}])
 snapshot.value.toolsetGrants=['allow:k:lookup:'+item.ref,'on:module:source:'+item.ref,'on:tool:source:k:lookup:'+item.ref,'allow:k:read']
 await draw().find(x=>x?.key===item.ref||x?.props?.key===item.ref).children.find(x=>x.type==='switch').props.onChange(true)
 assert.equal(JSON.parse(snapshot.value.nativeIdentities[0]).enabled,true)
 const remove=()=>draw().find(x=>x?.props?.key===item.ref).children.find(x=>x.type==='button').props.onClick()
 await remove();await remove();assert.equal(snapshot.value.nativeIdentities.length,0);assert.deepEqual([...snapshot.value.toolsetGrants],['available:k:lookup','allow:k:read'])
})
