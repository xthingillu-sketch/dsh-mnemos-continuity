import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { test } from 'node:test'

test('npm distribution contains runtime sources and installation scripts only in code directories', () => {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
  const [pack] = JSON.parse(execFileSync(process.execPath, [process.env.npm_execpath, 'pack', '--dry-run', '--ignore-scripts', '--json'], { encoding: 'utf8' }))
  const files = new Set(pack.files.map(f => f.path))
  for (const removed of ['src/compaction-snapshot.js','src/snapshot-registration.js']) assert.ok(!files.has(removed),`retired module shipped: ${removed}`)
  assert.ok(files.has('src/session-event.js'))
  for (const f of ["docs/context.md","docs/workspaces.md","docs/work-agent.md","docs/tool-presentation.md","docs/curation-channel.md"]) assert.ok(files.has(f), f)
  assert.deepEqual([...files].filter(x=>x.startsWith("dev-lab/") || /[.](tgz|zip|asar|lock)$/.test(x)),[])
  const scripts = ['constitution-path', 'default-constitution', 'init-constitution', 'update-constitution'].map(n => `scripts/${n}.mjs`)
  scripts.push('scripts/memory-integrity-check.mjs')
  for (const file of ['src/pointer-store.js', 'src/pointer-ref.js', 'docs/pointers.md']) {
    assert.ok(files.has(file), `missing Ref support: ${file}`)
  }
  assert.ok(files.has('docs/maps.md'), 'missing map upgrade and rollback guide')
  for (const f of ['src/task-log.js','docs/task-logs.md']) assert.ok(files.has(f), `missing task log support: ${f}`)
  for (const f of ['src/attachment.js','src/attachment-journal.js','docs/attachments.md']) {
    assert.ok(files.has(f), `missing recoverable write support: ${f}`)
  }
  assert.deepEqual([...files].filter(f => /[.]sqlite(?:$|[-.])/i.test(f)), [])
  const sources = readdirSync('src').filter(n => n.endsWith('.js')).map(n => `src/${n}`)
  const required = ['package.json', manifest.main.slice(2), manifest.dsh.bundle.patch.slice(2), 'INSTALL.md', 'VERSION.md', ...scripts, ...sources,'docs/gateway-bilibili.md','docs/gateway-douyin.md','docs/gateway-github.md','docs/service-gateway.md']
  assert.deepEqual([...files].filter(x=>/^(capabilities|test)\/|[.]local[./]|(^|\/)\.env/.test(x)),[])
  assert.deepEqual([...files].filter(x=>x.startsWith('examples/')).sort(),["examples/gateway/README.md","examples/gateway/SOURCES.md","examples/gateway/bili-identity.mjs","examples/gateway/bili_author_and_posts.json.example","examples/gateway/bili_hot_and_keywords.json.example","examples/gateway/bili_video_and_comments.json.example","examples/gateway/check-platforms.mjs","examples/gateway/douyin-native.py","examples/gateway/douyin-tools.json.example","examples/gateway/douyin-write.py","examples/gateway/generate.mjs","examples/gateway/modules.json.example","examples/gateway/offline.mjs","examples/gateway/platforms.mjs","examples/gateway/text-cli.mjs"])
  for (const name of required) assert.ok(files.has(name), `missing: ${name}`)
  const extra = [...files].filter(name => ((name.startsWith('src/') || name.startsWith('scripts/')) && !required.includes(name)) || /[.](bak|tmp|log|zstd)([-.]|$)/i.test(name))
  assert.deepEqual(extra, [])
  assert.ok(!files.has('toolset-preview.local.json'))
  assert.ok(!files.has('modules.local.json'))
  assert.ok(![...files].some(f=>f.startsWith('capabilities.local/')))
  assert.ok(!files.has('toolsets.local.json'))
  assert.ok(!files.has('accounts.local.json'), 'local policy must not ship')
  assert.ok(!files.has('bilibili.local.json'), 'machine binding must stay local')
  assert.ok(files.has('client.js'))
  assert.equal(pack.version, manifest.version)
})

test('the main command runs every Ref, Map, Log and attachment suite without packaging test fixtures', () => {
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'))
  for (const [prefix,script] of [['pointer','test:refs'], ['map','test:maps'], ['log','test:logs'], ['attach','test:attach']]) {
    const suites = readdirSync('test').filter(n => n.startsWith(prefix+'-') && n.endsWith('.test.js')).map(n => `test/${n}`).sort()
    for (const kind of ['host','races']) assert.ok(suites.includes(`test/${prefix}-${kind}.test.js`))
    assert.ok(scripts.test.split(' && ').includes('npm run '+script))
    assert.deepEqual(scripts[script].split(' ').slice(0,2), ['node','--test'])
    assert.deepEqual(scripts[script].split(' ').slice(2).sort(),suites)
  }
})

test("new state suites run in the source tree; the lab never ships in the runtime package",()=>{
  const {scripts}=JSON.parse(readFileSync("package.json","utf8"))
  const expected=readdirSync("test").filter(x=>/^(work-|agent-|context-|presentation-|state-|curation-channel)/.test(x)&&x.endsWith(".test.js")).map(x=>"test/"+x).sort()
  assert.ok(expected.includes("test/curation-channel.test.js"))
  assert.ok(scripts.test.split(" && ").includes("npm run test:state"))
  assert.deepEqual(scripts["test:state"].split(" ").slice(2).sort(),expected)
})

test('candidate metadata matches the target host and public guides', () => {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
  // A minimum, never an exact host pin: future releases need no manifest edit.
  assert.equal(manifest.engines.dsh, '>=0.3.0-rc.1')
  for (const guide of ['README.md', 'README.en.md', 'VERSION.md', 'INSTALL.md']) {
    const text = readFileSync(guide, 'utf8')
    assert.ok(text.split(String.fromCharCode(10))[0].includes(`v${manifest.version}`), guide)
    assert.ok(text.includes(manifest.engines.dsh), guide)
  }
})
