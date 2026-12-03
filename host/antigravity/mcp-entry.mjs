import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { REPO_ROOT, loadConfig, statePaths } from './lib/config.mjs'
import { checkServicesAndEnsure, registerAgent, registerSession, startCallbackServer } from './lib/core.mjs'
import { defaultTurnsState, logDiag, readJson } from './lib/state.mjs'

const cfg = loadConfig()
const cb = await startCallbackServer(cfg)

// Non-blocking boot: ensure services (respecting explicit stop), register agent + actual callback port,
// and refresh any active session host entries so fallback ports are reflected everywhere.
;(async () => {
  await checkServicesAndEnsure(cfg)
  if (cb.hostPort) {
    await registerAgent(cfg, cb.hostPort)
    const { turnsFile } = statePaths(cfg)
    const turns = readJson(turnsFile, defaultTurnsState())
    for (const [sid, info] of Object.entries(turns.sessions || {})) {
      if (info && info.registeredAt) {
        await registerSession(cfg, { sessionId: sid, hostPort: cb.hostPort }).catch(() => {})
      }
    }
  } else {
    await registerAgent(cfg, '')
  }
})().catch((e) => {
  logDiag(cfg, 'mcp-boot-error', { error: String(e?.message || e) })
})

const childEnv = {
  ...process.env,
  CONSOLE_AGENT_ID: cfg.agentId,
  CONSOLE_PORT: String(cfg.consolePort),
  OFFICE_PORT: String(cfg.officePort),
  MEM3_PORT: String(cfg.memoryPort),
  CONSOLE_DATA_ROOT: cfg.dataRoot,
  ...(cb.hostPort ? { CONSOLE_HOST_PORT: cb.hostPort } : {}),
}

const child = spawn(process.execPath, [join(REPO_ROOT, 'control', 'mcp.mjs')], {
  cwd: REPO_ROOT,
  env: childEnv,
  stdio: ['pipe', 'pipe', 'inherit'],
  windowsHide: true,
})

process.stdin.pipe(child.stdin)
child.stdout.pipe(process.stdout)

let shuttingDown = false
async function shutdown(code = 0) {
  if (shuttingDown) return
  shuttingDown = true
  try { child.stdin.end() } catch { /* ignore */ }
  try { await cb.close() } catch { /* ignore */ }
  try { child.kill() } catch { /* ignore */ }
  process.exit(code)
}

process.stdin.on('end', () => shutdown(0))
process.stdin.on('close', () => shutdown(0))
child.on('exit', (code) => shutdown(code ?? 0))
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => shutdown(0))
}
