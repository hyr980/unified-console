// 日志：内存环形缓冲 + 按天落盘。
//
// ⚠️ 为什么要有 seq：桌面界面的日志页要「断线按序号续接」。
//    没有序号就只能按时间去猜，而同一毫秒可能有十几行（启动阶段就是），
//    猜出来的续接会重复或漏行。序号由写入方单调递增分配，读者传 sinceSeq 即可。
//
// ⚠️ 为什么不只写到文件：日志页要实时追加，每次扫文件既慢又会读到半行。
//    内存里存最近 RING 条供实时接口用；文件只当历史归档（人工查、出事故时翻）。

import { appendFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CONTROL_DATA } from '../shared/env.mjs'

const RING = 2000
const LOG_DIR = join(CONTROL_DATA, 'logs')

const buf = []
// ⚠️ seq 必须跨重启单调（2026-11-17 修）：
//    界面的日志页靠 `sinceSeq` 续接，重启后 seq 若从 1 重新数，
//    客户端拿着重启前的 lastSeq(比如 188) 来问 ⇒ **一条都拿不到**，
//    而且它不会发现自己在丢东西（只会觉得"重启后没日志了"）。
//    做法：启动时把今天那份日志的最后一行读出来，用它的 seq 当起点。
//    ⚠️ 只读**今天**的：跨天重启时昨天那批序号本来就该作废
//       （客户端也会因为日期变了重新拉全量）。
function seedSeq() {
  try {
    const f = dayFile()
    if (!existsSync(f)) return 0
    const text = readFileSync(f, 'utf8')
    const lines = text.trimEnd().split('\n')
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const o = JSON.parse(lines[i])
        if (Number.isFinite(o.seq)) return Number(o.seq)
      } catch { /* 半行（进程被砍在写入中间）：往上找 */ }
    }
  } catch { /* 读不到就从 0 开始，最坏情况是这一次续接丢几行 */ }
  return 0
}

let seq = seedSeq()

function dayFile(d = new Date()) {
  const p = (x) => String(x).padStart(2, '0')
  return join(LOG_DIR, `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}.jsonl`)
}

export function log(level, service, message, extra) {
  const row = {
    seq: ++seq,
    ts: new Date().toISOString(),
    level,          // debug | info | warn | error
    service,        // supervisor | office | memory | mcp | host
    message: String(message),
  }
  if (extra !== undefined) row.extra = extra
  buf.push(row)
  if (buf.length > RING) buf.splice(0, buf.length - RING)
  // 落盘失败不影响服务：日志是旁路，不该把主链路带崩
  try {
    mkdirSync(LOG_DIR, { recursive: true })
    appendFileSync(dayFile(), JSON.stringify(row) + '\n', 'utf8')
  } catch { /* 旁路 */ }
  // 控制台输出（前台跑时看得见）
  if (process.env.CONSOLE_LOG_STDOUT !== '0') {
    const t = row.ts.slice(11, 19)
    process.stdout.write(`[${t}] ${level.toUpperCase().padEnd(5)} ${service.padEnd(10)} ${row.message}\n`)
  }
  return row
}

export const info = (svc, msg, extra) => log('info', svc, msg, extra)
export const warn = (svc, msg, extra) => log('warn', svc, msg, extra)
export const error = (svc, msg, extra) => log('error', svc, msg, extra)
export const debug = (svc, msg, extra) => log('debug', svc, msg, extra)

/** 读日志：sinceSeq 之后、按服务／级别过滤 */
export function readLogs({ sinceSeq = 0, service, level, limit = 500 } = {}) {
  const out = []
  for (const r of buf) {
    if (r.seq <= sinceSeq) continue
    if (service && r.service !== service) continue
    if (level && r.level !== level) continue
    out.push(r)
  }
  const total = out.length
  const sliced = out.length > limit ? out.slice(out.length - limit) : out
  return { lines: sliced, lastSeq: seq, dropped: total - sliced.length }
}

export function currentSeq() {
  return seq
}
