# Mnemos adapter only. Upstream: kdcadmin/dsh_douyin_tools, vendor/douyin-mcp.
import os,sys,pathlib,hashlib,asyncio,importlib.util,json,re,contextlib,io
entry=pathlib.Path('__REVIEWED_PATH__')
if not entry.is_absolute() or hashlib.sha256(entry.read_bytes()).hexdigest()!='__REVIEWED_SHA256__':raise RuntimeError('review upstream and generate a pinned copy first')
from mcp.server.fastmcp import FastMCP
from contextlib import asynccontextmanager
os.environ.update(DOUYIN_ALLOW_WRITES='1',DOUYIN_OPEN_LOGIN='0',DOUYIN_HEADLESS='1',DOUYIN_MCP_TOOLS='douyin_like,douyin_comment,douyin_publish')
spec=importlib.util.spec_from_file_location('dy_source',entry)
dy=importlib.util.module_from_spec(spec);sys.modules['dy_source']=dy
with contextlib.redirect_stdout(io.StringIO()):spec.loader.exec_module(dy)
@asynccontextmanager
async def lifecycle(server):
    try: yield {}
    finally: await dy._browser.close()
server=FastMCP('douyin-reviewed-actions',lifespan=lifecycle)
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
async def perform(name,values):
    expected=os.environ.get('MNEMOS_EXPECTED_PUBLIC_ID')
    if not expected or await public_identity()!=expected:raise ValueError('identity')
    if name in ('save_draft','publish'):
        base=pathlib.Path(__file__).parent/'outbox.local'
        filename=values.pop('filename')
        if not re.fullmatch(r'[A-Za-z0-9一-鿿_-]{1,80}[.]mp4',filename):raise ValueError('name')
        path=base/filename
        if path.resolve()!=path or not path.is_file():raise ValueError('media')
        with path.open('rb') as stream:
            if hashlib.file_digest(stream,'sha256').hexdigest()!=values.pop('digest'):raise ValueError('changed')
        result=await dy.douyin_publish(video_path=str(path),draft=name=='save_draft',ai_declare=True,**values)
    elif name=='comment':result=await dy.douyin_comment(**values)
    elif name=='like':result=await dy.douyin_like(**values)
    else:raise ValueError('unknown')
    data=json.loads(result)
    if data.get('ok') is not True:raise ValueError('unconfirmed')
    return 'acknowledged'
@server.tool()
async def douyin_like(aweme_id: str, undo: bool) -> str:
    return await perform('like',locals())
@server.tool()
async def douyin_comment(aweme_id: str, text: str, reply_cid: str = "") -> str:
    return await perform('comment',locals())
@server.tool()
async def douyin_save_draft(filename: str, title: str, digest: str) -> str:
    return await perform('save_draft',locals())
@server.tool()
async def douyin_publish(filename: str, title: str, digest: str) -> str:
    return await perform('publish',locals())
if __name__=='__main__':server.run(transport='stdio')
