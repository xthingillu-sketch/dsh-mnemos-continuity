import {hasSecret} from './secret-patterns.js'
// Only public metadata. A saved profile is never proof by itself.
const publicId=x=>typeof x==='string'&&!/^(npm_|gh[pousr]_|sk-)/i.test(x)&&/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(x)&&!hasSecret(x)
const valid=x=>x&&publicId(x.subject)&&typeof x.displayName==='string'&&/^[a-zA-Z0-9一-鿿 _.()-]{1,64}$/.test(x.displayName)&&!/^(npm_|gh[pousr]_|sk-)/i.test(x.displayName)&&!hasSecret(x.displayName)&&Number.isSafeInteger(x.verifiedAt)
export function createProfiles(settings){
  const blocked=new Set()
  function snapshot(){
    const api=settings(),rows=api?.describe({redactSecrets:true}).filter(x=>['dsh-mnemos','include:dsh-mnemos'].includes(x.ns))
    if(rows?.length!==1||!Number.isInteger(rows[0].revision))throw Error()
    const {ns,revision,value}=rows[0],list=value.accountProfiles??[]
    if(!Array.isArray(list)||list.length>128)throw Error()
    return {list,save:async (next,pause)=>api.mutate(ns,[{op:'set',path:['accountProfiles'],value:next},...(pause?[{op:'set',path:['npmIdentityDirect'],value:false}]:[])],revision)}
  }
  function lookup(list,key){
    const hits=list.map(x=>JSON.parse(x)).filter(x=>x.key===key)
    if(!hits.length)return
    if(hits.length!==1||!valid(hits[0]))throw Error()
    const {subject,displayName,verifiedAt,generation,stale}=hits[0]
    return {subject,displayName,verifiedAt,generation,stale:!!stale||blocked.has(key)}
  }
  const get=key=>lookup(snapshot().list,key)
  async function save(key,profile,check){
    const {list,save}=snapshot(),old=lookup(list,key)
    if(old&&old.subject!==profile.subject)throw Object.assign(Error(),{code:'ACCOUNT_MISMATCH'})
    const next={key,subject:profile.subject,displayName:profile.displayName??profile.subject,generation:profile.generation,verifiedAt:profile.verifiedAt??Date.now(),stale:!!profile.stale}
    if(!valid(next)||!publicId(next.generation)||!/^([A-Za-z0-9_.-]+:)?[A-Za-z0-9_.-]+$/.test(key))throw Error()
    check();await save([...list.filter(x=>JSON.parse(x).key!==key),JSON.stringify(next)],key==='npm:client'&&next.stale)
    check();if(!next.stale)blocked.delete(key)
    const result=get(key);if(!result||result.subject!==next.subject||result.generation!==next.generation)throw Error()
    return result
  }
  async function invalidate(key,expected){
    blocked.add(key)
    const old=get(key);if(old&&old.generation===expected)await save(key,{...old,stale:true},()=>{})
  }
  return {get,save,invalidate}
}
export function publicProfile({subject,displayName,verifiedAt,stale}){return {subject,displayName,verifiedAt,stale}}
