// Synthetic process exits around publication of the main writer lease.
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { basename, dirname } from 'node:path'
import { MemoryStore } from '../src/store.js'

const [file,point] = process.argv.slice(2)
assert.equal(basename(file),'memory.json')
assert(basename(dirname(file)).startsWith('mnemos-log-fence-'))
const lock = `${file}.lock`
const {open,link} = fs
fs.open = async function(path, flags, ...args) {
  const h = await open.call(this,path,flags,...args)
  if (flags === 'wx' && (path === lock || basename(path).startsWith('.mnemos-lease-'))) {
    if (point === 'open') process.exit(81)
    if (point === 'partial') {
      await h.writeFile('{"pid":')
      process.exit(82)
    }
  }
  return h
}
fs.link = async function(src,dst) {
  if (dst !== lock) return link.call(this,src,dst)
  const owner = JSON.parse(await fs.readFile(src,'utf8'))
  assert.equal(owner.pid,process.pid)
  assert(owner.host && owner.lease)
  if (point === 'ready') process.exit(83)
  await link.call(this,src,dst)
  if (point === 'published') process.exit(84)
}
await new MemoryStore(file).remember({sessionId:'synthetic-owner',summary:'must not commit',content:'interrupted'})
throw Error('publication checkpoint not reached: ' + point)
