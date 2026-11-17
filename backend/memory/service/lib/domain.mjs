// 域（domain）：记忆 memory ／ 交接 handover 的分家规则
//
// ⭐ 老大的要求（2026-10-31）：「交接单独建一个类目，里面照工作区分类，
//    所有交接单独建索引，不要跟记忆的混一起」
//
// 为什么要分家（他说得对，我一开始搬错了）：
//   · **记忆** = 稳定知识（坑、判据、手法、术语），价值随时间缓慢衰减，是检索主体
//   · **交接** = 每天的流水账，**2.0 那边还在写**，只要那边在用就会一直长
//     ⇒ 搬过来必然分叉、而且是会过期的那种分叉
//   ⇒ 所以：检索默认只查 memory；索引导出也各出一份，互不混排。
//
// ⚠️ 判据：**"这条明天还成立吗？"** 成立 ⇒ memory；只对那天有意义 ⇒ handover。
import { DatabaseSync } from 'node:sqlite'

export const DOMAINS = ['memory', 'handover']

/** 类目名 → 域。目前只有 `交接\*` 是 handover，其余全是 memory */
export function domainOfCategory(category) {
  const c = String(category || '')
  if (c === '交接' || c.startsWith('交接\\') || c.startsWith('交接/')) return 'handover'
  return 'memory'
}

/** 给库里所有条目重算 domain（幂等，跑几次都一样） */
export function syncDomain(db, { write = true } = {}) {
  const rows = db.prepare('SELECT id, category, domain FROM items').all()
  const upd = db.prepare('UPDATE items SET domain = ? WHERE id = ?')
  let changed = 0
  let handover = 0
  for (const r of rows) {
    const d = domainOfCategory(r.category)
    if (d === 'handover') handover++
    if (r.domain !== d) { changed++; if (write) upd.run(d, r.id) }
  }
  return { total: rows.length, changed, handover, memory: rows.length - handover, wrote: write }
}

/**
 * 交接归属的工作区（老大要「里面照工作区分类」）。
 * 优先用条目自己的 workspace_key；没有就从类目名推。
 */
export function handoverWorkspace(row) {
  if (row.workspace_key) return row.workspace_key
  const c = String(row.category || '')
  const m = /^交接[\\/](.+)$/.exec(c)
  return m ? m[1] : '未分类'
}

/** 交接工作区的短名（给人看的目录名用） */
export function handoverWorkspaceLabel(ws) {
  if (!ws) return '未分类'
  const s = String(ws)
  // D:/unity/unity项目/dsh-vrchatwork → dsh-vrchatwork
  const parts = s.replace(/\\/g, '/').split('/').filter(Boolean)
  const last = parts[parts.length - 1] || s
  return last
}
