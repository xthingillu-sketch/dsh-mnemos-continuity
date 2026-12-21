"""Static candidate inventory only. Never imports the supplied module."""
import ast, hashlib, json, pathlib, sys
source = pathlib.Path(sys.argv[1])
if source.stat().st_size > 4_000_000: raise ValueError('too large')
raw = source.read_bytes()
items = []
for fn in ast.parse(raw).body:
    if not isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)): continue
    for dec in fn.decorator_list:
        name = ast.unparse(dec.func if isinstance(dec, ast.Call) else dec)
        if name not in ('restricted_tool', 'mcp.tool', 'server.tool'): continue
        items.append({'name': fn.name, 'parameters': [a.arg for a in fn.args.args + fn.args.kwonlyargs], 'line': fn.lineno})
        break
print(json.dumps([{'source': source.name, 'sha256': hashlib.sha256(raw).hexdigest(), 'scope': 'static candidates only; no grants', 'items': items}], indent=2))
