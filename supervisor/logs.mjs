// 日志：内存环形缓冲 + 按天落盘。
//
// ⚠️ 为什么要有 seq：桌面界面的日志页要「断线按序号续接」。
//    没有序号就只能按时间去猜，而同一毫秒可能有十几行（启动阶段就是），
//    猜出来的续接会重复或漏行。序号由写入方单调递增分配，读者传 sinceSeq 即可。
//
// ⚠️ 为什么不只写到文件：日志页要实时追加，每次扫文件既慢又会读到半行。
//    内存里存最近 RING 条供实时接口用；文件只当历史归档（人工查、出事故时翻）。

import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { CONTROL_DATA } from '../shared/env.mjs'

const RING = 2000
const LOG_DIR = join(CONTROL_DATA, 'logs')

const buf = []
let seq = 0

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
