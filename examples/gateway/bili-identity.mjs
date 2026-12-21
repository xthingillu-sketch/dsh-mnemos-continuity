// Mnemos-only extension for Iseenope/bilibili-mcp-server 1.2.0.
// Print a reviewable copy; do not overwrite or execute the upstream entry.
import {readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
export function registerIdentity(server, current) {
    server.registerTool('bilibili_whoami', {
        description: '查询原客户端当前登录主体。无参数，只返回公开 UID、昵称及登录状态。',
        inputSchema: {},
        annotations: { readOnlyHint: true, destructiveHint: false },
    }, async () => {
        let data;
        try { data = await current(); } catch { /* no identity proof */ }
        const mid = data?.mid;
        const uid = Number.isSafeInteger(mid) ? String(mid) : typeof mid === 'string' ? mid : '';
        const verified = data?.isLogin === true && /^[1-9][0-9]{0,16}$/.test(uid);
        const result = verified ? { loggedIn: true, uid } : { loggedIn: data?.isLogin === false ? false : null };
        if (verified && typeof data.uname === 'string' && data.uname.length <= 64 && !/[\x00-\x1f]/.test(data.uname)) result.nickname = data.uname;
        return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
    });
}
export function adapt(text){
  if(text.includes('bilibili_whoami'))throw Error('already provides an identity probe')
  const replace=(before,after)=>{if(text.split(before).length!==2)throw Error('upstream layout differs');text=text.replace(before,()=>after)}
  replace('async function checkCookieValidity() {','async function checkCookieValidity(identityOnly = false) {')
  const start=text.indexOf('async function checkCookieValidity(')
  const marker='const json = (await resp.json());'
  const at=text.indexOf(marker,start),end=text.indexOf('\n}',start)
  if(at<start||end<at||!text.slice(at,end).includes('json.code === 0'))throw Error('unrecognized login check')
  const point=at+marker.length
  text=text.slice(0,point)+"\n        if (identityOnly) return json.code === 0 ? json.data : json.code === -101 ? {isLogin:false} : undefined;"+text.slice(point)
  const anchor='registerDownloadTools(server);'
  replace(anchor,anchor+'\n'+registerIdentity.toString()+'\nregisterIdentity(server, () => checkCookieValidity(true));')
  return text
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  if(process.argv.length!==4)throw Error('node bili-identity.mjs INPUT NEW_FILE')
  writeFileSync(process.argv[3],adapt(readFileSync(process.argv[2],'utf8')),{flag:'wx'})
}
