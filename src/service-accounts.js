import {readFileSync,statSync} from 'node:fs'
import {hasSecret} from './secret-patterns.js'

// Trusted policy metadata only. Never read the provider's credential store.
export function readBiliPolicy(file=new URL('../accounts.local.json',import.meta.url)){
  if(statSync(file).size>32768)throw Error()
  const rows=JSON.parse(readFileSync(file,'utf8'))
  // Existing MCP has exactly one operator-managed identity, not a multi-account selector.
  if(!Array.isArray(rows)||rows.some(row=>row.ref!=='bili-primary'))throw Error()
  return rows
}
const fail=code=>({ok:false,code})
// Public policy only. A provider sees a scoped reference, never a value from this layer.
export function hostReference(service,account){
  if(![service,account].every(x=>typeof x==='string'&&!x.includes('---')&&/^[a-z][a-z0-9-]{0,29}$/.test(x)))throw Error()
  return 'MNEMOS_SVC_'+(service+':'+account).replaceAll('-','_').replace(':','___').toUpperCase()
}
function shared(config,s,ref){
  const slot=s.credentialType+':'+ref
  return !!s.credentialType && config.sharedSlots?.includes(slot) && config.sharedBindings?.includes(s.id+':'+slot)
}
export function boundReference(config,s,ref){
  if(!shared(config,s,ref))return hostReference(s.id,ref)
  return hostReference(s.credentialType,ref).replace('MNEMOS_SVC_','MNEMOS_SHARED_')
}
export function hostRows(config,service){
  const slots=config.credentialSlots??[],rules=config.credentialRules??[]
  if(!Array.isArray(slots)||slots.length>32||!Array.isArray(rules))throw Error()
  const legacy=slots.filter(n=>n.startsWith(service.id+':')).map(n=>{
    const ref=n.slice(service.id.length+1);hostReference(service.id,ref)
    return {ref,enabled:!rules.includes(n+':off'),default:rules.includes(n+':default'),tools:service.tools.map(t=>t.name)}
  })
  if(!service.credentialType)return legacy
  const policy=config.sharedRules??[]
  for(const slot of config.sharedSlots??[]){
    const [type,ref]=slot.split(':')
    if(type!==service.credentialType||!shared(config,service,ref))continue
    const key=service.id+':'+slot
    hostReference(type,ref)
    legacy.push({ref,enabled:!config.sharedDisabled?.includes(slot)&&!policy.includes(key+':off'),
      default:policy.includes(key+':default'),tools:service.tools.map(t=>t.name)})
  }
  return legacy
}
export function credentialMode(config,s,account,tool){
  if(!account)return 'allow'
  const linked=shared(config,s,account)
  const rules=(linked?config.sharedRules:config.credentialRules)??[]
  const prefix=s.id+':'+(linked?s.credentialType+':':'')+account+':'
  if(!Array.isArray(rules)||rules.includes(prefix+'off'))return 'deny'
  const modes=['allow','ask','deny'].filter(m=>rules.includes(prefix+m+':'+tool))
  if(modes.length>1)return 'deny'
  return modes[0]??(s.credential==='host'?'deny':'allow')
}
const fields=['ref','default','enabled','tools','sessions','expiresAt']
function valid(row,s){
  return row && Object.getPrototypeOf(row)===Object.prototype && Object.keys(row).every(k=>fields.includes(k)) &&
    typeof row.ref==='string' && /^[a-z][a-z0-9-]{0,39}$/.test(row.ref) && !hasSecret(row.ref) &&
    typeof row.default==='boolean' && typeof row.enabled==='boolean' &&
    (row.expiresAt===undefined||Number.isSafeInteger(row.expiresAt)&&row.expiresAt>0) &&
    (row.sessions===undefined||Array.isArray(row.sessions)&&row.sessions.every(x=>typeof x==='string'&&x.length>0)) &&
    Array.isArray(row.tools)&&row.tools.length<=s.tools.length&&new Set(row.tools).size===row.tools.length&&
    row.tools.every(name=>s.tools.some(t=>t.name===name&&t.risk==='read'))
}
function summary(row){
  const state=!row.enabled?'revoked':row.expiresAt<=Date.now()?'expired':'configured'
  return {ref:row.ref,default:row.default,state,authentication:'unknown',
    ...(row.expiresAt===undefined?{}:{expiresAt:row.expiresAt})}
}
export function accountDecision(policies,s,sessionId,action,ref,tool){
  if(!sessionId)return fail('NO_SESSION')
  if(!s.enabled)return fail('DISABLED')
  if(!policies.has(s.id)){
    if(ref!==undefined)return fail('ACCOUNT_UNAVAILABLE')
    if(action==='accounts')return {ok:true,items:[]}
    return action==='call'?{ok:true}:fail('ACCOUNT_UNAVAILABLE')
  }
  try{
    const rows=policies.get(s.id)()
    if(s.adapter!=='plugin'||!Array.isArray(rows)||rows.length>32||!rows.every(r=>valid(r,s))||
       new Set(rows.map(r=>r.ref)).size!==rows.length||rows.filter(r=>r.default).length>1)return fail('INVALID_POLICY')
    const visible=rows.filter(r=>!r.sessions||r.sessions.includes(sessionId))
    if(action==='accounts')return {ok:true,items:visible.map(summary)}
    const row=visible.find(r=>ref===undefined?r.default:r.ref===ref)
    if(!row)return fail(ref===undefined?'ACCOUNT_REQUIRED':'ACCOUNT_UNAVAILABLE')
    const info=summary(row)
    if(action==='status')return {ok:true,items:[info]}
    if(info.state!=='configured')return fail(info.state==='expired'?'ACCOUNT_EXPIRED':'ACCOUNT_REVOKED')
    if(action==='permissions')return {ok:true,account:row.ref,items:row.tools.map(tool=>({tool,risk:'read'}))}
    if(!row.tools.includes(tool))return fail('PERMISSION_DENIED')
    return {ok:true,account:row.ref}
  }catch{return fail('INVALID_POLICY')}
}
