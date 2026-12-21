import {hasSecret} from './secret-patterns.js'
// Registration is descriptive. No command line, adapter, secret, permission or endpoint.
export function directory(list=[]){
  if(!Array.isArray(list)||list.length>64)throw Error()
  const seen=new Set(['npm','bilibili','ollama','bili-video','bili-author'])
  return list.map(raw=>{
    if(typeof raw!=='string'||raw.length>400||hasSecret(raw))throw Error()
    const x=JSON.parse(raw),slug=v=>typeof v==='string'&&/^[a-z][a-z0-9-]{0,47}$/.test(v)
    if(!x||Object.keys(x).some(k=>!['id','platform','label','kind','mode','identityTool'].includes(k))||
      !slug(x.id)||seen.has(x.id)||!slug(x.platform)||typeof x.label!=='string'||!/^[a-zA-Z0-9一-鿿][a-zA-Z0-9一-鿿 ._-]{0,47}$/.test(x.label)||
      !['cli','script','plugin','mcp','http'].includes(x.kind)||!['client','independent','shared','none'].includes(x.mode)||
      (x.identityTool!==undefined&&(typeof x.identityTool!=='string'||!/^[a-z][a-z0-9_]{0,47}$/.test(x.identityTool)))||
      Object.values(x).some(v=>typeof v!=='string'||hasSecret(v)||/^(?:gh[pousr]_|npm_|sk-)/i.test(v)))throw Error()
    seen.add(x.id)
    return {...x,callable:false,authentication:x.mode==='none'?'none':'unknown'}
  })
}
