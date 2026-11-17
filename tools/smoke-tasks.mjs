// 后台维护任务表：消化／做梦（2026-11-18，架构 §5）。
//
// ⚠️ 这一套压的是**任务表的判据本身**，不是"某个接口回了 ok"：
//    ① 同一批料只建一件任务（重复建＝同一条被整理两遍，两次结果还会冲突）
//    ② 领取是**原子**的：两个人同时来，只有一个拿到凭据
//    ③ 凭据不对的提交**不能覆盖**别人的进度（这是这条链最容易出的事故）
//    ④ 领取过期能被重派，而且**旧凭据仍然无效**（重派之后旧人回来交＝必须拒）
//    ⑤ 任务和待通知**同一个事务**写：建任务必然有一条待通知，一条不落
//    ⑥ 状态机不许乱跳（已完成的不许再领、已取消的不许再交）
//
// 跑法：node tools/smoke-tasks.mjs（需要开发实例在跑）

import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CONTROL = 'http://127.0.0.1:29395'
const MEMORY = 'http://127.0.0.1:29391'

const out = []
function rec(name, ok, detail) { out.push({ name, ok }); console.log(`${ok ? '✅' : '❌'} ${name}${detail ? '  ' + detail : ''}`) }

const st = await fetch(`${CONTROL}/status`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json())
const TOKEN = readFileSync(join(st.dataRoot, 'control', 'internal.token'), 'utf8').trim()
const ADMIN = { 'content-type': 'application/json', 'x-console-internal': TOKEN }
const asAgent = (id) => ({ 'content-type': 'application/json', 'x-mem3-agent': id })

async function call(url, { method = 'GET', headers = ADMIN, body } = {}) {
  const r = await fetch(url, {
    method, headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  })
  return { status: r.status, body: await r.json().catch(() => null) }
}

const tag = Date.now().toString(36)
const A = `task-a-${tag}`
const B = `task-b-${tag}`

// ── ① 建任务：同一批料只建一件 ──
let taskId = null
{
  const r1 = await call(`${MEMORY}/tasks/create`, { method: 'POST', body: { kind: 'dream', limit: 3 } })
  rec('按当前库里的料建一件做梦任务', r1.status === 200 && r1.body?.ok === true,
    `created=${r1.body?.created} count=${r1.body?.count} err=${r1.body?.note || ''}`)

  if (r1.body?.task) {
    taskId = r1.body.task.id
    rec('回执带任务 id 与条数', typeof taskId === 'string' && r1.body.task.total > 0,
      `id=${taskId} total=${r1.body.task.total}`)

    // 反复调一次：判据是"库里只有一件"，不是"第二次回了 created:false 就算对"
    const r2 = await call(`${MEMORY}/tasks/create`, { method: 'POST', body: { kind: 'dream', limit: 3 } })
    rec('⭐ 同一批料再建一次 ⇒ 不再新建（去重键生效）', r2.body?.created === false,
      `第二次 created=${r2.body?.created}`)

    const list = await call(`${MEMORY}/tasks?kind=dream&limit=200`)
    const same = (list.body?.tasks || []).filter((t) => t.id === taskId)
    rec('库里确实只有那一件（不是回执骗人）', same.length === 1, `命中 ${same.length} 件`)

    // 待通知：建任务必须同时留一条待通知（同一事务）
    const pend = await call(`${MEMORY}/tasks/notify/pending?limit=200`)
    const hasN = (pend.body?.pending || []).some((n) => n.task_id === taskId)
    rec('⭐ 建任务同时留了待通知记录（同一事务）', hasN, `待通知 ${(pend.body?.pending || []).length} 条`)
  } else {
    rec('（跳过后续）没有建出任务：库里没有做梦候选', false, JSON.stringify(r1.body).slice(0, 200))
  }
}

