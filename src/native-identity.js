import {hasSecret} from './secret-patterns.js'
const safe=s=>typeof s==='string'&&!hasSecret(s)&&!/^(npm_|gh[pousr]_|sk-)/i.test(s)
export const platformId=s=>safe(s)&&/^[a-z][a-z0-9-]{0,39}$/.test(s)
export const publicUid=s=>safe(s)&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(s)
export function nativeRows(config,route){
  if(!route?.platform)return []
  try{
    const raw=config.nativeIdentities??[]
    if(!Array.isArray(raw)||raw.length>128)return []
    const ids=new Set(),refs=new Set(),out=[]
    for(const text of raw){
      const x=JSON.parse(text)
      if(!x||Object.keys(x).length!==5||!platformId(x.platform)||!publicUid(x.uid)||!safe(x.name)||
         !/^[a-zA-Z0-9一-鿿 _.()-]{1,48}$/.test(x.name)||!x.name.trim()||typeof x.enabled!=='boolean'||
         typeof x.ref!=='string'||!/^id-[a-f0-9]{24}$/.test(x.ref)||refs.has(x.ref))return []
      refs.add(x.ref)
      if(x.platform!==route.platform)continue
      if(ids.has(x.uid))return []
      ids.add(x.uid)
      const selector=route.selectors?.find(a=>a.subject===x.uid)?.ref
      if(route.selectors&&!selector)continue
      out.push({...x,selector})
    }
    return out.length<=32?out:[]
  }catch{return []}
}
export function checkPrincipal(data,expected){
  if(!data||data.loggedIn===false||data.ok===false||data.authenticated===false||data.needLogin===true)return 'IDENTITY_UNVERIFIED'
  const value=data.subject??data.uid
  const uid=Number.isSafeInteger(value)&&value>0?String(value):value
  if(!publicUid(uid)||(data.uid!=null&&String(data.uid)!==uid))return 'IDENTITY_UNVERIFIED'
  return uid===expected?null:'ACCOUNT_MISMATCH'
}
