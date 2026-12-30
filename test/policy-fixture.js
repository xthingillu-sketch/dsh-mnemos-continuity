// Deliberately exercise the dispatch boundary even in the small in-memory tests.
export function scopedPolicy(ctx) {
  let dispatch
  ctx.on = (name, fn) => { if (name === 'tools/execute') dispatch = fn }
  ctx.waterfall = (carrier, event, original, next) => {
    if (event !== 'tools/pre-execute' || original.agent !== carrier.agent) throw Error('bad scope')
    return ctx.policy ? ctx.policy(original, next) : next()
  }
  return (exec, fn) => {
    const receiver = { agent: exec.agent, [Symbol.for('cordis.filter')]: () => true }
    return dispatch.call(receiver, exec, () => fn(exec))
  }
}
