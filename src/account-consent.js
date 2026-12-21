import {randomUUID} from 'node:crypto'

// Never consult machine approval, session permission mode or a cached decision.
export async function accountConsent(ctx,exec,detail){
  const agent=exec?.agent,session=agent?.session,sessionId=session?.id
  if(!sessionId||exec.signal?.aborted||typeof detail!=='string'||!detail||detail.length>2000)return 'denied'
  const id='account-'+randomUUID(),approve='仅允许本次',reject='拒绝'
  const deadline=AbortSignal.timeout(90000)
  const signal=exec.signal?AbortSignal.any([deadline,exec.signal]):deadline
  try{
    const result=await ctx.get('userQuestions')?.ask({agent,signal,questions:[{
      id,header:'Mnemos · 账号授权',question:'是否允许这一次账号操作？不会更改长期权限。',
      detail,options:[{label:reject},{label:approve}],intent:{kind:'approval',approve,reject}
    }]})
    if(signal.aborted||exec.agent!==agent||agent.session!==session||session.id!==sessionId)return 'denied'
    const answers=result?.answers,a=answers?.[0]
    if(Array.isArray(answers)&&answers.length===1&&a?.id===id&&a.custom===undefined&&
       Array.isArray(a.selected)&&a.selected.length===1&&a.selected[0]===approve)return 'allowed-once'
  }catch{/* No foreground UI, skip, cancellation and timeout are not consent. */}
  return 'denied'
}
