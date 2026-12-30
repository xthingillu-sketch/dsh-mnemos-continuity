import assert from "node:assert/strict"
import path from "node:path"
import { rmSync } from "node:fs"
import { createHost } from "../dev-lab/host-harness.mjs"
import { applyMnemosPlugin, PROJECT_ROOT, DEFAULT_BASELINE_ROOT, tempDataDir, sdkSection, splitSdk } from "../test/state-host-support.mjs"

// Plugin-only: no fake host tool or schedule signatures in either sample.
// Record the *same* waterfall both immediately after render and at the outer boundary.
async function sample(root) {
  const tmp = tempDataDir(), host = await createHost()
  try {
    await host.mountPtc()
    await applyMnemosPlugin(host, { indexPath: path.join(root,"src","index.js"), dataFile: path.join(tmp,"memory.json") })
    let rendered
    host.ctx.on("system-prompt/assemble", async (_a, _c, next) => {
      const result = await next()
      rendered = sdkSection(result).text
      return result
    })
    const {session} = await host.newSession("size-profile")
    const {agent} = await host.newAgent(session)
    const {assembly} = await host.assemble({session,agent})
    const sdk = sdkSection(assembly).text
    const before = splitSdk(rendered), after = splitSdk(sdk)
    assert.equal(after.preamble, before.preamble)
    const entries = new Map(before.blocks.map(b=>[b.name,b.raw]))
    for (const b of after.blocks) assert.equal(b.raw,entries.get(b.name),b.name)
    function count(text,parts) {
      const sizes=Object.fromEntries(parts.blocks.map(({name,raw})=>[name,raw.length+2]))
      assert.equal(Object.values(sizes).reduce((x,y)=>x+y,parts.preamble.length),text.length)
      const rebuilt = [parts.preamble,...parts.blocks.map(b=>b.raw)].join("\n\n")
      assert.equal(rebuilt,text)
      const bytes = new TextEncoder().encode(rebuilt).byteLength
      assert.equal(bytes,Buffer.byteLength(text))
      return {blocks:parts.blocks.length,units:text.length,bytes:Buffer.byteLength(text),sizes}
    }
    return {raw:count(rendered,before),resident:count(sdk,after),rules:assembly.sections.find(s=>s.name==="mnemos")?.text.length}
  } finally {
    await host.dispose()
    rmSync(tmp,{recursive:true,force:true,maxRetries:4})
  }
}
const old=await sample(DEFAULT_BASELINE_ROOT)
const current=await sample(process.env.MNEMOS_CANDIDATE_ROOT ?? PROJECT_ROOT)
console.log(JSON.stringify({unit:"UTF-16 code units",fixture:"plugin-only",old,current}))
for(const [label, sample] of [["baseline",old],["candidate",current]]) {
  const {raw,resident,rules}=sample
  const compact=({blocks,units,bytes})=>({blocks,units,bytes})
  console.log("plugin-only "+JSON.stringify({label,raw:compact(raw),resident:compact(resident),rules}))
}
assert.equal(old.raw.blocks, old.resident.blocks)
assert.ok(current.raw.blocks>old.raw.blocks)
assert.ok(current.resident.blocks<old.resident.blocks)
assert.ok(current.resident.units<old.resident.units,"plugin-only SDK regression versus 1.8.3")
assert.ok(current.resident.bytes<old.resident.bytes,"plugin-only UTF-8 regression versus 1.8.3")
