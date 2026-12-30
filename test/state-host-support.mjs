/** Shared helpers for state-host tests: real-host plugin loading, fixture events, SDK parsing. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire, registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { materialize } from '../dev-lab/materialize-host.mjs'

export const PROJECT_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
export const DEFAULT_BASELINE_ROOT = process.env.MNEMOS_BASELINE_ROOT
  || path.resolve(PROJECT_ROOT, '..', 'release-1.8.3', 'source')

// Make the extracted host Schemastery resolvable to plugin sources loaded from this tree.
materialize()
const hostRequire = createRequire(path.join(PROJECT_ROOT, 'dev-lab', 'host', 'package.json'))
const schemaUrl = pathToFileURL(hostRequire.resolve('@deepseek-ai/schemastery')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/schemastery') return { url: schemaUrl, shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

export async function importPlugin(indexPath) {
  return import(pathToFileURL(indexPath).href)
}

export function pluginConfig(dataFile, extra = {}) {
  return {
    dataFile,
    heartbeatEnabled: false,
    curationEnabled: false,
    fansearchEnabled: false,
    streamGuardEnabled: false,
    externalModulesEnabled: false,
    ...extra,
  }
}

/** Apply a mnemos plugin in the isolated host with in-memory external-service stubs. */
export async function applyMnemosPlugin(host, { indexPath, dataFile, config = {} }) {
  // Isolate every profile-derived default (constitution, logs, skills, pointers) under the test temp root.
  const iso = path.dirname(dataFile)
  process.env.DSH_HOME = path.join(iso, 'dsh-home')
  process.env.DSH_PROFILE_DIR = path.join(iso, 'dsh-profile')
  if (host.ctx.get('subagents') === undefined) {
    host.ctx.provide('subagents', { list: () => [], get: () => undefined, spawn: async () => { throw new Error('lab stub: subagents.spawn unavailable') } })
  }
  if (host.ctx.get('skills') === undefined) {
    host.ctx.provide('skills', { registerProvider: () => () => {}, list: () => [] })
  }
  const plugin = await importPlugin(indexPath)
  const fiber = host.ctx.plugin(plugin, pluginConfig(dataFile, { constitutionFile: path.join(iso, 'constitution.json'), ...config }))
  await fiber
  return { plugin, fiber }
}

export function tempDataDir(prefix = 'mnemos-state-host-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

/** Split canonical renderToolsSdk text into preamble and raw tool blocks without trusting the module under test. */
export function splitSdk(text) {
  const marker = 'Available `run_code` tool `'
  const separator = '\n\n' + marker
  const first = text.indexOf(separator)
  if (first < 0) return { preamble: text, blocks: [] }
  const preamble = text.slice(0, first)
  const tail = text.slice(first + 2)
  const parts = tail.split(separator)
  const blocks = parts.map((part, index) => {
    const raw = index === 0 ? part : marker + part
    const match = /^Available `run_code` tool `((?:[^`\\]|\\.)*)`:/u.exec(raw)
    const name = match ? match[1].replace(/\\([`\\])/g, '$1') : null
    return { name, raw }
  })
  return { preamble, blocks }
}

export function sdkNames(text) {
  return splitSdk(text).blocks.map(block => block.name)
}

export function sdkSection(assembly) {
  return assembly.sections.find(section => section.name === 'tools:sdk')
}

export function sectionSnapshot(assembly) {
  return assembly.sections.map(section => [section.name, section.order])
}

/** Event fixture builders over the real dsh-session-store Session. */
export function createSessionFixtures(host, session) {
  const { createSystemMessage, createUserMessage, createAssistantMessage, createToolResultMessage } = host.llm
  const fixtures = {
    system(text = 'SYSTEM HEAD') {
      return session.append('system/message', { turn: 0, step: 0, message: createSystemMessage(text) }, { surfaceOp: 'append' })
    },
    turnStart(turn) { return session.append('turn/start', { turn }) },
    turnEnd(turn, reason = 'completed') { return session.append('turn/end', { turn, reason }) },
    stepStart(turn, step = 0) { return session.append('step/start', { turn, step }) },
    stepEnd(turn, step = 0) { return session.append('step/end', { turn, step }) },
    user(text, source = { kind: 'user' }) {
      return session.append('user/message', createUserMessage({ content: [{ type: 'text', text }], source }), { surfaceOp: 'append' })
    },
    assistant(turn, step, { text = 'working', calls = [] }) {
      const content = []
      if (text) content.push({ type: 'text', text })
      for (const call of calls) content.push({ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments ?? '{}' })
      return session.append('assistant/message', {
        turn, step,
        message: createAssistantMessage({ content, source: { provider: 'mnemos-lab', model: 'fixture' } }),
        stream: [],
      }, { surfaceOp: 'append' })
    },
    toolCall(turn, step, call) {
      return session.append('tool/call', { turn, step, callId: call.id, name: call.name, arguments: call.arguments ?? '{}' })
    },
    toolResult(turn, step, callId, { text = 'ok', isError = false, callSeq } = {}) {
      const message = createToolResultMessage({ callId, content: [{ type: 'text', text }], isError })
      return session.append('tool/result', { turn, step, message }, {
        surfaceOp: 'append',
        ...(callSeq === undefined ? {} : { sourceEventSeqs: [callSeq] }),
      })
    },
    ptcDispatchStart({ rootCallId = 'root_p', parentCallId = 'call_p', subCallId = 'call_p:ptc:1', name = 'mnemos_context', args = {} } = {}) {
      return session.append('tool/ptc-dispatch-start', {
        rootCallId, parentCallId, subCallId, name, arguments: args,
      })
    },
  }
  return fixtures
}