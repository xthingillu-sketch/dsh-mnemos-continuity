// Test-only child: force a very small page cache so a live rollback journal reaches disk.
import { DatabaseSync } from 'node:sqlite'
import { MemoryStore } from '../src/store.js'
import { TaskLogStore } from '../src/task-log.js'
import { basename, dirname } from 'node:path'
import assert from 'node:assert/strict'
const [file,owner,point,raw] = process.argv.slice(2)
assert.equal(basename(file),'memory.json')
assert(basename(dirname(file)).startsWith('mnemos-log-fence-'))
const exec = DatabaseSync.prototype.exec
DatabaseSync.prototype.exec = function(sql) {
  if (sql === 'BEGIN IMMEDIATE') exec.call(this,'PRAGMA cache_size=1; PRAGMA cache_spill=1')
  if (sql === 'COMMIT') {
    if (point === 'before') process.exit(71)
    exec.call(this, sql)
    process.exit(72)
  }
  return exec.call(this,sql)
}
const result = await new TaskLogStore(new MemoryStore(file)).manage(JSON.parse(raw),owner)
throw Error('did not reach COMMIT: '+JSON.stringify(result))
