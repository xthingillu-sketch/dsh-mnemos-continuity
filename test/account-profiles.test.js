import test from 'node:test'
import assert from 'node:assert/strict'
import {createServiceGateway} from '../src/service-gateway.js'
import {createProfiles} from '../src/account-profiles.js'
const exec={agent:{session:{id:'test'}}}
function fixture(){
 const config={accountProfiles:[],credentialSlots:['demo:main'],credentialRules:['demo:main:default','demo:main:allow:read']}
 const state={generation:'v1',subject:'123',checks:0,runs:0,revision:1}
 const settings={describe:()=>[{ns:'dsh-mnemos',revision:state.revision,value:config}],mutate:async(ns,ops,rev)=>{assert.equal(rev,state.revision++);for(const op of ops)config[op.path[0]]=op.value}}
 const profiles=createProfiles(()=>settings)
 const run=async(t,a,c)=>{c.check();state.runs++;if(state.network)throw Error();if(state.invalid)throw Object.assign(Error(),{code:'AUTH_REJECTED'});return 'ok'}
 const provider=Object.assign(run,{credentialVersion:()=>state.generation,prepareIdentity:async()=>{state.checks++;return {authentication:'authenticated',account:'main',subject:state.subject,displayName:'示例用户',run}},runBound:run})
 const catalog=[{id:'demo',adapter:'plugin',credential:'host',enabled:true,version:'1',description:'demo',tools:[{name:'read',auth:'required',params:{},description:'reader',risk:'read',returns:'text'}]}]
 const api=createServiceGateway({profiles,config,catalog,configured:async()=>true,providers:new Map([['demo',provider]])})
 return {state,config,profiles,call:(action='call')=>api({action,service:'demo',...(action==='call'?{tool:'read'}:{})},exec)}
}
test('first binding persists; subsequent reads skip remote identity checks',async()=>{
 const {state,call,config}=fixture();assert.equal((await call()).identity.subject,'123');assert.equal(config.accountProfiles.length,1)
 assert.equal((await call()).identity.basis,'binding');assert.equal(state.checks,1);assert.equal(state.runs,2)
 assert.equal((await call('accounts')).items[0].profile.displayName,'示例用户')
 state.network=true;assert.equal((await call()).ok,false);state.network=false;assert.ok((await call()).ok);assert.equal(state.checks,1)
 state.invalid=true;assert.equal((await call()).code,'AUTH_REJECTED');state.invalid=false;assert.ok((await call()).ok);assert.equal(state.checks,2)
 state.generation='v2';state.subject='456';assert.equal((await call()).code,'ACCOUNT_MISMATCH');assert.equal(state.runs,6)
})
test('version change before dispatch is denied',async()=>{
 const {state,call}=fixture();let n=0;Object.defineProperty(state,'generation',{get:()=>++n===1?'v1':'v2'});assert.equal((await call()).ok,false);assert.equal(state.runs,0)
})
test('npm managed identity is pinned, a switched account is not revealed or substituted',async()=>{
 const {createOperations}=await import('../src/operation-policy.js')
 const {config,profiles}=fixture();config.npmIdentityDirect=true;let subject='fixture-one'
 const call=createOperations({config,profiles,npmCheck:async()=>({subject})})
 const go=()=>call({action:'operate',tool:'npm_whoami'},exec)
 assert.equal((await go()).identity.subject,subject);const first=config.accountProfiles[0]
 assert.equal((await go()).identity.subject,subject);assert.equal(first,config.accountProfiles[0])
 subject='fixture-two';const mismatch=await go();assert.equal(mismatch.code,'ACCOUNT_MISMATCH');assert.equal(config.npmIdentityDirect,false)
 assert.equal(JSON.stringify([config,mismatch]).includes(subject),false)
})
test('failed persistence prevents execution; stale profile cannot silently rebind',async()=>{
 const {profiles,call,config,state}=fixture();await call();const old=config.accountProfiles[0]
 config.accountProfiles=[old,old];assert.equal((await call()).ok,false);assert.equal(state.runs,1)
 config.accountProfiles=[old];await profiles.invalidate('MNEMOS_SVC_DEMO___MAIN','v1');state.subject='456'
 assert.equal((await call()).code,'ACCOUNT_MISMATCH');assert.equal(state.runs,1)
})
