import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { MemoryStore } from "../src/store.js"
import { mnemosSystemPromptLines } from "../src/system-prompt.js"

test('delegation instructions distinguish bound receipts from legacy tags', () => {
  const lines = mnemosSystemPromptLines()
  const submit = lines.find(line => line.startsWith('⑳'))
  const adopt = lines.find(line => line.startsWith('㉑'))
  for (const term of ['mnemos_task_handoff', '未绑定', 'mnemos_remember', 'childGraphId']) assert.ok(submit.includes(term), term)
  for (const term of ['workerSessionId', 'pending', 'mnemos_task_update']) assert.ok(adopt.includes(term), term)
})

test("a handoff cannot satisfy two assignments even when it bears both labels", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mnemos-handoff-"))
  try {
    const store = new MemoryStore(join(dir, "memory.json"))
    const { taskId } = await store.openTask({ goal: "check", sessionId: "owner", assignments: [{ id: "a", task: "first" }, { id: "b", task: "second" }] })
    const { id } = await store.remember({ summary: "Evidence", content: "Only one delivery", tags: [`task:${taskId}`, "assign:a", "assign:b"], sessionId: "child" })
    const update = assign => store.updateTask({ taskId, assign, status: "done", handoffId: id, sessionId: "owner" })
    assert.equal((await update("a")).ok, true)
    assert.equal((await update("a")).ok, true)
    assert.equal((await update("b")).ok, false)
    const second = await store.remember({ summary: "Second evidence", content: "Separate delivery", tags: [`task:${taskId}`, "assign:b"], sessionId: "child" })
    assert.equal((await store.updateTask({ taskId, assign: "b", status: "done", handoffId: second.id, sessionId: "owner" })).ok, true)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

for (const mode of ["missing", "revoked", "superseded", "reuse"]) {
  test(`short assignment refuses invalid completion: ${mode}`, async t => {
    const dir = await mkdtemp(join(tmpdir(), "mnemos-short-"))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const store = new MemoryStore(join(dir, "memory.json"))
    const { taskId } = await store.openTask({ goal: "check", sessionId: "owner", assignments: [{ id: "a", task: "short" }] })
    const update = { taskId, assign: "a", sessionId: "owner", status: "done" }
    if (mode !== "missing") {
      const { id } = await store.remember({ content: "receipt", summary: "result", tags: [`task:${taskId}`, "assign:a"], sessionId: "worker" })
      if (mode === "reuse") assert.ok((await store.updateTask({ ...update, status: "partial", handoffId: id })).ok)
      else update.handoffId = id
      const receipt = store.memories.get(id)
      if (mode === "superseded") receipt.supersededBy = "replacement"
      else receipt.source = "deprecated"
      receipt.version++
      await store.save()
    }
    const version = store.findOpenTask(taskId).version
    assert.equal((await store.updateTask(update)).ok, false)
    const disk = new MemoryStore(store.dataFile)
    await disk.load()
    assert.equal(disk.findOpenTask(taskId).version, version)
  })
}

test('bound handoff uses host identity, cannot mutate the parent or be forged by labels', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mnemos-bound-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const db = new MemoryStore(join(dir, 'memory.json'))
  const { taskId } = await db.openTask({ goal: 'test', sessionId: 'main', assignments: [{ id: 'a', task: 'work', checkpointRequired: true }] })
  const slot = { taskId, assign: 'a' }
  const bind = { ...slot, status: 'pending', workerSessionId: 'worker' }
  assert.equal((await db.updateTask({ ...bind, sessionId: 'other' })).ok, false)
  assert.ok((await db.updateTask({ ...bind, sessionId: 'main' })).ok)
  const brief = db.renderTaskBrief(taskId)
  assert.match(brief, /执行会话 worker.*mnemos_task_handoff/)
  assert.match(brief, /checkpointOf.*childGraphId/)
  const child = sessionId => db.openTask({ goal: 'child', checkpointOf: slot, sessionId })
  assert.equal((await child('other')).ok, false)
  const { graphId: childGraphId } = await child('worker')
  const submit = { ...slot, summary: 'result', content: 'evidence', childGraphId }
  for (const sessionId of [undefined, 'main', 'other']) assert.equal((await db.submitHandoff({ ...submit, sessionId })).ok, false)
  const before = structuredClone(db.findOpenTask(taskId))
  const receipt = await db.submitHandoff({ ...submit, sessionId: 'worker' })
  assert.ok(receipt.ok, receipt.reason)
  const disk = new MemoryStore(db.dataFile)
  await disk.load()
  assert.deepEqual(disk.findOpenTask(taskId), before)
  assert.equal(disk.memories.get(receipt.handoffId).sessionId, 'worker')
  const forged = await disk.remember({ ...slot, sessionId: 'worker', tags: [`task:${taskId}`, 'assign:a'], content: 'plain', summary: 'plain' })
  const adopt = handoffId => disk.updateTask({ ...slot, handoffId, childGraphId, sessionId: 'main', status: 'done' })
  assert.equal((await adopt(forged.id)).ok, false)
  assert.ok((await adopt(receipt.handoffId)).ok)
})

for (const field of ['summary', 'content', 'note', 'goal', 'assignment', 'milestone', 'review', 'conclusion']) {
  test(`task input credential guard: ${field}`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'mnemos-input-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const db = new MemoryStore(join(dir, 'memory.json'))
    const owner = { sessionId: 'main' }
    const { taskId } = await db.openTask({ ...owner, goal: 'input check', assignments: [{ id: 'a', task: 'short' }] })
    const slot = { taskId, assign: 'a' }
    assert.ok((await db.updateTask({ ...slot, ...owner, status: 'pending', workerSessionId: 'worker' })).ok)
    const marker = 'Bearer ' + 'X'.repeat(32)
    const before = await readFile(db.dataFile, 'utf8')
    const submit = () => db.submitHandoff({ ...slot, sessionId: 'worker', summary: 'result', content: 'detail', [field]: marker })
    const calls = { summary: submit, content: submit,
      note: () => db.updateTask({ ...owner, ...slot, status: 'blocked', note: marker }),
      goal: () => db.openTask({ ...owner, goal: marker }),
      assignment: () => db.openTask({ ...owner, goal: 'plain', assignments: [{ id: 'b', task: marker }] }),
      milestone: () => db.appendTaskDone({ ...owner, taskId, text: marker }),
      review: () => db.taskGate({ ...owner, taskId, action: 'revise-plan', reviewGates: [{ id: 'G', stage: 'final', criteria: marker }] }),
      conclusion: () => db.closeTask({ ...owner, taskId, conclusion: marker }),
    }
    const result = await calls[field]()
    assert.equal(result.ok, false)
    assert.match(result.reason, /凭据/)
    assert.equal(JSON.stringify(result).includes(marker), false)
    assert.equal(JSON.stringify([...db.memories.values()]).includes(marker), false)
    assert.equal((await readFile(db.dataFile, 'utf8')) === before, true)
  })
}

