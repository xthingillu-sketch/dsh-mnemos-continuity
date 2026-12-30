import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHost, echoTool, textOf } from '../dev-lab/host-harness.mjs'
import { materialize } from '../dev-lab/materialize-host.mjs'
import { createSessionFixtures, sdkNames, sdkSection } from './state-host-support.mjs'

test("host cache alone cannot substitute for the requested installed archive", t => {
  const outRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mnemos-cache-check-'))
  t.after(() => fs.rmSync(outRoot, { recursive: true, force: true }))
  const asarPath = path.join(outRoot, 'absent.asar')
  const stamp = path.join(outRoot, '.manifest.json')
  const text = JSON.stringify({asar: asarPath, packages: []})
  fs.writeFileSync(stamp, text)
  assert.throws(() => materialize({outRoot, asarPath}))
  assert.equal(fs.readFileSync(stamp, 'utf8'), text)
})

test('offline host uses the installed DSH 0.4.0-rc.2 package closure', async () => {
  const info = materialize()
  const manifest = JSON.parse(fs.readFileSync(path.join(info.outRoot, '@deepseek-ai', 'dsh-tools', 'package.json'), 'utf8'))
  assert.equal(manifest.version, '0.4.0-rc.2')
  const ptc = JSON.parse(fs.readFileSync(path.join(info.outRoot, '@deepseek-ai', 'dsh-tool-registry-ptc', 'package.json'), 'utf8'))
  assert.equal(ptc.version, '0.4.0-rc.2')
  assert.ok(info.packages.includes('@deepseek-ai/dsh-system-prompt'))
  assert.ok(info.packages.includes('@deepseek-ai/dsh-session-store'))
})

test('real PTC registry + real tool pipeline execute a program binding (in-process runtime substitute)', async (t) => {
  const host = await createHost()
  t.after(() => host.dispose())
  const seen = []
  host.registerTool(echoTool('lab_echo', { description: 'Echo a value for the host lab.', onCall: (args) => seen.push(args) }))
  await host.mountPtc()
  const { session } = await host.newSession('sess-host-baseline-ptc')
  const { agent } = await host.newAgent(session)
  const { assembly, step } = await host.assemble({ session, agent })
  assert.deepEqual(assembly.tools.map(tool => tool.name), ['run_code'])
  assert.deepEqual(sdkNames(sdkSection(assembly).text), ['lab_echo'])
  const batch = await host.runCode({ agent, step, callId: 'lab-root', code: "const r = await tools.lab_echo({ value: 'abc' }); inspect(r);" })
  assert.equal(batch.results.length, 1)
  const result = batch.results[0].result
  assert.equal(result.isError, false, result.isError ? result.error.message : '')
  assert.deepEqual(seen, [{ value: 'abc' }])
  assert.match(textOf(result.content), /abc/)
  // The real run_code path recorded PTC dispatch events into the real Session log.
  const raw = await session.readEvents(0, session.seq)
  assert.ok(raw.some(event => event.type === 'tool/ptc-dispatch-start'))
  assert.ok(raw.some(event => event.type === 'tool/ptc-dispatch'))
})

test('real Session: replace shadows the exact surface range, keeps raw events, and later appends stay visible', async (t) => {
  const host = await createHost()
  t.after(() => host.dispose())
  const { session } = await host.newSession('sess-host-baseline-surface')
  const f = createSessionFixtures(host, session)
  const system = f.system('SYSTEM HEAD')
  f.turnStart(1)
  f.stepStart(1, 0)
  const user = f.user('A original words')
  const assistant = f.assistant(1, 0, { text: 'calling', calls: [{ id: 'call_1', name: 'mnemos_context', arguments: '{}' }] })
  const call = f.toolCall(1, 0, { id: 'call_1', name: 'mnemos_context', arguments: '{}' })
  const toolResult = f.toolResult(1, 0, 'call_1', { text: 'done', callSeq: call.seq })
  f.stepEnd(1, 0)
  f.turnEnd(1)
  assert.deepEqual(session.surface.nodes, [system.seq, user.seq, assistant.seq, toolResult.seq])
  assert.equal(session.deriveMessages().length, 4)
  const note = host.llm.createUserMessage({
    content: [{ type: 'text', text: 'RESET NOTE' }],
    source: { kind: 'mnemos-work-reset', resetId: 'r1', workId: 'w1' },
  })
  const replacement = session.append('user/message', note, {
    surfaceOp: { op: 'replace', startSeq: user.seq, endSeq: toolResult.seq },
    sourceEventSeqs: [user.seq, assistant.seq, toolResult.seq],
  })
  assert.deepEqual(session.surface.nodes, [system.seq, replacement.seq])
  let derived = session.deriveMessages()
  assert.deepEqual(derived.map(message => message.role), ['system', 'user'])
  assert.equal(textOf(derived[1].content), 'RESET NOTE')
  // Raw log still contains the original user, assistant, tool call and tool result.
  const raw = await session.readEvents(0, session.seq)
  assert.ok(raw.some(event => event.type === 'user/message' && event.seq === user.seq))
  assert.ok(raw.some(event => event.type === 'assistant/message' && event.seq === assistant.seq))
  assert.ok(raw.some(event => event.type === 'tool/call' && event.seq === call.seq))
  assert.ok(raw.some(event => event.type === 'tool/result' && event.seq === toolResult.seq))
  const next = f.user('follow-up instruction')
  assert.deepEqual(session.surface.nodes, [system.seq, replacement.seq, next.seq])
  derived = session.deriveMessages()
  assert.deepEqual(derived.map(message => message.role), ['system', 'user', 'user'])
  assert.equal(textOf(derived[2].content), 'follow-up instruction')
})
