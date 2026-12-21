import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,writeFileSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
import {execFileSync} from 'node:child_process'
import {registerIdentity,adapt} from './bili-identity.mjs'
import {loadBili,biliViews} from '../../src/service-bilibili.js'
import {loadToolsets} from '../../src/toolset.js'
import {createServiceGateway} from '../../src/service-gateway.js'
import {github} from '../../src/github.js'
const root=mkdtempSync(join(tmpdir(),'mnemos-adapter-')),here=dirname(fileURLToPath(import.meta.url))
const tool=join(here,'platforms.mjs'),read=f=>JSON.parse(readFileSync(f,'utf8'))
const build=(kind,entry)=>{const dest=join(root,kind);execFileSync(process.execPath,[tool,kind,dest,process.execPath,entry],{stdio:'ignore'});return dest}
let probe,loggedIn=false
registerIdentity({registerTool:(name,spec,fn)=>{assert.equal(name,'bilibili_whoami');probe=fn}},async()=>({isLogin:loggedIn,mid:123}))
assert.equal((await probe()).structuredContent.uid,undefined);loggedIn=true;assert.equal((await probe()).structuredContent.uid,'123')
const entry=join(root,'fixture.mjs')
const code=adapt(['async function checkCookieValidity() {',' const json = (await resp.json());',' if (json.code === 0) return true;','}','registerDownloadTools(server);'].join('\n'))
assert.throws(()=>adapt(code));writeFileSync(entry,code);writeFileSync(join(root,'safety.js'),'')
const bili=build('bili',entry),file=join(bili,'bilibili.local.json')
assert.equal(loadBili(file),undefined);writeFileSync(file,JSON.stringify({...read(file),enabled:true}))
const sets=new Map();sets.bindings=read(join(bili,'modules.local.json'))
const api=createServiceGateway({builtin:loadBili(file),views:biliViews,toolsets:sets,recipes:true,recipeDirectory:join(bili,'capabilities.local')})
const r=await api({action:'inspect',service:'recipes'},{agent:{session:{id:'test'}}})
assert.equal(r.items?.length,3,JSON.stringify(r));assert.ok(r.items.every(x=>x.access!=='direct'))
const dy=build('douyin',entry),dyWrite=build('douyin-write',entry)
const dySource=read(join(dy,'toolsets.local.json'))[0];dySource.executable=join(root,'python.exe') // metadata only
assert.equal(loadToolsets(JSON.stringify([dySource])).get('douyin-native').service.tools.length,9)
assert.ok(existsSync(join(dyWrite,'douyin-write.local.py')))
const folder=build('github','123'),{uid}=read(join(folder,'github.local.json'))
const config={githubEnabled:true,githubGrants:[]}
const mock=github({uid,config,api:async path=>path==='user'?{login:'demo',id:123}:[{full_name:'demo/project',id:12,permissions:{pull:true}}]})
config.githubDirectory=JSON.stringify(await mock.sync());assert.equal((await mock.handle({action:'repositories'})).items[0].enabled,false)
const denied=await mock.handle({action:'write',service:'github',account:'gh-123',repo:'demo/project',tool:'issue_create',args:{title:'fixture'},requestOnce:true},{agent:{session:{id:'offline-test'}}})
assert.equal(denied.code,'PERMISSION_DENIED')
console.log('OK: identity probe, 3 recipes, 9 read tools, write adapter staged, GitHub default deny (offline fixtures)')
