// The host registry owns the operation, its fixed target and its slot. No arbitrary inputs.
const fail=code=>({ok:false,code})
export function createOperations({profiles,config,get,configured,approve,npmCheck}){
  const builtin=npmCheck&&Object.freeze({description:'npm 官方仓库登录检查',authorize:()=>true,run:npmCheck})
  const lookup=key=>key==='npm_whoami'?builtin:get(key)
  return async function operate(input,exec){
    if(!input||input.action!=='operate'||typeof input.tool!=='string'||!/^[a-z][a-z0-9_-]{0,63}$/.test(input.tool)||
      Object.keys(input).some(k=>!['action','tool','requestOnce'].includes(k))||
      (input.requestOnce!==undefined&&typeof input.requestOnce!=='boolean'))return fail('INVALID_INPUT')
    const session=exec?.agent?.session,sessionId=session?.id,signal=exec?.signal,key=input.tool
    if(!sessionId||signal?.aborted)return fail('OPERATION_DENIED')
    try{
      const op=lookup(key)
      if(!op||typeof op.run!=='function'||typeof op.authorize!=='function')return fail('UNKNOWN_OPERATION')
      const {slot,description,run,authorize}=op
      const managed=op===builtin
      if(!managed&&(typeof slot!=='string'||!/^[a-f0-9]{32}$/.test(slot)||typeof description!=='string'||!description.trim()||description.length>160))return fail('INVALID_OPERATION')
      const find=()=>managed?['npm:本机登录']:config.operationSlots?.filter(x=>x.startsWith(slot+':'))??[]
      const entries=find();if(entries.length!==1)return fail('OPERATION_UNAVAILABLE')
      const direct=()=>managed?config.npmIdentityDirect===true:Array.isArray(config.operationDirect)&&config.operationDirect.includes(slot)
      const initial=direct(),credentialRef=managed?undefined:'MNEMOS_OP_'+slot.toUpperCase()
      const available=()=>managed||configured(credentialRef)
      let active=true
      const check=()=>{
        const current=find()
        if(!active||signal?.aborted||session!==exec.agent.session||session.id!==sessionId||lookup(key)!==op||
          op.slot!==slot||op.description!==description||op.authorize!==authorize||op.run!==run||
          current.length!==1||current[0]!==entries[0]||direct()!==initial)throw Error()
      }
      if(await available()!==true)return fail('OPERATION_UNAVAILABLE')
      check()
      if(!initial){
        if(input.requestOnce!==true)return fail('APPROVAL_REQUIRED')
        let outcome
        try{outcome=await approve(exec,`仅本次允许「${description}」引用操作凭据「${managed?'npm 当前本机登录':entries[0].slice(33)}」？不授予执行权限。`)}catch{}
        if(outcome!=='allowed-once')return fail('APPROVAL_DENIED')
        check()
      }
      if(await authorize.call(op,exec)!==true)return fail('OPERATION_DENIED')
      if(await available()!==true)return fail('OPERATION_UNAVAILABLE')
      check()
      try{
        const ok=await run.call(op,{credentialRef,check,sessionId,signal})
        if(managed){
          if(profiles&&ok?.subject){
            check()
            const prior=profiles.get('npm:client')
            if(prior&&prior.subject!==ok.subject){
              await profiles.invalidate('npm:client','client');return fail('ACCOUNT_MISMATCH')
            }
            const record=prior&&!prior.stale?prior:await profiles.save('npm:client',{subject:ok.subject,generation:'client'},check)
            return {ok:true,identity:{provider:'npm',requirement:'required',authentication:'authenticated',
              basis:'verified',subject:record.subject,displayName:record.displayName,verifiedAt:record.verifiedAt}}
          }
          const identity={provider:'npm',requirement:'required',authentication:ok===true?'authenticated':'unknown'}
          return ok===true?{ok:true,identity}:{...fail('OPERATION_FAILED'),identity}
        }
        return ok===true?{ok:true}:fail('OPERATION_FAILED')
      }finally{active=false}
    }catch{return fail('OPERATION_FAILED')}
  }
}
