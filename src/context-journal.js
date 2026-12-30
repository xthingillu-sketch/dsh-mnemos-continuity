/**
 * 重置意图的持久账本（同会话至多一条 pending）。
 *
 * 落点以**完整 dataFile** 为基准：<dataFile 同目录>/work-context/<sha256(完整 dataFile)前12位>/session-<sha256(sessionId)前24位>.json
 * —— 同目录不同库各自分目录，不会串账。可用 journalDir 显式覆盖（测试/隔离）。
 * 写入用「同目录唯一临时名 + rename」保证读者只看到完整 JSON；删除幂等。
 * 账本只存恢复所需的最小字段（resetId/note/workId/callId/rootCallId/anchorSeq/createdAt），
 * 首注落进会话日志后完成 onReset 即删除。
 */
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'

export function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex')
}

/** 默认账本目录；store 没有 dataFile 且未显式给 journalDir 时返回 null（只能内存恢复）。 */
export function resolveJournalDir({ journalDir, store } = {}) {
  if (typeof journalDir === 'string' && journalDir.trim()) return path.resolve(journalDir)
  const dataFile = store?.dataFile
  if (typeof dataFile === 'string' && dataFile.trim()) {
    const full = path.resolve(dataFile)
    return path.join(path.dirname(full), 'work-context', sha256(full).slice(0, 12))
  }
  return null
}

function validPending(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  if (typeof value.resetId !== 'string' || !value.resetId) return false
  if (typeof value.note !== 'string' || !value.note) return false
  return true
}

export function createJournal({ dir } = {}) {
  if (typeof dir !== 'string' || !dir) return null
  const root = path.resolve(dir)
  const fileFor = (sessionId) => path.join(root, `session-${sha256(sessionId).slice(0, 24)}.json`)
  return {
    dir: root,
    fileFor,
    exists(sessionId) {
      if (typeof sessionId !== 'string' || !sessionId) return false
      try { return existsSync(fileFor(sessionId)) } catch { return false }
    },
    /** 读该会话的账本；不存在返回 null；损坏抛错（调用方按无 pending 处理并告警）。 */
    async read(sessionId) {
      let text
      try { text = await fs.readFile(fileFor(sessionId), 'utf8') }
      catch (error) { if (error?.code === 'ENOENT') return null; throw error }
      let data
      try { data = JSON.parse(text) } catch { throw new Error('JOURNAL_CORRUPT') }
      if (!data || data.sessionId !== sessionId || !validPending(data.pending)) return null
      return data
    },
    async write(sessionId, pending) {
      if (!validPending(pending)) throw new Error('JOURNAL_INVALID_PENDING')
      await fs.mkdir(root, { recursive: true })
      const file = fileFor(sessionId)
      const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
      const body = JSON.stringify({ version: 1, sessionId, pending })
      try {
        await fs.writeFile(tmp, body, 'utf8')
        await fs.rename(tmp, file)
      } catch (error) {
        try { await fs.unlink(tmp) } catch { /* 临时文件可能还没建出来 */ }
        throw error
      }
    },
    async remove(sessionId) {
      try { await fs.unlink(fileFor(sessionId)) }
      catch (error) { if (error?.code !== 'ENOENT') throw error }
    },
    /** 列出有账本的会话（启动恢复用）。损坏件跳过。 */
    async list() {
      let names
      try { names = await fs.readdir(root) } catch (error) { if (error?.code === 'ENOENT') return []; throw error }
      const out = []
      for (const name of names) {
        if (!/^session-[0-9a-f]+\.json$/.test(name)) continue
        try {
          const data = JSON.parse(await fs.readFile(path.join(root, name), 'utf8'))
          if (data && typeof data.sessionId === 'string' && validPending(data.pending)) out.push({ sessionId: data.sessionId, pending: data.pending })
        } catch { /* 跳过损坏件 */ }
      }
      return out
    },
  }
}
