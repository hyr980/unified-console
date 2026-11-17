// 注入版本号与「该不该重注」的判定（2026-11-01 加）
//
// 为什么需要：注入是「会话开头一次、之后冻结」，但有两种情况必须重注——
//   ① 记忆内容变了（人设卡改了、agent/user 桶多了东西）
//   ② 上下文被压缩过（早期那段注入已经被挤掉）
//
// ⚠️ 设计铁律（老大 2026-11-01 定）：
//   · 判断只在后端做，插件只负责带 `since` 和 `ctxTokens` 上来
//   · 版本号**只哈希内容**，绝不算热度、时间戳、检索次数 ——
//     否则每轮都"变了"，前缀缓存永远命中不了

import { createHash } from 'node:crypto'

/**
 * 当前注入版本的指纹。
 * 只取「每轮必给」的条目（pinned=1 或 inject_kind='always'），把它们的内容拼起来哈希。
 * 开销：19 条、约 1.1 万字，实测 1–2ms，可以每轮算。
 */
export function injectVersion(db) {
  const rows = db.prepare(`
    SELECT id, summary_head, body, importance, inject_kind, pinned
    FROM items
    WHERE status = 'active' AND (pinned = 1 OR inject_kind = 'always')
    ORDER BY id
  `).all()
  const h = createHash('sha1')
  for (const r of rows) {
    h.update(`${r.id}|${r.importance}|${r.pinned}|${r.inject_kind}|`)
    h.update(String(r.summary_head || ''))
    h.update('|')
    h.update(String(r.body || ''))
    h.update('\n')
  }
  return h.digest('hex').slice(0, 12)
}

/**
 * 三个重注条件（任一成立就重注）：
 *   ① 首次          —— since 为空
 *   ② 版本变了      —— since ≠ 当前版本
 *   ③ 上下文缩水了  —— ctxTokens 比 prevCtxTokens 小于 shrinkRatio
 *
 * ⚠️ 两个信号一起看才不会误伤新会话：版本对得上、上下文变小 ⇒ 一定压缩过；
 *    版本对不上 ⇒ 灵魂状态变了，直接重注。
 */
export function decide({ since = '', version = '', ctxTokens = 0, prevCtxTokens = 0, shrinkRatio = 0.8 } = {}) {
  if (!since) return { needInject: true, reason: 'first', version }
  if (since !== version) return { needInject: true, reason: 'version-changed', version }

  const cur = Number(ctxTokens) || 0
  const prev = Number(prevCtxTokens) || 0
  if (prev > 0 && cur > 0 && cur < prev * shrinkRatio) {
    return {
      needInject: true,
      reason: 'compressed',
      version,
      shrink: +(cur / prev).toFixed(3),
    }
  }
  return { needInject: false, reason: 'unchanged', version }
}

export default { injectVersion, decide }