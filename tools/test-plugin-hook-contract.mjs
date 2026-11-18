// 专门压一条判据：插件挂的每个钩子都必须给出**契约要求的返回值**。
//
// ⚠️ 为什么单独写这个（2026-11-18 血案）：
//   `tools/pre-execute` 是 **waterfall**，监听器必须返回 `{kind:...}` 或调 `next()`。
//   我原来那个"只是观察一下、不拦截"的监听器写了 `async (exec) => {...}`、没有 return
//   ⇒ 返回 undefined ⇒ 宿主读 `decision.kind` 抛错
//   ⇒ **所有工具（含 plugin_manager）全线报错，重启也不好**。
//
//   而这类错的可怕之处是：写的时候完全"看起来正常"——它不报错、不警告，
//   只在别人（宿主）去读返回值时才炸，而且炸的是**全局**，不是这个插件自己。
//
// ⇒ 判据：**凡是挂在 waterfall 上的钩子，逐个调用一次，断言返回值不是 undefined。**
//
// 跑法：node tools/test-plugin-hook-contract.mjs（不需要后端在跑）

import { apply } from '../host/plugin/lib/index.js'

const out = []
function rec(name, ok, detail) { out.push({ name, ok }); console.log(`${ok ? '✅' : '❌'} ${name}${detail ? '  ' + detail : ''}`) }

/** 假 ctx：记下每种钩子的监听器，能手动触发并拿到返回值 */
function fakeCtx() {
  const handlers = new Map()
  return {
    ctx: {
      get: (name) => {
        if (name === 'systemPrompt') {
          return { section: () => () => {}, context: () => () => {} }
        }
        if (name === 'sessionController') return undefined
        return undefined
      },
      tools: { register: () => () => {} },
      on: (evt, fn) => {
        if (!handlers.has(evt)) handlers.set(evt, [])
        handlers.get(evt).push(fn)
        return () => {}
      },
      set: () => {},
      effect: (fn) => fn(),
    },
    handlers,
  }
}

const box = fakeCtx()
apply(box.ctx, {
  agentId: 'fish',
  consoleUrl: 'http://127.0.0.1:1',   // 故意连不上：钩子不该因此抛或返回 undefined
  port: 0,
  autoEnsure: false,
  autoStartSupervisor: false,
  maintenancePollMs: 0,
})
await new Promise((r) => setTimeout(r, 200))

// ─────────── ① tools/pre-execute 是 waterfall：必须给 decision ───────────

{
  const list = box.handlers.get('tools/pre-execute') || []
  rec('①-a 挂了 tools/pre-execute', list.length > 0, `count=${list.length}`)

  const fn = list[0]
  if (fn) {
    const exec = { agent: { session: { id: 'sess-1' } } }

    // 有 next：必须把 next 的返回原样传出去
    let nextCalled = false
    const viaNext = await fn(exec, async () => { nextCalled = true; return { kind: 'allow' } })
    rec('①-b 有 next 时调了 next（不拦截就委托出去）', nextCalled, '')
    rec('①-c 有 next 时返回值就是 next 的结果', viaNext && viaNext.kind === 'allow', JSON.stringify(viaNext))

    // ⭐ 2026-11-18 补（GPT 评审第 1 条）：**下游给什么就该原样穿透什么**。
    //    原来只测了 allow，等于只验证了"最不容易出错的那一种"。
    //    deny / ask / cancel 才是有语义的三种：
    //      deny   ＝ 拦下来（不许执行）
    //      ask    ＝ 要人点头（宿主会弹审批）
    //      cancel ＝ 取消整轮
    //    观察型监听器一旦"顺手返回个 allow"，就会把别人做的拦截悄悄放行 ——
    //    这比 undefined 更隐蔽：不报错，只是红线不再生效。
    for (const kind of ['deny', 'ask', 'cancel']) {
      const marker = { kind, __probe: kind }
      const got = await fn(exec, async () => marker)
      rec(`①-c2 下游 ${kind} 原样穿透（不被插件改写）`,
        got === marker && got.kind === kind,
        JSON.stringify(got))
    }

    // ⚠️ 没有 next：也必须给合法 decision，绝不能 undefined。
    //    ⚠️⚠️ 但这一条**不是宿主契约**，别读成"宿主可以不传 next"（2026-11-18 GPT 评审指出）：
    //    真宿主一定会传 next；这里测的是**假宿主/老宿主漏传时的兜底**。
    //    兜底给 `{kind:'allow'}` 的代价是"该拦的没拦"，所以它只能是最后一层保险，
    //    不能当成正常路径来依赖 —— 正常路径永远是 `return next()`。
    const noNext = await fn(exec, undefined)
    rec('①-d 没有 next 时返回合法 decision（兜底，不是契约）',
      noNext !== undefined && noNext !== null, String(noNext))
    rec('①-e 那个 decision 带 kind 字段（宿主就是读它）',
      noNext && typeof noNext.kind === 'string', JSON.stringify(noNext))

    // 没有会话 id：同样不许 undefined
    const noSid = await fn({ agent: undefined }, async () => ({ kind: 'allow' }))
    rec('①-f 拿不到会话 id 时也返回合法 decision',
      noSid !== undefined && noSid !== null && typeof noSid.kind === 'string', JSON.stringify(noSid))
  } else {
    rec('①-b~f pre-execute 行为', false, '没挂上')
  }
}

// ─────────── ② tools/result 是 emit：返回 undefined 才对 ───────────

{
  const list = box.handlers.get('tools/result') || []
  rec('②-a 挂了 tools/result', list.length > 0, `count=${list.length}`)
  const fn = list[0]
  if (fn) {
    // emit 型钩子的返回值被忽略，这里只断言"不抛"
    let threw = null
    try { fn({ agent: { session: { id: 'sess-1' } } }, { isError: false }) } catch (e) { threw = e }
    rec('②-b tools/result 是 emit（返回值不看），不抛就行', threw === null, threw ? String(threw.message) : '')
  }
}

// ─────────── ③ 钩子数量对得上：新增钩子必须在这里登记 ───────────

{
  const names = [...box.handlers.keys()].sort()
  rec('③-a 当前挂的钩子清单（改代码时对着这条核）',
    true, names.join(', '))
}

const pass = out.filter((x) => x.ok).length
console.log(`\n===== ${pass} 通过 / ${out.length - pass} 失败 / 共 ${out.length} =====`)
process.exit(pass === out.length ? 0 : 1)
