import {ServiceFault} from './service-pipeline.js'
import { request } from 'node:http'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { promisify } from 'node:util'

// Loopback only. No redirect following, proxy, ambient cookies or model-supplied headers.
function exchange(url,signal,message,version) {
  if(url.hostname!=='127.0.0.1'||url.protocol!=='http:'||url.username||url.password)throw Error()
  return new Promise((resolve,reject)=>{
    const body=message && JSON.stringify(message)
    const headers=body?{'content-type':'application/json',accept:'application/json, text/event-stream'}:{accept:'application/json'}
    if(version)headers['MCP-Protocol-Version']=version
    const req=request(url,{signal,agent:false,method:body?'POST':'GET',headers},res=>{
      const stop=()=>{res.destroy();reject(new ServiceFault('HTTP_FAILED'))}
      res.on('error',reject)
      if(res.headers['mcp-session-id'])return stop() // stateful transport not supported
      if(body&&!message.id){if(res.statusCode!==202)return stop();res.destroy();resolve();return}
      if(res.statusCode!==200||!/^application\/json(?:;|$)/i.test(res.headers['content-type']||''))return stop()
      let size=0;const chunks=[]
      res.on('data',chunk=>{size+=chunk.length;if(size>65536)return stop();chunks.push(chunk)})
      res.on('end',()=>{try{resolve(JSON.parse(Buffer.concat(chunks).toString()))}catch{reject(Error())}})
    })
    req.on('error',()=>reject(new ServiceFault('CONNECTION_FAILED')));req.end(body)
  })
}

async function mcp(s,t,args,signal) {
  const url=new URL(s.path,s.origin), protocol='2025-06-18'
  const rpc=async(id,method,params)=>{
    const response=await exchange(url,signal,{jsonrpc:'2.0',id,method,params},id===1?undefined:protocol)
    if(response?.jsonrpc!=='2.0'||response.id!==id||response.error||!response.result)throw Error()
    return response.result
  }
  const init=await rpc(1,'initialize',{protocolVersion:protocol,capabilities:{},clientInfo:{name:'mnemos',version:'1'}})
  if(init.protocolVersion!==protocol||!init.capabilities?.tools)throw Error()
  await exchange(url,signal,{jsonrpc:'2.0',method:'notifications/initialized'},protocol)
  const result=await rpc(2,'tools/call',{name:t.name,arguments:args})
  if(result.isError||!Array.isArray(result.content))throw new ServiceFault('MCP_REJECTED')
  return result.structuredContent??result.content
}

async function cli(s,t,signal) {
  if(!isAbsolute(s.executable)||s.executable.startsWith('\\\\')||/\.(bat|cmd|ps1|sh)$/i.test(s.executable))throw Error()
  const digest=createHash('sha256')
  for await(const chunk of createReadStream(s.executable,{signal}))digest.update(chunk)
  if(digest.digest('hex')!==s.sha256)throw new ServiceFault('SOURCE_CHANGED')
  const {stdout}=await promisify(execFile)(s.executable,t.argv,{signal,timeout:8000,windowsHide:true,
    maxBuffer:65536,cwd:dirname(s.executable),shell:false,env:process.platform==='win32'?{SystemRoot:process.env.SystemRoot}:{LANG:'C'}})
  return stdout.trim()
}

export async function callLocal(s,t,args,signal) {
  if(s.adapter==='cli')return cli(s,t,signal)
  if(s.adapter==='mcp')return mcp(s,t,args,signal)
  if(s.adapter!=='http')throw Error()
  const url=new URL(t.path,s.origin)
  for(const [k,v] of Object.entries(args))url.searchParams.set(k,String(v))
  const result=await exchange(url,signal)
  if(s.id==='ollama'&&['models','running'].includes(t.name))return result.models.map(({name,size})=>({name,size}))
  return result
}
