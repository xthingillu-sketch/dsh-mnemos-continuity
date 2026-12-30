#!/usr/bin/env node
/**
 * Offline state/host check for Mnemos 1.9.
 *
 * What is REAL here:
 *   - DSH 0.4.0-rc.2 packages unpacked read-only from the installed app.asar;
 *   - Cordis 4.3 container + real dsh-session-store/system-prompt/tools/PTC registry;
 *   - real system-prompt assembly, real tool registration/batch pipeline, real Session log/surface.
 * What is substituted (and never reported as real-host evidence):
 *   - PTC execution uses an in-process JS evaluator, not dsh-ptc-runtime-node's child process/sandbox;
 *   - workingDirectory is a fixed lab directory; external services/accounts/models are never called.
 *
 * Usage:
 *   node scripts/check-state-host.mjs [--baseline-only] [--no-tests]
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { materialize } from '../dev-lab/materialize-host.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = new Set(process.argv.slice(2))
const baselineOnly = argv.has('--baseline-only')
const noTests = argv.has('--no-tests')
let failed = false
function fail(message) { failed = true; console.error('[FAIL] ' + message) }
function ok(message) { console.log('[ok] ' + message) }

let info
try {
  info = materialize()
} catch (error) {
  console.error('[FAIL] cannot read/extract installed DSH app.asar: ' + (error?.message ?? error))
  console.error('Set MNEMOS_DSH_ASAR to the app.asar path, or install DeepSeek Harness first.')
  process.exit(1)
}
ok(`host packages: ${info.packages.length} (${info.cached ? 'cached' : 'materialized'} at ${info.outRoot})`)

const VERSION = '0.4.0-rc.2'
const versions = {}
for (const name of ['dsh-tools', 'dsh-tool-registry-ptc', 'dsh-system-prompt', 'dsh-session-store', 'dsh-session']) {
  try {
    versions[name] = JSON.parse(fs.readFileSync(path.join(info.outRoot, '@deepseek-ai', name, 'package.json'), 'utf8')).version
    if (versions[name] !== VERSION) fail(`${name} version ${versions[name]} != ${VERSION}`)
  } catch (error) { fail(`missing host package ${name}: ${error.message}`) }
}
if (!failed) ok(`host version ${VERSION} (dsh-tools/system-prompt/ptc/session)`)

if (!baselineOnly) {
  for (const rel of ['src/tool-presentation.js', 'src/work-context.js']) {
    if (!fs.existsSync(path.join(ROOT, rel))) fail(`required new module missing: ${rel}`)
  }
}

// Direct smoke over real assembly + real run_code path (in-process runtime substitute).
if (!failed) {
  const { createHost, echoTool, textOf } = await import('../dev-lab/host-harness.mjs')
  const host = await createHost()
  try {
    host.registerTool(echoTool('lab_smoke', { description: 'Smoke tool for the offline host.' }))
    await host.mountPtc()
    const { session } = await host.newSession('sess-check-smoke')
    const { agent } = await host.newAgent(session)
    const { assembly, step } = await host.assemble({ session, agent })
    const sdk = assembly.sections.find(section => section.name === 'tools:sdk')?.text ?? ''
    if (assembly.tools.length !== 1 || assembly.tools[0].name !== 'run_code') fail('PTC assembly did not expose only run_code')
    if (!sdk.includes('Available `run_code` tool `lab_smoke`:')) fail('PTC tools:sdk does not declare the registered binding')
    const batch = await host.runCode({ agent, step, code: "const r = await tools.lab_smoke({ value: 'smoke' }); inspect(r);" })
    const result = batch.results[0].result
    if (result.isError) fail('run_code smoke failed: ' + result.error.message)
    else if (!textOf(result.content).includes('smoke')) fail('run_code smoke lost the tool result')
    else ok('real PTC assembly + run_code batch + nested binding call succeeded (in-process runtime)')
    const raw = await session.readEvents(0, session.seq)
    if (!raw.some(event => event.type === 'tool/ptc-dispatch-start')) fail('real Session did not record PTC dispatch events')
    else ok(`real Session recorded ${raw.length} events including PTC dispatch records`)
  } catch (error) {
    fail('host smoke threw: ' + (error?.stack ?? error))
  } finally {
    await host.dispose()
  }
}

const testFiles = baselineOnly
  ? ['test/state-host-baseline.test.mjs']
  : ['test/state-host-baseline.test.mjs', 'test/state-host-ptc.test.mjs', 'test/state-host-context.test.mjs', 'test/state-host-new-plugin.test.mjs', 'test/state-host-agent-gate.test.mjs', 'test/state-host-skills.test.mjs']
for (const file of testFiles) {
  if (!fs.existsSync(path.join(ROOT, file))) fail(`host test missing: ${file}`)
}
if (!failed && !noTests) {
  console.log(`\n== node --test ${testFiles.join(' ')} ==`)
  const run = spawnSync(process.execPath, ['--test', ...testFiles], { cwd: ROOT, stdio: 'inherit' })
  if (run.status !== 0) fail(`node --test exited with ${run.status ?? run.signal}`)
}

console.log('\n' + JSON.stringify({
  ok: !failed,
  hostVersion: VERSION,
  asar: info.asarPath,
  packages: info.packages.length,
  cache: info.cached ? 'hit' : 'built',
  baselineOnly,
  tests: noTests ? [] : testFiles,
  boundaries: [
    'PTC runtime is an in-process JS evaluator (not dsh-ptc-runtime-node child process/sandbox)',
    'workingDirectory is a fixed lab path; no model/network/account/real-profile data',
  ],
}, null, 2))
process.exit(failed ? 1 : 0)
