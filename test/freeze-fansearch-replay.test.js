import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync } from 'node:zlib'
import { freezeReplay, projectReplaySteps } from '../scripts/freeze-fansearch-replay.mjs'

test('projects only outer action descriptions and visible text', () => {
  const run = { type: 'tool-call', id: 'outer', name: 'run_code', arguments: JSON.stringify({ description: 'check archive', code: 'private' }) }
  const step = { type: 'assistant/message', data: { turn: 1, step: 3, message: { content: [
    { type: 'reasoning', text: 'private' }, { type: 'text', text: 'visible' },
    { ...run, name: 'read', id: 'read' }, run, { ...run, id: 'malformed', arguments: '{invalid' },
    { ...run, id: 'unexecuted' }, { ...run, id: 'denied' }, { ...run, id: 'stale' },
  ] } } }
  const user = { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'request' }] } }
  const result = (callId, { step = 3, surfaceOp = 'append', error } = {}) => ({
    type: 'tool/result', surfaceOp, data: { turn: 1, step, error, message: { source: { callId } } },
  })
  assert.deepEqual(projectReplaySteps([step, user, step,
    result('outer', { surfaceOp: 'replace' }), result('malformed'), result('denied', { error: { code: 'PERMISSION_DENIED' } }),
    result('outer'), result('outer'), result('stale', { step: 4 }), { type: 'step/end' }, result('stale'),
  ]), [
    { user: 'request', assistant: 'visible', title: 'check archive' },
    { user: 'request', assistant: 'visible', title: '' },
  ])
})

test('automatic turns cannot inherit a previous human prompt', () => {
  const request = text => ({type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text}]}})
  const step = turn => [{type:'assistant/message',data:{turn,step:1,message:{content:[{type:'tool-call',id:'x',name:'run_code',arguments:'{}'}]}}},
    {type:'tool/result',surfaceOp:'append',data:{turn,step:1,message:{source:{callId:'x'}}}}]
  const events = [request('first'),...step(1),{type:'turn/end'},...step(2),request('second'),...step(3),
    {type:'turn/start'}, {type:'user/message',data:{source:{kind:'goal'}}},...step(4),request('  '),...step(5)]
  assert.deepEqual(projectReplaySteps(events).map(r=>r.user),['first','second'])
})

const rows = Array.from({ length: 30 }, (_, index) => ({
  user: 'user-sentinel Bearer ' + 'fixture'.repeat(4),
  assistant: index % 2 ? 'visible' : '', title: 'archive', code: 'argument-sentinel',
}))

test('freezeReplay selects deterministically, projects fields, and enforces strata', () => {
  const input = rows.map((row, index) => index === 0 ? { excluded: true } : row)
  const result = freezeReplay(input)
  assert.deepEqual(result, freezeReplay(input))
  assert.equal(result.noProse, 12)
  assert.equal(result.withProse, 12)
  assert.deepEqual(result.samples.map(s => s.id), [...Array.from({ length: 24 }, (_, i) => i + 2)])
  assert.deepEqual(result.samples.map(s => s.id), [...Array.from({ length: 23 }, (_, i) => i + 2), 25])
  assert.doesNotMatch(JSON.stringify(result), /fixture|argument-sentinel/)
  assert.throws(() => freezeReplay(rows.map(row => ({ ...row, assistant: 'visible' }))), /Insufficient/)
})

