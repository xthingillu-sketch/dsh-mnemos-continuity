// A standalone, bounded, read-only CLI. No network, configuration or credentials.
const [command, text, ...extra] = process.argv.slice(2)
if (!text || extra.length || [...text].length > 160 || /[\x00-\x1f]/.test(text)) process.exit(2)
const count = value => Array.from(value).length
switch (command) {
  case 'length': console.log(count(text)); break
  case 'bytes': console.log(Buffer.byteLength(text,'utf8')); break
  case 'batch': {
    const items=text.split('|').map(v=>v.trim())
    if (items.length>8 || items.some(x=>!x)) process.exit(2)
    console.log(JSON.stringify(items.map((s,index)=>({index,length:count(s),bytes:Buffer.byteLength(s,'utf8')}))))
    break
  }
  default: process.exit(2)
}
