/** Read-only access to a Node/Electron asar archive without the asar package. */
import fs from 'node:fs'
import path from 'node:path'

export function openAsar(file) {
  const fd = fs.openSync(file, 'r')
  const fixed = Buffer.alloc(16)
  fs.readSync(fd, fixed, 0, 16, 0)
  const headerSize = fixed.readUInt32LE(4)
  const jsonSize = fixed.readUInt32LE(12)
  const json = Buffer.alloc(jsonSize)
  fs.readSync(fd, json, 0, jsonSize, 16)
  const tree = JSON.parse(json.toString('utf8'))
  const base = 8 + headerSize
  const entries = []
  function walk(node, prefix) {
    for (const [name, value] of Object.entries(node.files ?? {})) {
      const p = prefix ? `${prefix}/${name}` : name
      if (value.files) walk(value, p)
      else entries.push({ path: p, size: value.size ?? 0, offset: Number(value.offset ?? 0), unpacked: value.unpacked === true })
    }
  }
  walk(tree, '')
  return {
    entries,
    read(entry) {
      if (entry.unpacked) throw new Error(`unpacked entry is not in the archive: ${entry.path}`)
      const buf = Buffer.alloc(entry.size)
      if (entry.size) fs.readSync(fd, buf, 0, entry.size, base + entry.offset)
      return buf
    },
    readPath(p) {
      const entry = entries.find(e => e.path === p)
      if (!entry) return undefined
      return this.read(entry)
    },
    close() { fs.closeSync(fd) },
  }
}

export function topLevelModules(entries, root = 'dsh/node_modules') {
  const names = new Set()
  const prefix = `${root}/`
  for (const e of entries) {
    if (!e.path.startsWith(prefix)) continue
    const rest = e.path.slice(prefix.length)
    const parts = rest.split('/')
    if (parts[0].startsWith('@')) { if (parts.length >= 2) names.add(`${parts[0]}/${parts[1]}`) }
    else names.add(parts[0])
  }
  return [...names].sort()
}

export function moduleFiles(entries, moduleName, root = 'dsh/node_modules') {
  const prefix = `${root}/${moduleName}/`
  return entries.filter(e => e.path.startsWith(prefix))
}

export function extractModule(archive, outRoot, moduleName, entries, { skip = [], verify = false } = {}) {
  let bytes = 0, count = 0
  for (const e of moduleFiles(entries, moduleName)) {
    if (skip.some(re => re.test(e.path))) continue
    const relative = e.path.slice('dsh/node_modules/'.length)
    if (relative.includes('\\') || relative.includes(':') || relative.split('/').some(p => !p || p === '.' || p === '..')) {
      throw new Error('Invalid archive path')
    }
    const dest = path.join(outRoot, relative)
    const data = archive.read(e)
    if (verify) {
      if (!fs.readFileSync(dest).equals(data)) throw new Error('Host file differs: ' + relative + '; use a fresh source directory')
    } else {
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.writeFileSync(dest, data, { flag: 'wx' })
    }
    bytes += e.size
    count++
  }
  return { files: count, bytes }
}
