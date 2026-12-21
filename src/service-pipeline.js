import {bindInputs,recoverable} from './recipe-flow.js'
// Public diagnostics never include raw exceptions or arguments.
const reasons={
  "NESTED_PIPELINE": "组合查询不能嵌套进批次，请直接调用该组合",
  "INVALID_INPUT": "请求字段或类型错误",
  "INVALID_ARGUMENTS": "参数与工具声明不符",
  "INVALID_ACTION": "操作不支持",
  "UNKNOWN_SERVICE": "模块未登记或映射不可用",
  "UNKNOWN_TOOL": "来源没有该工具",
  "DISABLED": "模块或网关已停用",
  "NO_SESSION": "缺少会话",
  "VERSION_MISMATCH": "工具版本或路由已变化",
  "INVALID_REGISTRY": "服务清单无效",
  "ACCOUNT_REQUIRED": "需指定身份",
  "ACCOUNT_UNAVAILABLE": "身份未配置或不可用",
  "ACCOUNT_REVOKED": "身份已停用",
  "ACCOUNT_EXPIRED": "身份已过期",
  "ACCOUNT_NOT_APPLICABLE": "工具不接受账号",
  "ACCOUNT_MISMATCH": "登录账号与登记身份不符",
  "IDENTITY_UNVERIFIED": "未核实登录主体",
  "AUTH_REJECTED": "来源拒绝认证",
  "LOGIN_REQUIRED": "原客户端需要登录",
  "PERMISSION_DENIED": "来源或身份未授权",
  "APPROVAL_REQUIRED": "需要本次账号审批",
  "APPROVAL_DENIED": "未获本次同意或审批已超时",
  "INVALID_POLICY": "权限策略无效",
  "BUSY": "来源繁忙或超过并发上限",
  "TIMEOUT": "调用超时",
  "CANCELED": "调用已取消",
  "RESULT_TOO_LARGE": "结果超过大小限制",
  "SENSITIVE_RESULT": "输出含敏感信息，已拦截",
  "INVALID_OPERATION": "操作定义无效",
  "UNKNOWN_OPERATION": "操作未登记",
  "OPERATION_DENIED": "操作未获许可",
  "OPERATION_UNAVAILABLE": "操作配置不可用",
  "OPERATION_FAILED": "操作失败，未提供可公开的原因",
  "INVALID_SCOPE": "查询范围无效",
  "INVALID_QUERY": "查询条件无效",
  "INVALID_DIRECTORY": "目录格式无效",
  "INVALID_SELECTION": "选择的工具不存在或重复",
  "DESCRIPTION_TOO_LARGE": "工具说明超出限制",
  "SOURCE_CHANGED": "来源文件摘要不匹配",
  "SOURCE_UNAVAILABLE": "无法读取或启动来源",
  "MCP_PROTOCOL": "MCP 响应格式或请求编号不符",
  "MCP_CLOSED": "MCP 在应答前关闭",
  "MCP_SCHEMA": "MCP 工具目录或参数与声明不符",
  "MCP_REJECTED": "MCP 明确返回错误",
  "CLI_FAILED": "CLI 执行失败",
  "HTTP_FAILED": "本机 HTTP 状态或响应格式异常",
  "CONNECTION_FAILED": "无法连接本机服务",
  "INVALID_RESULT": "来源返回格式不符合约定",
  "FAILED": "底层执行失败，未提供可公开的原因",
  "INVALID_PIPELINE": "需要 1 至 12 个具名步骤，名称不能重复",
  "SESSION_CHANGED": "调用会话已改变"
}
export class ServiceFault extends Error { constructor(code){super(code);this.code=code} }
export function diagnose(r){
  if(r.ok||r.reason)return r
  return {...r,reason:Object.hasOwn(reasons,r.code)?reasons[r.code]:reasons.FAILED}
}
export async function pipeline(input,exec,call,validId,flows=[],prefix=[]){
  const bad=()=>diagnose({ok:false,code:'INVALID_PIPELINE'})
  if(Object.keys(input).some(k=>!['action','steps'].includes(k))||!Array.isArray(input.steps)||!input.steps.length||input.steps.length>12)return bad()
  const plan=structuredClone(input.steps),seen=new Set(),session=exec?.agent?.session,sid=session?.id
  for(const [i,s] of plan.entries()){
    if(!s||![s.id,s.service,s.tool].every(validId)||seen.has(s.id)||Object.keys(s).some(k=>!['id','service','tool','args','account','version','requestOnce'].includes(k)))
      return {...bad(),reason:`第 ${i+1} 步标识无效、重复或含不支持的字段`}
    seen.add(s.id)
  }
  const steps=plan.map(({id,service,tool},i)=>({index:i+1,id,service,tool,status:'skipped'}))
  const report={ok:true,outcome:'complete',source:'external',service:'pipeline',tool:'run',steps,result:{}}
  for(const [i,{id,...request}] of plan.entries()) {
    const row=steps[i],start=Date.now()
    const flow=flows[i],blocked=flow?.dependsOn.find(k=>!Object.hasOwn(report.result,k))
    if(flow)Object.assign(row,{optional:flow.optional,dependsOn:flow.dependsOn})
    let r
    if(exec?.signal?.aborted)r={ok:false,code:'CANCELED'}
    else if(!sid||exec.agent.session!==session||session.id!==sid)r={ok:false,code:sid?'SESSION_CHANGED':'NO_SESSION'}
    else if(prefix[i]?.id===id){
      const {value,originService,originTool}=prefix[i]
      Object.assign(row,{status:'reused',originService,originTool,elapsedMs:0});report.result[id]=value;continue
    }
    else if(blocked)r={ok:false,code:'DEPENDENCY_FAILED',reason:`依赖步骤 ${blocked} 未成功，未执行 ${id}`}
    else {
      const problem=flow&&bindInputs(flow,report.result,request.args)
      r=problem??await call({action:'call',...request},exec)
    }
    Object.assign(row,{originService:r.originService??row.service,originTool:r.originTool??row.tool,elapsedMs:Date.now()-start})
    if(r.ok&&JSON.stringify({...report.result,[id]:r.result}).length>12000)r={ok:false,code:'RESULT_TOO_LARGE',reason:'组合结果超过 12000 字符，请缩小单步输出'}
    if(!r.ok){
      const {code,reason}=diagnose(r)
      Object.assign(row,{status:code==='DEPENDENCY_FAILED'?'skipped':'failed',code,reason})
      if(flow?.optional&&recoverable.has(code)){
        if(report.ok)Object.assign(report,{ok:false,outcome:'partial',failedStep:id,code,reason})
        continue
      }
      return {...report,ok:false,outcome:'failed',failedStep:id,code,reason}
    }
    row.status='ok';report.result[id]=r.result
  }
  return report
}
