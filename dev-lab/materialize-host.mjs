/** Materialize the minimal installed-DSH package closure used by offline host tests. */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { openAsar, topLevelModules, extractModule } from './lib/asar.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
function defaultAsarPath() {
  if (process.env.MNEMOS_DSH_ASAR) return process.env.MNEMOS_DSH_ASAR
  if (process.env.DSH_ASAR) return process.env.DSH_ASAR
  const installDir = process.env.DSH_INSTALL_DIR
  if (installDir) {
    const marker = installDir.replaceAll('\\', '/').toLowerCase().indexOf('app.asar')
    if (marker > 0) return path.join(installDir.slice(0, marker).replace(/[\\/]$/, ''), 'app.asar')
  }
  if (process.env.DSH_NODE_EXECUTABLE) {
    return path.join(path.dirname(process.env.DSH_NODE_EXECUTABLE), 'resources', 'app.asar')
  }
  if (process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'resources', 'app.asar')
  }
  return 'app.asar' // Set MNEMOS_DSH_ASAR if the installed path is unknown.
}
export const DEFAULT_ASAR = defaultAsarPath()

export const ROOT_PACKAGES = [
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-tools',
  '@deepseek-ai/dsh-system-prompt',
  '@deepseek-ai/dsh-tool-registry-ptc',
  '@deepseek-ai/dsh-ptc-runtime',
  '@deepseek-ai/dsh-session',
  '@deepseek-ai/dsh-session-store',
  '@deepseek-ai/dsh-session-data',
  '@deepseek-ai/dsh-session-data-persisted',
  '@deepseek-ai/dsh-session-projection',
  '@deepseek-ai/dsh-agent',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-scope',
  '@deepseek-ai/dsh-error',
  '@deepseek-ai/dsh-user-approval',
  '@deepseek-ai/dsh-brand',
  '@deepseek-ai/dsh-util-values',
  '@deepseek-ai/dsh-sandbox',
  '@deepseek-ai/dsh-sandbox-policy',
  '@deepseek-ai/dsh-attachment',
  '@deepseek-ai/dsh-working-directory',
]

const SKIP = [/\/src\//, /\.d\.ts$/, /\.map$/, /\/README/i, /\/LICENSE$/]

function parseJson(buf) { return JSON.parse(buf.toString('utf8')) }

export function resolveClosure(asarPath = DEFAULT_ASAR) {
  const archive = openAsar(asarPath)
  const entries = archive.entries
  const top = topLevelModules(entries)
  const topSet = new Set(top)
  const queue = [...ROOT_PACKAGES]
  const seen = new Set()
  const missing = []
  const why = new Map()
  while (queue.length) {
    const name = queue.shift()
    if (seen.has(name)) continue
    if (!topSet.has(name)) { missing.push({ name, from: why.get(name) ?? [] }); continue }
    seen.add(name)
    const pj = archive.readPath(`dsh/node_modules/${name}/package.json`)
    if (!pj) { missing.push({ name, from: why.get(name) ?? [] }); continue }
    const manifest = parseJson(pj)
    const deps = { ...manifest.dependencies, ...manifest.peerDependencies }
    for (const dep of Object.keys(deps)) {
      if (!topSet.has(dep)) continue
      if (!why.has(dep)) why.set(dep, [])
      why.get(dep).push(`${name}@${manifest.version}`)
      if (!seen.has(dep)) queue.push(dep)
    }
  }
  archive.close()
  return { asarPath, packages: [...seen].sort(), missing }
}

// Verify the extracted package bytes against this installation once per process.
// Never erase a pre-existing tree, or claim a cache is an installed host.
const checked = new Map()
export function materialize({ asarPath = DEFAULT_ASAR, outRoot = path.join(here, 'host', 'node_modules') } = {}) {
  const source = fs.statSync(asarPath)
  const key = JSON.stringify([path.resolve(asarPath), path.resolve(outRoot), source.size, source.mtimeMs])
  if (checked.has(key)) return { ...checked.get(key), cached: true }
  const closure = resolveClosure(asarPath)
  const stamp = path.join(outRoot, '.manifest.json')
  const cached = fs.existsSync(stamp)
  if (cached) {
    const old = JSON.parse(fs.readFileSync(stamp, 'utf8'))
    if (JSON.stringify(old.packages) !== JSON.stringify(closure.packages)) throw new Error('Host cache differs: use a fresh source directory')
  } else {
    fs.mkdirSync(path.dirname(outRoot), { recursive: true })
    fs.mkdirSync(outRoot) // Refuse a partial or unknown destination.
  }
  const archive = openAsar(asarPath)
  let bytes = 0, files = 0
  try {
    for (const name of closure.packages) {
      const r = extractModule(archive, outRoot, name, archive.entries, { skip: SKIP, verify: cached })
      bytes += r.bytes; files += r.files
    }
  } finally { archive.close() }
  if (!cached) fs.writeFileSync(stamp, JSON.stringify({ packages: closure.packages, missing: closure.missing, files, bytes }, null, 2), {flag: 'wx'})
  const result = { ...closure, cached, outRoot, files, bytes }
  checked.set(key, result)
  return result
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(materialize(), null, 2))
}