test("event input freezes completed steps without intermediate logs", async t => {
  const dir = await mkdtemp(join(tmpdir(), "mnemos-event-freeze-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const input = join(dir, "events.json"), output = join(dir, "frozen.json")
  const events = rows.flatMap(({ user, assistant, title }, turn) => {
    const callId = String(turn)
    return [
      { type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: user }] } },
      { type: "assistant/message", data: { turn, step: 1, message: { content: [
        { type: "text", text: assistant },
        { type: "tool-call", name: "run_code", id: callId, arguments: JSON.stringify({ description: title, code: "hidden-sentinel" }) },
      ] } } },
      { type: "tool/result", surfaceOp: "append", data: { turn, step: 1, message: { source: { callId } } } },
    ]
  })
  const script = fileURLToPath(new URL("../scripts/freeze-fansearch-replay.mjs", import.meta.url))
  const result = spawnSync(process.execPath, [script, "--events", "-", output], { encoding: "utf8", input: JSON.stringify(events) })
  assert.equal(result.status, 0, result.stderr)
  const frozen = await readFile(output, "utf8")
  assert.deepEqual(JSON.parse(frozen), freezeReplay(rows))
  assert.doesNotMatch(result.stdout + result.stderr + frozen, /fixture|hidden-sentinel/)
  assert.doesNotMatch(result.stdout, /user-sentinel/)
  const log = Buffer.concat(events.map(event => zstdCompressSync(JSON.stringify(event) + "\n")))
  await writeFile(input, log)
  const coverage = spawnSync(process.execPath, [script, "--coverage", "--zstd-jsonl", input], { encoding: "utf8" })
  assert.equal(coverage.status, 0, coverage.stderr)
  assert.deepEqual(JSON.parse(coverage.stdout), { empty: 0, generic: 0, specific: rows.length })
  assert.equal(coverage.stderr, "")
  const mixed = spawnSync(process.execPath, [script, "--coverage", "-"], { encoding: "utf8", input: JSON.stringify([
    { title: "" }, { title: "  Execute   command.  " }, { title: "private-title-sentinel" }, { excluded: true },
  ]) })
  assert.equal(mixed.status, 0, mixed.stderr)
  assert.deepEqual(JSON.parse(mixed.stdout), { empty: 1, generic: 1, specific: 1 })
  const compressedOutput = join(dir, "compressed.json")
  const compressed = spawnSync(process.execPath, [script, "--zstd-jsonl", input, compressedOutput], { encoding: "utf8" })
  assert.equal(compressed.status, 0, compressed.stderr)
  assert.equal(await readFile(compressedOutput, "utf8"), frozen)
  assert.deepEqual(await readFile(input), log)
  await writeFile(input, log.subarray(0, -1))
  const truncatedOutput = join(dir, "truncated.json")
  const truncated = spawnSync(process.execPath, [script, "--zstd-jsonl", input, truncatedOutput], { encoding: "utf8" })
  assert.equal(truncated.status, 1)
  assert.equal(truncated.stderr.trim(), "FREEZE_FAILED")
  await assert.rejects(readFile(truncatedOutput), { code: "ENOENT" })
  await truncate(input, 64 * 1024 * 1024 + 1)
  const oversized = spawnSync(process.execPath, [script, "--zstd-jsonl", input, truncatedOutput], { encoding: "utf8" })
  assert.equal(oversized.status, 1)
  assert.equal(oversized.stderr.trim(), "FREEZE_FAILED")
  await assert.rejects(readFile(truncatedOutput), { code: "ENOENT" })
})

test('freeze CLI writes once and emits no sample text or parse fragments', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mnemos-freeze-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const source = join(dir, 'source.json'), target = join(dir, 'frozen.json')
  const script = fileURLToPath(new URL('../scripts/freeze-fansearch-replay.mjs', import.meta.url))
  const run = () => spawnSync(process.execPath, [script, source, target], { encoding: 'utf8' })
  await writeFile(source, JSON.stringify(rows))
  const first = run()
  assert.equal(first.status, 0, first.stderr)
  const bytes = await readFile(target, 'utf8')
  const { sha256, noProse, withProse } = JSON.parse(bytes)
  assert.deepEqual(JSON.parse(first.stdout), { sha256, noProse, withProse })
  const duplicate = run()
  assert.equal(duplicate.status, 1)
  assert.equal(duplicate.stderr.trim(), 'OUTPUT_EXISTS')
  assert.equal(await readFile(target, 'utf8'), bytes)
  await writeFile(source, 'invalid-private-sentinel')
  const invalid = run()
  assert.equal(invalid.status, 1)
  assert.equal(invalid.stderr.trim(), 'INVALID_JSON')
  assert.equal(invalid.stdout, '')
})
