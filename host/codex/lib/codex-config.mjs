/**
 * Codex 宿主的配置。
 *
 * 与 Antigravity 那份（`host/antigravity/lib/config.mjs`）的差别：
 *   - 这里**没有** scopeHash 隔离：Codex 宿主只有一套生产口径，没有 hostproof/prod 两套要分；
 *   - 多了 `codexExe` / `codexHome` / `historyDb` —— 叫醒靠跑 `codex queue` 并查会话历史核实。
 *
 * 端口：19393（19392 被 Antigravity 占着、19394 空着但其一备用）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const LIB_DIR = dirname(fileURLToPath(import.meta.url))
export const HOST_ROOT = resolve(LIB_DIR, '..')

export const DEFAULTS = {
  agentId: 'codex',
  nick: 'Codex',
  model: '',
  consoleHost: '127.0.0.1',
  consolePort: 19395,
  officePort: 8787,
  memoryPort: 19391,
  dataRoot: 'D:\\统一控制台\\data',
  callbackHost: '127.0.0.1',
  callbackPort: 19393,
  codexExe: 'C:\\Users\\1\\AppData\\Local\\OpenAI\\Codex\\bin\\f71a721e0e6193a9\\codex.exe',
  codexHome: 'D:\\agent\\codex',
  // 排队后等多久去会话历史里核实"真的落地了"
  //
  // ⚠️ 这个数必须跟办公室的 `pushTimeoutMs` 配套，而且**必须比它小**：
  //    · 办公室那头 2026-11-18 已从 3000 提到 **8000**（`backend/office/bridge.js`）；
  //    · 我这边原来写 2200 —— 办公室等得起，**是我自己先放弃了**，
  //      回执里那句"没在会话历史里看到它落地"其实是本端点的窗口到了，不是办公室掐断的。
  //      实测 23:10 那条 seq 14 就是这么又记成 silent 的（办公室其实等到并收下了回执）。
  //    · 真实耗时：`codex queue` 约 300ms，桌面端消费到落地约 3～3.5 秒（最慢见过 3.5s）。
  //      ⇒ 给 **6000**：比最慢的实测还留 2.5 秒余量，仍比办公室的 8000 小 2 秒，
  //        保证"本端点先给结论、办公室再判超时"这个顺序不倒。
  //    ⚠️ 若将来改办公室那个数，这里要跟着改；`tools/test-push-timeout.mjs` 压的是办公室那侧，
  //       这一侧的配套关系靠这段注释和 `host/codex/README.md` 的回执表约束。
  verifyWaitMs: 6000,
  queueTimeoutMs: 20000,
}

function readJsonSafe(file) {
  try {
    if (!file || !existsSync(file)) return null
    const raw = readFileSync(file, 'utf8')
    if (!raw.trim()) return null
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function intOr(v, fb) {
  if (v === undefined || v === null || v === '') return fb
  const n = Number(v)
  return Number.isFinite(n) ? n : fb
}

export function loadConfig(overrides = {}, env = process.env) {
  const fileCfg = readJsonSafe(env.CONSOLE_CODEX_CONFIG || join(HOST_ROOT, 'config.json')) || {}
  const m = { ...DEFAULTS, ...fileCfg, ...overrides }

  const consoleHost = String(env.CONSOLE_HOST ?? m.consoleHost ?? DEFAULTS.consoleHost)
  const consolePort = intOr(env.CONSOLE_PORT, intOr(m.consolePort, DEFAULTS.consolePort))
  const dataRoot = String(env.CONSOLE_DATA_ROOT ?? m.dataRoot ?? DEFAULTS.dataRoot)
  const codexHome = String(env.CODEX_HOME ?? m.codexHome ?? DEFAULTS.codexHome)

  return {
    agentId: String(env.CONSOLE_AGENT_ID ?? m.agentId ?? DEFAULTS.agentId),
    nick: String(m.nick ?? DEFAULTS.nick),
    model: String(m.model ?? DEFAULTS.model),
    consoleHost,
    consolePort,
    consoleUrl: `http://${consoleHost}:${consolePort}`,
    officePort: intOr(env.OFFICE_PORT, intOr(m.officePort, DEFAULTS.officePort)),
    memoryPort: intOr(env.MEM3_PORT, intOr(m.memoryPort, DEFAULTS.memoryPort)),
    dataRoot,
    callbackHost: String(env.CONSOLE_CALLBACK_HOST ?? m.callbackHost ?? DEFAULTS.callbackHost),
    callbackPort: intOr(env.CONSOLE_CALLBACK_PORT, intOr(m.callbackPort, DEFAULTS.callbackPort)),
    codexExe: String(env.CODEX_EXE ?? m.codexExe ?? DEFAULTS.codexExe),
    codexHome,
    historyDb: String(m.historyDb || join(codexHome, 'thread_history_1.sqlite')),
    // 状态目录：runtime.json 放这里（跟 Antigravity 一样，放插件数据区而不是仓库）
    stateDir: String(env.CONSOLE_CODEX_STATE_DIR || m.stateDir || join(homedir(), '.codex', 'unified-console-state')),
    // 已知会话（启动时补登记；办公室绑定只能指向登记过的会话）
    knownSessions: Array.isArray(m.knownSessions) ? m.knownSessions.map(String) : [],
    verifyWaitMs: intOr(env.CONSOLE_CODEX_VERIFY_WAIT_MS, intOr(m.verifyWaitMs, DEFAULTS.verifyWaitMs)),
    queueTimeoutMs: intOr(m.queueTimeoutMs, DEFAULTS.queueTimeoutMs),
  }
}
