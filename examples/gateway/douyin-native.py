# Mnemos adapter only. Upstream: kdcadmin/dsh_douyin_tools, vendor/douyin-mcp.
import os,sys,pathlib,hashlib,asyncio,importlib.util,json,re,contextlib,io
entry=pathlib.Path('__REVIEWED_PATH__')
if not entry.is_absolute() or hashlib.sha256(entry.read_bytes()).hexdigest()!='__REVIEWED_SHA256__':raise RuntimeError('review upstream and generate a pinned copy first')
from mcp.server.fastmcp import FastMCP
from contextlib import asynccontextmanager
os.environ.update(DOUYIN_ALLOW_WRITES='0',DOUYIN_OPEN_LOGIN='0',DOUYIN_HEADLESS='1',DOUYIN_MCP_TOOLS='douyin_check_credential')
spec=importlib.util.spec_from_file_location('dy_source',entry)
dy=importlib.util.module_from_spec(spec);sys.modules['dy_source']=dy
with contextlib.redirect_stdout(io.StringIO()):spec.loader.exec_module(dy)
@asynccontextmanager
async def lifecycle(server):
    try: yield {}
    finally: await dy._browser.close()
server=FastMCP('douyin-readonly',lifespan=lifecycle)
async def public_identity():
    page=await dy._browser.page()
    await dy._goto(page,'https://www.douyin.com/user/self',settle=0.65)
    label=page.locator('[data-e2e=user-detail] [data-e2e=user-info]').get_by_text(re.compile(r'^抖音号[：:]'))
    await label.first.wait_for(state='visible',timeout=5000)
    if await label.count()!=1 or not re.fullmatch(r'https://www[.]douyin[.]com/user/self/?(?:[?].*)?',page.url): raise ValueError()
    x=re.fullmatch(r'抖音号[：:]\s*([A-Za-z0-9][A-Za-z0-9_.-]{0,63})',(await label.inner_text()).strip())
    if not x: raise ValueError()
    return x.group(1)
@server.tool()
async def identity() -> dict:
    try: return {'subject':await public_identity(),'authenticated':True}
    except Exception: return {'authenticated':False}
SAFE={'douyin_hot':dy.douyin_hot,'douyin_hot_videos':dy.douyin_hot_videos,'douyin_search':dy.douyin_search,'douyin_feed':dy.douyin_feed,'douyin_video':dy.douyin_video,'douyin_comments':dy.douyin_comments,'douyin_check_reply':dy.douyin_check_reply,'douyin_my_posts':dy.douyin_my_posts}
FIELDS='word sentence_id hot_value discuss_video_count aweme_id title desc author digg comment_count comment share duration publish_time cid nickname user kind text content like_count create_time matched found exists replied count complete days'.split()
def project(row):
    if not isinstance(row,dict): raise ValueError()
    return {k:(v[:240] if isinstance(v,str) else v) for k,v in row.items() if k in FIELDS and type(v) in (str,int,bool,float)}
async def query(name,args):
    if name=='douyin_whoami':
        await public_identity()
        return json.dumps({'profile_visible':True})
    for k,v in args.items():
        if type(v)==int and not 1<=v<={'scrolls':6,'days':30}.get(k,20):raise ValueError('range')
        if type(v)==str and (len(v)>160 or re.search(r'[\x00-\x1f]',v)): raise ValueError('text')
        if k in ('aweme_id','parent_cid','sentence_id') and v and not re.fullmatch('[0-9]{1,32}',v):raise ValueError('id')
    if name=='douyin_hot_videos' and bool(args['word'])==bool(args['sentence_id']):raise ValueError('choose one')
    if name=='douyin_comments':args['compact']=False
    raw=json.loads(await SAFE[name](**args))
    if raw.get('ok') is not True:raise ValueError('source failure')
    out=project(raw)
    if isinstance(raw.get('items'),list):
        rows=[]
        for item in raw['items'][:20]:
            value=project(item)
            if not value:raise ValueError('unknown row format')
            if len(json.dumps(rows+[value],ensure_ascii=False))>8000:break
            rows.append(value)
        out.update(items=rows,truncated=len(rows)<len(raw['items']))
    if not out:raise ValueError('unsupported response')
    return json.dumps(out,ensure_ascii=False)

@server.tool()
async def douyin_hot(limit: int = 5) -> str:
    return await query('douyin_hot', locals())

@server.tool()
async def douyin_hot_videos(sentence_id: str = '', word: str = '', num: int = 5) -> str:
    return await query('douyin_hot_videos', locals())

@server.tool()
async def douyin_search(keyword: str, num: int = 5, order: str = 'general') -> str:
    return await query('douyin_search', locals())

@server.tool()
async def douyin_feed(num: int = 5, scrolls: int = 2) -> str:
    return await query('douyin_feed', locals())

@server.tool()
async def douyin_video(aweme_id: str) -> str:
    return await query('douyin_video', locals())

@server.tool()
async def douyin_comments(aweme_id: str, num: int = 5) -> str:
    return await query('douyin_comments', locals())

@server.tool()
async def douyin_check_reply(aweme_id: str, parent_cid: str, text: str) -> str:
    return await query('douyin_check_reply', locals())

@server.tool()
async def douyin_my_posts(days: int = 1) -> str:
    return await query('douyin_my_posts', locals())

@server.tool()
async def douyin_whoami() -> str:
    return await query('douyin_whoami', locals())
if __name__=='__main__':server.run(transport='stdio')
