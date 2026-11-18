/**
 * Codex 桌面端「叫醒空闲会话」的通道。
 *
 * ⚠️ 这条通道是怎么找出来的（2026-11-18 实测，不是读文档得来的）：
 *   1. 桌面版 ChatGPT.exe 里的 `codex app-server` 走的是 **stdio**，不监听任何端口
 *      （`netstat` 里找不到它，`--listen` 默认就是 `stdio://`）⇒ 外部进程没有 HTTP 口子可推。
 *   2. `codex queue --resume` 依赖本地 daemon，而本机 daemon 控制套接字不可用
 *      （`app-server daemon version` → `os error 10050`，套接字已死）⇒ **不能靠 --resume**。
 *   3. 但**不带 `--resume`** 的 `codex queue --thread <会话id> --message <文本>` **是通的**：
 *      实测 22:52:59 排入、22:53:01 桌面端就自己跑完了一轮（thread_turns 里
 *      `duration_ms: 2951`、`status: completed`，thread_items 里能看到那条 userMessage）。
 *      ⇒ 桌面端自己会消费队列，不需要 daemon 也不需要外部唤醒端口。
 *
 * 所以本模块只做三件事：跑 `codex queue`、确认它真进了会话、把结论如实回给办公室。
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const require = createRequire(import.meta.url)

/** 只读打开 codex 的会话历史库；打不开就返回 null（不抛，叫醒链不能因为查证失败而中断） */
function openHistory(dbPath) {
  if (!dbPath || !existsSync(dbPath)) return null
  try {
    const { DatabaseSync } = require('node:sqlite')
    return new DatabaseSync(dbPath, { readOnly: true })
  } catch {
    return null
  }
}

/**
 * 在会话历史里找"某个 eventId 已经作为用户消息落进这个 thread"的证据。
 *
 * ⭐ 为什么拿 eventId 当抓手：我们把 eventId 原样写进了排队消息的正文，
 *    而 eventId 是办公室生成的一次性标识（`source:msgId`），不会跟历史撞车。
 *    ⇒ 在 `thread_items.item_json` 里搜到它，就等于"这条通知真的到会话里了"。
 *
 * @returns {{found:boolean, atMs:number, turnId:string, itemId:string}|null} null＝库打不开、查不了
 */
export function findDeliveredEvent(dbPath, threadId, eventId) {
  const db = openHistory(dbPath)
  if (!db) return null
  try {
    const like = `%${String(eventId).replace(/[%_]/g, (m) => '\\' + m)}%`
    const row = db.prepare(
      `SELECT item_id, turn_id, created_at_ms FROM thread_items
        WHERE thread_id = ? AND item_type = 'userMessage' AND item_json LIKE ? ESCAPE '\\'
        ORDER BY rowid DESC LIMIT 1`,
    ).get(threadId, like)
    if (!row) return { found: false, atMs: 0, turnId: '', itemId: '' }
    return { found: true, atMs: Number(row.created_at_ms) || 0, turnId: row.turn_id || '', itemId: row.item_id || '' }
  } catch {
    return null
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
}

/**
 * 把一条通知排进指定 Codex 会话。
 *
 * @param {object} cfg 配置（见 config.mjs）
 * @param {string} threadId 目标会话（＝控制面 office 绑定的那个，对 Codex 就是 thread id）
 * @param {string} text 正文。**调用方负责保证不含办公室消息正文**，只放 eventId 与"去哪读"。
 * @returns {Promise<{ok:boolean, code?:string, error?:string, queueId?:string, stdout?:string}>}
 */
export function queueMessage(cfg, threadId, text, { timeoutMs = 20000 } = {}) {
  const tid = typeof threadId === 'string' ? threadId.trim() : ''
  if (!tid) return Promise.resolve({ ok: false, code: 'no-thread', error: '没有目标会话 id' })

  const exe = cfg.codexExe
  if (!exe || !existsSync(exe)) {
    return Promise.resolve({ ok: false, code: 'no-exe', error: `找不到 codex.exe：${exe}` })
  }

  // ⚠️ execFile 而不是拼命令行：正文里有中文、引号、方括号，走 shell 会被解析坏
  return new Promise((resolve) => {
    execFile(exe, ['queue', '--thread', tid, '--message', String(text || '')], {
      env: { ...process.env, ...(cfg.codexHome ? { CODEX_HOME: cfg.codexHome } : {}) },
      cwd: cfg.codexHome || process.cwd(),
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    }, (err, stdout, stderr) => {
      const out = String(stdout || '')
      const errOut = String(stderr || '')
      if (err) {
        resolve({ ok: false, code: 'exec-failed', stdout: out.slice(0, 800), error: (errOut || err.message || String(err)).slice(0, 800) })
        return
      }
      // 成功时回一行：`Queued message <queueId> for thread <threadId>.`
      const m = /Queued message\s+([0-9a-f-]+)\s+for thread\s+([0-9a-f-]+)/i.exec(out)
      if (!m) {
        resolve({ ok: false, code: 'unexpected-output', stdout: out.slice(0, 800), error: `codex queue 的输出认不出来：${out.slice(0, 200)}` })
        return
      }
      if (m[2] !== tid) {
        resolve({ ok: false, code: 'thread-mismatch', stdout: out.slice(0, 800), error: `排队回执的会话与目标不一致（${m[2]} !== ${tid}）` })
        return
      }
      resolve({ ok: true, queueId: m[1], stdout: out.slice(0, 400) })
    })
  })
}

/** 造排队消息的正文：**只有寻址信息**，正文让会话自己去统一 MCP 读 */
export function buildNudgeMessage(threadId, item) {
  const eventId = (item && (item.eventId || item.id)) || '-'
  return [
    '[Unified Console 4.0 办公室] 有定向到你的消息，请立刻处理：',
    '调用 office_call(tool="read_messages") 读取正文。',
    `eventId=${eventId}`,
    `msgId=${(item && item.msgId) || '-'}`,
    `seq=${(item && item.seq != null) ? item.seq : '-'}`,
    `threadId=${threadId}`,
  ].join(' ')
}

/** 历史库路径（默认 CODEX_HOME 下的 thread_history_1.sqlite） */
export function historyDbPath(cfg) {
  if (cfg.historyDb) return cfg.historyDb
  if (!cfg.codexHome) return ''
  return join(cfg.codexHome, 'thread_history_1.sqlite')
}
