import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { MemoryStore } from "../src/store.js"
import { evaluateCurationDue } from "../src/curation-trigger.js"

for (const [kind, key, cap] of [["rule", "identityRuleBudget", 800], ["portrait", "identityPortraitBudget", 440]]) {
  test(`live ${kind} budget: write, receipt, prompt, trigger and review`, async t => {
    const dir = await mkdtemp(join(tmpdir(), "mnemos-budget-"))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const config = { [key]: cap }
    const store = new MemoryStore(join(dir, "test.json"), { identityConfig: config })
    const write = n => store.remember({ source: "autobiography", category: "identity",
      tags: [`identity-${kind}`], summary: "字".repeat(n), content: "test" })
    const first = await write(cap)
    assert.equal(first.inject.budget, cap)
    assert.equal(first.identityStatus, "core")
    assert.equal((await write(1)).identityStatus, "candidate")
    const pressure = () => evaluateCurationDue(store, { identityCandidateTrigger: 1 })
    assert.equal(pressure().action, "identity")
    assert.equal(pressure().metrics.identityBudget, cap + 600)
    const proposal = await store.remember({ summary: "test", tags: ["curation-proposal", "curation:identity"],
      content: JSON.stringify({ action: "identity", add: [{ summary: "补", kind }] }) })
    assert.equal((await store.applyCurationProposal(proposal.id)).layer, kind)
    config[key]++
    assert.equal(pressure().due, false)
    assert.equal(store.injectStatus(first).budget, cap + 1)
    const reopened = await store.open(first.id)
    assert.equal(reopened.inject.budget, cap + 1)
    assert.equal(first.inject.budget, cap)
    assert.equal((await store.applyCurationProposal(proposal.id)).ok, true)
    assert.equal(store.autobiographyCompactV2()[`${kind}Used`], cap + 1)
    config[key] = cap - 1
    assert.equal(store.injectStatus(first).injected, false)
    assert.equal(store.autobiographyCompactV2().entries.some(x => x.id === first.id), false)
  })
}
