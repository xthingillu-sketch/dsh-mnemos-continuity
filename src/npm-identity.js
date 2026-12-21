import {spawn} from 'node:child_process'
import {join,isAbsolute} from 'node:path'
import {existsSync} from 'node:fs'

// npm owns authentication. Accept only one bounded public username; never expose raw output.
export async function npmIdentity({check,signal}){
  const {LOCALAPPDATA,USERPROFILE,SystemRoot,APPDATA,TEMP,TMP}=process.env
  if(process.platform!=='win32'||!LOCALAPPDATA||!USERPROFILE||!isAbsolute(LOCALAPPDATA)||!isAbsolute(USERPROFILE))return false
  const dir=join(LOCALAPPDATA,'Programs','nodejs')
  const node=join(dir,'node.exe'),cli=join(dir,'node_modules','npm','bin','npm-cli.js')
  if(!existsSync(node)||!existsSync(cli))return false
  const args=[cli,'whoami','--registry=https://registry.npmjs.org/','--strict-ssl=true',
    '--ignore-scripts','--logs-max=0','--loglevel=silent','--fetch-retries=0','--fetch-timeout=10000','--no-update-notifier']
  check()
  return new Promise(resolve=>{
    const child=spawn(node,args,{cwd:dir,env:{LOCALAPPDATA,USERPROFILE,HOME:USERPROFILE,SystemRoot,APPDATA,TEMP,TMP},
      shell:false,stdio:['ignore','pipe','ignore'],windowsHide:true,signal,timeout:15000})
    let name='',invalid=false
    child.stdout.setEncoding('utf8')
    child.stdout.on('data',part=>{if(name.length+part.length>68)invalid=true;else if(!invalid)name+=part})
    child.once('error',()=>resolve(false))
    child.once('close',code=>{
      const subject=name.trim()
      resolve(code===0&&!signal?.aborted&&!invalid&&/^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(subject)?{subject}:false)
    })
  })
}
