/** 测试用跨进程写者：每轮对 ops.counter.n 做 +1（读改写必须在同一把锁内才不丢增量）。 */
import { changeRegistry } from '../src/skill-registry.js'

const [dataFile, workerId, loopsRaw] = process.argv.slice(2)
const loops = Number(loopsRaw)
for (let i = 0; i < loops; i++) {
  await changeRegistry(dataFile, (draft) => {
    const prev = draft.ops.counter?.n ?? 0
    draft.ops.counter = { n: prev + 1, last: workerId }
  })
}