for (const mode of ['submit-child', 'adopt-child', 'adopt-receipt', 'adopt-parent']) {
  test(`stale handoff transaction leaves no local or disk changes: ${mode}`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'mnemos-race-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const db = new MemoryStore(join(dir, 'memory.json'))
    const { taskId } = await db.openTask({ goal: 'race', sessionId: 'main', assignments: [{ id: 'a', task: 'work', checkpointRequired: true }] })
    const slot = { taskId, assign: 'a' }
    const owner = { ...slot, sessionId: 'main' }
    assert.ok((await db.updateTask({ ...owner, status: 'pending', workerSessionId: 'worker' })).ok)
    const { graphId: childGraphId } = await db.openTask({ goal: 'child', checkpointOf: slot, sessionId: 'worker' })
    const submit = () => db.submitHandoff({ ...slot, childGraphId, summary: 'result', content: 'details', sessionId: 'worker' })
    const creating = mode === 'submit-child'
    const handoffId = creating ? null : (await submit()).handoffId
    if (!creating) assert.ok(handoffId)
    const local = structuredClone(db.findOpenTask(taskId))
    const writer = new MemoryStore(db.dataFile)
    await writer.load()
    if (mode === 'adopt-parent') {
      assert.ok((await writer.updateTask({ ...owner, status: 'blocked', note: 'new note' })).ok)
    } else {
      const item = writer.memories.get(mode === 'adopt-receipt' ? handoffId : childGraphId)
      item.source = 'deprecated'
      item.version++
      await writer.save()
    }
    const diskBefore = structuredClone(writer.findOpenTask(taskId))
    const result = creating ? await submit() : await db.updateTask({ ...owner, status: 'done', handoffId, childGraphId })
    assert.equal(result.ok, false)
    assert.deepEqual(db.findOpenTask(taskId), local)
    const disk = new MemoryStore(db.dataFile)
    await disk.load()
    assert.deepEqual(disk.findOpenTask(taskId), diskBefore)
    assert.equal([...disk.memories.values()].filter(m => m.kind === 'task-handoff').length, creating ? 0 : 1)
  })
}
