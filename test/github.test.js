import test from 'node:test'
import assert from 'node:assert/strict'
import {github} from '../src/github.js'
import {runInNewContext} from 'node:vm'
import {readFileSync} from 'node:fs'
async function setup(){
 const r={id:7,full_name:'alice/demo',default_branch:'main',permissions:{pull:true,push:true}}
 const config={githubEnabled:true,githubGrants:[]},state={uid:1,sent:0,prompts:0,consent:'denied'}
 const api=async(path,method,body)=>{if(path==='user')return {id:state.uid,login:'alice'};if(path.startsWith('user/repos'))return [r];if(path==='repositories/7')return r;state.sent++;state.path=path;if(state.timeout)throw Error();return {id:8}}
 const gh=github({uid:'1',config,api,approve:async()=>{state.prompts++;state.hook?.();return state.consent}})
 const dir=await gh.sync();config.githubDirectory=JSON.stringify(dir)
 const prefix='gh:gh-1:7:alice/demo:',enable=()=>config.githubGrants.push('gh:gh-1:enabled',prefix+'enabled')
 const call=(x={})=>gh.handle({service:'github',action:'write',account:'gh-1',repo:'alice/demo',tool:'issue_create',args:{title:'fixture'},...x},{agent:{session:{id:'test'}}})
 return {config,state,call,enable,prefix,r,dir}
}
test('repo default deny, one shot, direct and global revoke',async()=>{
 const {config,state,call,enable,prefix}=await setup();assert.equal((await call({requestOnce:true})).code,'PERMISSION_DENIED');assert.equal(state.prompts,0)
 enable();assert.equal((await call()).code,'APPROVAL_REQUIRED');assert.equal((await call({requestOnce:true})).code,'APPROVAL_DENIED')
 state.consent='allowed-once';assert.ok((await call({requestOnce:true})).ok);assert.equal((await call()).code,'APPROVAL_REQUIRED')
 config.githubGrants.push(prefix+'issue_create');assert.ok((await call()).ok);assert.equal(state.prompts,2);assert.equal(state.path,'repositories/7/issues')
 config.githubGrants.push('off:issue_create');assert.equal((await call()).code,'PERMISSION_DENIED');assert.equal(state.sent,2)
})
test('identity drift, renamed repository, wrong account, invalid routes and cancellation',async()=>{
 const {config,state,call,enable,prefix,r}=await setup();enable();config.githubGrants.push(prefix+'issue_create')
 for(const x of [{account:'another'},{repo:'other/demo'},{args:{title:'ok',url:'foo'}},{action:'call'},{tool:'constructor'},{tool:'file_commit',args:{path:'../escape'}}])assert.equal((await call(x)).ok,false)
 state.uid=2;assert.equal((await call()).code,'ACCOUNT_MISMATCH');state.uid=1;r.id=9;assert.equal((await call()).ok,false);r.id=7;r.full_name='bob/demo';assert.equal((await call()).ok,false);assert.equal(state.sent,0)
})
test('revocation during approval blocks dispatch and ambiguous writes are never retried',async()=>{
 const {config,state,call,enable}=await setup();enable();state.consent='allowed-once';state.hook=()=>config.githubGrants.pop();assert.equal((await call({requestOnce:true})).ok,false);assert.equal(state.sent,0)
 enable();state.hook=null;state.timeout=true;assert.equal((await call({requestOnce:true})).code,'WRITE_UNCONFIRMED');assert.equal(state.sent,1)
})
test('template selection and repo enable are independent in the settings UI',async()=>{
 const {config,dir,prefix}=await setup();let mod,tree;const snap={value:config,writable:true,revision:1}
 const scope={getSnapshot:()=>snap,mutate:async([op],rev)=>{assert.equal(rev,snap.revision++);config[op.path[0]]=op.value;return true}}
 runInNewContext(readFileSync('client.js','utf8'),{window:{__ModuleLoader__:{load:m=>mod=m}}})
 class Model{bind(f){return f()}shell(){return {available:true,writable:true}}field(){return {}}actions(){return {}}}
 const react={useState:v=>[v,()=>{}],createElement:(type,props,...children)=>({type,props,children})}
 const ui=mod.factory(n=>n==='react'?react:{Input:'input',Button:'button',Switch:'switch',SettingsFormModel:Model,settingsTextField:()=>({}),settingsNumberField:()=>({})})
 ui.apply({remote:{credentials:{}},effect:f=>f(),configForms:{get:()=>scope,whileServed:(_,f)=>f(new Set(['dsh-mnemos']))},slots:{inject:(_,f)=>f(),register:(s,f)=>{if(s.id==='mnemos-credentials')tree=f({useMnemosForm:()=>s.inject().hooks.mnemosForm});return ()=>{}}}})
 const comp=tree.type(tree.props).children.find(x=>x?.props?.key==='github');const flat=x=>[x,...(x?.children??[]).flatMap(flat)]
 const draw=()=>flat(comp.type(comp.props));await draw().find(x=>x?.type==='button'&&x.children.includes('只读')).props.onClick()
 assert.equal(config.githubGrants.length,dir.catalog.filter(x=>x.level===1).length);assert.ok(!config.githubGrants.includes(prefix+'enabled'))
 await draw().find(x=>x?.props?.label==='允许访问此仓库').props.onChange(true);assert.ok(config.githubGrants.includes(prefix+'enabled'))
})
