/**
 * dsh-mnemos 心跳机制：预定义维护功能的注册表。
 * 预留接口：register(name, description, run) 让未来功能可扩展
 * （路径 B 理解 diff、skill 更新、归档到期任务等）。
 */
export function makeHeartbeatReporter(write) {
  const failing = new Set()
  function report(name, failed) {
    if (failed === failing.has(name)) return
    write({ task: name, code: failed ? 'MAINTENANCE_FAILED' : 'MAINTENANCE_RECOVERED' })
    if (failed) failing.add(name)
    else failing.delete(name)
  }
  return (result) => {
    if (!result || result.skipped) return
    report('refresh', result.refresh?.ok === false)
    for (const item of result.results || []) {
      // 自动整理只有在真的发起并成功完成一次尝试时才宣告恢复；
      // 未到期、未配置（skipped）或冷却跳过都不算恢复，也不重复记失败。
      if (item.name === 'curation_due' && item.ok) {
        const run = item.result?.run
        if (!run || run.skipped) continue
      }
      report(item.name, item.ok === false)
    }
  }
}

export function createHeartbeat() {
  const tasks = new Map()
  let running = false
  return {
    register(name, description, run, enabled = () => true) {
      tasks.set(name, { name, description, run, enabled })
    },
    list() {
      return [...tasks.values()].filter(task => task.enabled()).map(({ name, description }) => ({ name, description }))
    },
    async run(store) {
      // ★ 单飞：定时器与手动 mnemos_heartbeat 可以同时触发同一条 run；
      //   维护任务里的固定名 .tmp / RMW 写入会因此并发（r41 查到的真并发源）。
      if (running) {
        return {
          ranAt: Date.now(),
          skipped: true,
          reason: 'heartbeat already running',
          refresh: null,
          results: [],
        }
      }
      running = true
      try {
        // ★ V6-01：**先刷新磁盘，再跑维护任务**（顺序不能反）。
        //   别的实例刚写入的短时记录要先被"看到"，归档才会觉得有活干；
        //   否则可见性依赖写盘、写盘又依赖"觉得有活干"，形成死环。
        let refresh = null
        try {
          refresh = typeof store?.refreshFromDisk === 'function' ? await store.refreshFromDisk() : null
        } catch (e) {
          // 刷新失败不阻断维护：维护在旧视图上跑，至少不会整轮不跑。
          refresh = { ok: false, error: String((e && e.message) || e) }
        }
        const results = []
        for (const [name, task] of tasks) {
          if (!task.enabled()) continue
          try {
            const result = await task.run(store)
            const dispatch = name === 'curation_due' && result?.run
            if (dispatch && dispatch.ok === false && !dispatch.skipped) {
              results.push({name,ok:false,error:dispatch.reason || '整理失败',result})
            } else results.push({ name, ok: true, result })
          } catch (e) {
            results.push({ name, ok: false, error: String((e && e.message) || e) })
          }
        }
        return { ranAt: Date.now(), refresh, results }
      } finally {
        running = false
      }
    },
  }
}
