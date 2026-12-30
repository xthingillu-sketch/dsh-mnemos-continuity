import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { agentLedgerFile, createAgentLedger, AgentLedgerError } from '../src/agent-ledger.js'

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'mnemos-agent-ledger-'))
  try { return await fn(dir) } finally { await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) }
}

test("ledger treats parent IDs and order IDs as opaque keys, including prototype names", async () => {
  await withDir(async (dir) => {
    const opts = { dataFile: join(dir, "memory.json") }
    const ledger = createAgentLedger(opts)
    for (const [sid, key] of [["p", "constructor"], ["p", "__proto__"], ["toString", "order"], ["__proto__", "toString"]]) {
      assert.equal(await ledger.getOrder(sid, key), undefined)
      const item = await ledger.reserveOrder(sid, key, { kind: "create", status: "reserved" })
      assert.ok(item.created)
      assert.equal((await ledger.patchOrder(sid, key, {status: "started"})).status, "started")
      const next = createAgentLedger(opts)
      assert.equal((await next.getOrder(sid, key)).orderId, key)
      assert.equal((await next.reserveOrder(sid, key, {})).created, false)
    }
    assert.equal((await ledger.listOrders("p")).length, 2)
  })
})

test('ledger sidecar path derives from memory file and survives a fresh instance', async () => {
  await withDir(async (dir) => {
    const memoryFile = join(dir, 'memory.json')
    assert.equal(agentLedgerFile(memoryFile), memoryFile + '.agents.json')
    const ledger = createAgentLedger({ dataFile: memoryFile })
    const reserved = await ledger.reserveOrder('parent-a', 'ord-1', {
      kind: 'create', childId: '00000000-0000-4000-8000-000000000001', status: 'reserved', label: 'worker',
    })
    assert.equal(reserved.created, true)
    assert.equal(reserved.order.orderId, 'ord-1')
    assert.equal(reserved.order.parentSessionId, 'parent-a')
    await ledger.patchOrder('parent-a', 'ord-1', { status: 'bound' })
    const fresh = createAgentLedger({ dataFile: memoryFile })
    const loaded = await fresh.getOrder('parent-a', 'ord-1')
    assert.equal(loaded.status, 'bound')
    assert.equal(loaded.label, 'worker')
    const raw = JSON.parse(await readFile(agentLedgerFile(memoryFile), 'utf8'))
    assert.equal(raw.version, 1)
    assert.equal(raw.sessions['parent-a']['ord-1'].status, 'bound')
  })
})

test('reserve is atomic per parent+order and never overwrites the first reservation', async () => {
  await withDir(async (dir) => {
    const ledger = createAgentLedger({ dataFile: join(dir, 'memory.json') })
    const results = await Promise.all(Array.from({ length: 12 }, () => ledger.reserveOrder('parent-a', 'same-order', {
      kind: 'create', childId: 'c-1', status: 'reserved',
    })))
    assert.equal(results.filter(result => result.created).length, 1)
    assert.equal(results.filter(result => !result.created).length, 11)
    assert.ok(results.every(result => result.order.childId === 'c-1'))
    const orders = await ledger.listOrders('parent-a')
    assert.equal(orders.length, 1)
    const otherParent = await ledger.reserveOrder('parent-b', 'same-order', { kind: 'create', childId: 'c-2', status: 'reserved' })
    assert.equal(otherParent.created, true, 'dedupe is scoped by parent session')
  })
})

test('concurrent different orders do not lose ledger updates', async () => {
  await withDir(async (dir) => {
    const ledger = createAgentLedger({ dataFile: join(dir, 'memory.json') })
    const ids = Array.from({ length: 24 }, (_, index) => `order-${index}`)
    await Promise.all(ids.map(orderId => ledger.reserveOrder('parent-a', orderId, { kind: 'create', childId: orderId, status: 'reserved' })))
    await Promise.all(ids.map(orderId => ledger.patchOrder('parent-a', orderId, { status: 'bound' })))
    const orders = await ledger.listOrders('parent-a')
    assert.equal(orders.length, ids.length)
    assert.ok(orders.every(order => order.status === 'bound'))
  })
})

test('same-order lock serializes one process and different orders can overlap', async () => {
  await withDir(async (dir) => {
    const ledger = createAgentLedger({ dataFile: join(dir, 'memory.json') })
    const events = []
    const first = ledger.withOrderLock('parent-a', 'ord-1', async () => {
      events.push('first-start')
      await new Promise(resolve => setTimeout(resolve, 25))
      events.push('first-end')
    })
    const second = ledger.withOrderLock('parent-a', 'ord-1', async () => {
      events.push('second-start')
      await new Promise(resolve => setTimeout(resolve, 15))
      events.push('second-end')
    })
    const independent = ledger.withOrderLock('parent-a', 'ord-2', async () => { events.push('independent') })
    await Promise.all([first, second, independent])
    assert.ok(events.indexOf('first-end') < events.indexOf('second-start'), events.join(','))
    assert.ok(events.includes('independent'))
  })
})

test('corrupt ledger is rejected and patch of an unknown order fails loudly', async () => {
  await withDir(async (dir) => {
    const memoryFile = join(dir, 'memory.json')
    const ledger = createAgentLedger({ dataFile: memoryFile })
    await writeFile(agentLedgerFile(memoryFile), '{not json', 'utf8')
    await assert.rejects(() => ledger.getOrder('parent-a', 'ord-1'), (error) => {
      assert.ok(error instanceof AgentLedgerError)
      assert.equal(error.code, 'LEDGER_CORRUPT')
      return true
    })
    await writeFile(agentLedgerFile(memoryFile), JSON.stringify({ version: 1, sessions: {} }), 'utf8')
    await assert.rejects(() => ledger.patchOrder('parent-a', 'missing', { status: 'started' }), (error) => {
      assert.equal(error.code, 'ORDER_NOT_FOUND')
      return true
    })
  })
})