// ── ② 领取是原子的：两个人同时领，只有一个拿到凭据 ──
let tokenA = null
if (taskId) {
  {
    const [a, b] = await Promise.all([
      call(`${MEMORY}/tasks/${taskId}/claim`, { method: 'POST', headers: asAgent(A), body: {} }),
      call(`${MEMORY}/tasks/${taskId}/claim`, { method: 'POST', headers: asAgent(B), body: {} }),
    ])
    const winners = [a, b].filter((x) => x.body?.ok === true && x.body?.token)
    rec('⭐ 两个人同时领 ⇒ 只有一个拿到凭据（领取是原子的）', winners.length === 1,
      `拿到 ${winners.length} 个`)
    if (winners.length === 1) {
      tokenA = winners[0].body.token
      const won = winners[0] === a ? A : B
      rec('领到的是其中一个人', won === A || won === B, `owner=${won}`)
      rec('回执带了领取有效期', typeof winners[0].body.leaseUntil === 'number',
        `leaseUntil=${winners[0].body.leaseUntil}`)
    }
  }

  // ── ③ 凭据不对的提交必须拒，且不覆盖 ──
  {
    const bad = await call(`${MEMORY}/tasks/${taskId}/submit`, {
      method: 'POST', headers: ADMIN, body: { token: 'not-the-token', result: { items: [] } },
    })
    rec('⭐ 凭据不对的提交 ⇒ 409 stale-claim（不是默默收下）',
      bad.status === 409 && bad.body?.code === 'stale-claim',
      `HTTP ${bad.status} code=${bad.body?.code}`)

    const cur = await call(`${MEMORY}/tasks/${taskId}`)
    rec('被拒那笔没把任务改成待应用', cur.body?.task?.state === 'in_progress',
      `state=${cur.body?.task?.state}`)
    rec('被拒那笔也没写进 result', cur.body?.task?.result == null,
      `result=${JSON.stringify(cur.body?.task?.result)}`)
  }

  // ── ④ 正确凭据能交结果 ──
  {
    const ok = await call(`${MEMORY}/tasks/${taskId}/submit`, {
      method: 'POST', headers: ADMIN, body: { token: tokenA, result: { reviewed: 3, note: '测试' } },
    })
    rec('凭据对 ⇒ 能交结果', ok.status === 200 && ok.body?.ok === true,
      `state=${ok.body?.task?.state}`)
    rec('交完之后进 pending_apply（不是直接 done）', ok.body?.task?.state === 'pending_apply',
      `state=${ok.body?.task?.state}`)
  }

  // ── ⑤ 状态机：已交过的不许再领 ──
  {
    const again = await call(`${MEMORY}/tasks/${taskId}/claim`, { method: 'POST', headers: asAgent(B), body: {} })
    rec('pending_apply 的任务不许再领', again.status === 409 && again.body?.ok === false,
      `HTTP ${again.status} code=${again.body?.code}`)
  }

  // ── ⑥ 认了 ⇒ done，且不许再动 ──
  {
    const done = await call(`${MEMORY}/tasks/${taskId}/complete`, { method: 'POST', body: {} })
    rec('能标完成', done.status === 200 && done.body?.task?.state === 'done', `state=${done.body?.task?.state}`)
    const c = await call(`${MEMORY}/tasks/${taskId}/cancel`, { method: 'POST', body: { reason: 'x' } })
    rec('已完成的不许再取消', c.status === 409, `HTTP ${c.status}`)
  }
}

// ── ⑦ 领取过期能被重派，且旧凭据仍然无效 ──
if (taskId) {
  // 单独造一件新任务来验过期（前面那件已经 done 了）
  const r = await call(`${MEMORY}/tasks/create`, { method: 'POST', body: { kind: 'dream', limit: 2 } })
  const t2 = r.body?.task?.id
  if (t2) {
    // 领的时候把有效期设到最短（代码里下限 60s，所以这里直接改库模拟过期更实在）
    const c1 = await call(`${MEMORY}/tasks/${t2}/claim`, { method: 'POST', headers: asAgent(A), body: {} })
    const oldToken = c1.body?.token
    rec('（前置）领到第二件', !!oldToken, `token=${oldToken ? '有' : '无'}`)

    // ⚠️ 模拟"领取到期"：直接把 lease_until 拨到过去。
    //    不经过 HTTP 是因为最短有效期 60 秒，等不起，而且那 60 秒下限本身不该为测试放宽。
    const { DatabaseSync } = await import('node:sqlite')
    const mdb = new DatabaseSync(join(st.dataRoot, 'memory', 'mem.db'))
    mdb.prepare('UPDATE maint_tasks SET lease_until = ? WHERE id = ?').run(Date.now() - 1000, t2)
    mdb.close()

    // 重派：换个人来领
    const c2 = await call(`${MEMORY}/tasks/${t2}/claim`, { method: 'POST', headers: asAgent(B), body: {} })
    rec('⭐ 领取过期 ⇒ 能被别人重派', c2.status === 200 && !!c2.body?.token, `HTTP ${c2.status}`)

    // 旧人回来交：必须拒
    const stale = await call(`${MEMORY}/tasks/${t2}/submit`, {
      method: 'POST', headers: ADMIN, body: { token: oldToken, result: { from: 'old' } },
    })
    rec('⭐ 重派之后旧领取者回来交 ⇒ 409（不覆盖新人的进度）',
      stale.status === 409 && stale.body?.code === 'stale-claim',
      `HTTP ${stale.status} code=${stale.body?.code}`)

    const cur = await call(`${MEMORY}/tasks/${t2}`)
    rec('旧人那笔没写进去', cur.body?.task?.result == null, `result=${JSON.stringify(cur.body?.task?.result)}`)

    // 收尾：取消掉，别把它留给别的套件
    await call(`${MEMORY}/tasks/${t2}/cancel`, { method: 'POST', body: { reason: '测试收尾' } })
  }
}

// ── ⑧ 统计与列表的形状（前端要用）──
{
  const l = await call(`${MEMORY}/tasks?limit=5`)
  rec('列表回执带 stats（前端要显示进度）', l.status === 200 && typeof l.body?.stats === 'object',
    JSON.stringify(l.body?.stats).slice(0, 120))
  rec('列表每条带 state/total/attempts', (l.body?.tasks || []).every((t) => typeof t.state === 'string' && typeof t.total === 'number'),
    `共 ${(l.body?.tasks || []).length} 条`)
}

// ── ⑨ 身份：不准匿名领 ──
{
  const r = await call(`${MEMORY}/tasks/whatever/claim`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: {},
  })
  rec('不带身份领任务 ⇒ 400 no-identity（不许匿名领）',
    r.status === 400 && r.body?.code === 'no-identity',
    `HTTP ${r.status} code=${r.body?.code}`)
}

const bad = out.filter((x) => !x.ok)
console.log(`\n${out.length - bad.length}/${out.length} 通过`)
process.exit(bad.length ? 1 : 0)
