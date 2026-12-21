import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createSocialWrites} from '../src/social-write.js'
function setup(){
 const ref='id-'+'a'.repeat(24),acct={ref,uid:'123',name:'example',platform:'bilibili',enabled:true}
 const config={nativeIdentities:[JSON.stringify(acct)],toolsetGrants:['on:module:bili','on:module:bili:'+ref,'on:tool:bili:key:reply:'+ref]}
 const input={action:'write',service:'bili',account:ref,tool:'reply',args:{videoId:'123',message:'fixture'},requestOnce:true}
 const state={sent:0,prompts:0,consent:'denied',identity:null};const exec={agent:{session:{id:'test'}}}
 const api=createSocialWrites({config,bindings:{bili:{key:'pin',run:async(t,args,ctx)=>{ctx.verifyPrincipal(state.identity);state.before?.();ctx.beforeWrite();state.sent++;ctx.verifyPrincipal(null);state.message=args.message;if(state.lost)throw Error('private');return true}}},approve:async(e,detail)=>{state.prompts++;state.detail=detail;state.hook?.();return state.consent}})
 const call=(extra={})=>api({...input,...extra},exec)
 const enable=()=>config.toolsetGrants.push('on:write:bili:pin:reply:'+ref)
 return {call,enable,state,config,input,api,exec}
}
test('off: ask once only on request and never retain one-time approval',async()=>{
 const {call,state,config,input}=setup()
 assert.equal((await call({requestOnce:false})).code,'APPROVAL_REQUIRED');assert.equal(state.prompts,0)
 assert.equal((await call()).code,'APPROVAL_DENIED');assert.equal(state.sent,0)
 config.toolsetGrants.push('off:write:bili:pin:reply:'+input.account)
 state.consent='allowed-once';assert.equal((await call()).ok,true);assert.match(state.detail,/fixture/);assert.match(state.detail,/123/)
 state.consent='denied';assert.equal((await call()).code,'APPROVAL_DENIED');assert.equal(state.sent,1)
})
test('on: direct for selected account and tool only, revoke before dispatch',async()=>{
 const {call,enable,state,config,input}=setup();enable()
 const list=async()=>Object.fromEntries((await call({action:'writes'})).items.map(t=>[t.tool,t.access]))
 assert.equal((await list()).reply,'direct');assert.equal((await list()).delete_comment,'authorization_required')
 assert.ok((await call({requestOnce:false})).ok);assert.ok((await call()).ok);assert.equal(state.prompts,0)
 state.identity='ACCOUNT_MISMATCH';assert.equal((await call()).code,'ACCOUNT_MISMATCH');state.identity=null
 state.before=()=>config.toolsetGrants.pop();assert.equal((await call()).ok,false);assert.equal(state.sent,2)
 assert.equal((await list()).reply,'authorization_required');assert.equal(state.prompts,0)
 config.toolsetGrants.push('off:module:bili:'+input.account);assert.equal((await list()).reply,'disabled')
 assert.equal((await call()).code,'WRITE_DISABLED');assert.equal(state.prompts,0)
})
test('one-time approval cannot survive a policy change',async()=>{
 const s=setup();s.state.consent='allowed-once';s.state.hook=s.enable;assert.equal((await s.call()).code,'PERMISSION_DENIED');assert.equal(s.state.sent,0)
})
test('revocation, mismatched principal, changed args and uncertain results are fenced',async()=>{
 const s=setup();s.state.consent='allowed-once';s.state.identity='ACCOUNT_MISMATCH'
 assert.equal((await s.call()).code,'ACCOUNT_MISMATCH');assert.equal(s.state.sent,0)
 s.state.identity=null;s.state.hook=()=>{s.input.args.message='changed'};assert.ok((await s.call()).ok);assert.equal(s.state.message,'fixture')
 s.state.lost=true;assert.equal((await s.call()).code,'WRITE_UNCONFIRMED');assert.equal(s.state.sent,2)
 s.state.hook=()=>s.config.externalModulesEnabled=false;assert.equal((await s.call()).code,'PERMISSION_DENIED');assert.equal(s.state.sent,2)
})
test('write actions validate fixed targets and never accept batch or extraneous inputs',async()=>{
 const s=setup();s.enable();for(const x of [{args:{videoId:'bad',message:'hi'}},{args:{videoId:'1',message:'hi',extra:true}},{steps:[]},{action:'pipeline'},{tool:'constructor'}])assert.equal((await s.call(x)).ok,false)
 assert.equal(s.state.prompts,0);assert.equal(s.state.sent,0)
})
test('global write switch blocks both paths without erasing the account grant',async()=>{
 const s=setup();s.enable();const key='write:bili:pin:reply'
 s.config.toolsetGrants.push('off:'+key);assert.equal((await s.call()).code,'WRITE_DISABLED')
 assert.equal((await s.call({action:'writes'})).items.find(t=>t.tool==='reply').access,'disabled')
 s.config.toolsetGrants.pop();s.config.toolsetGrants.push('on:'+key);assert.equal((await s.call()).ok,true)
 assert.equal(s.state.prompts,0);assert.equal(s.state.sent,1)
 s.state.before=()=>s.config.toolsetGrants.push('off:'+key);assert.equal((await s.call()).ok,false);assert.equal(s.state.sent,1)
 const once=setup();once.state.consent='allowed-once';once.config.toolsetGrants.push('off:'+key)
 assert.equal((await once.call()).code,'WRITE_DISABLED');assert.equal(once.state.prompts,0)
})
