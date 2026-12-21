import {createHash} from 'node:crypto'
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {join,resolve} from 'node:path'
export const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')
export function save(root,name,data){writeFileSync(join(root,name),JSON.stringify(data,null,2)+'\n',{flag:'wx',mode:0o600})}
export function generate(root){
  mkdirSync(root,{recursive:false})
  const script=fileURLToPath(new URL('./text-cli.mjs',import.meta.url))
  const method=(name,description,tags)=>({name,description,tags,auth:'none',risk:'read',returns:'短文本统计',params:{text:{type:'string',description:'输入短文本，最多 160 个码点',required:true}},argv:[name,{param:'text'}]})
  const source={kind:'cli',id:'text-metrics',description:'短文本统计',executable:process.execPath,sha256:digest(process.execPath),script,scriptHash:digest(script),tools:[
    method('length','统计标题的 Unicode 码点数',['标题','字数','长度']),
    method('bytes','统计标题的 UTF-8 字节数',['标题','字节']),
    method('batch','批量统计标题长度，用竖线分隔，不超过八条',['批量','标题'])]}
  save(root,'toolsets.local.json',[source])
  save(root,'modules.local.json',[{id:'editor',description:'编辑台：标题检查',routes:{title_length:'text-metrics:length',title_bytes:'text-metrics:bytes',titles:'text-metrics:batch'}}])
  const caps=join(root,'capabilities.local');mkdirSync(caps)
  save(caps,'title_report.json',{name:'title_report',revision:1,source:'text-metrics',purpose:'标题体检｜输入一个标题，同时返回码点数与字节数。',alternative:'只查字数请用 text-metrics.length。',tags:['标题','体检','字节'],inputs:['text'],steps:[['chars','length','码点数'],['bytes','bytes','UTF-8 字节数']],flow:{bytes:{dependsOn:['chars'],optional:true}}})
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  if(process.argv.length!==3)throw Error('node generate.mjs NEW_DIRECTORY')
  generate(resolve(process.argv[2]))
}
