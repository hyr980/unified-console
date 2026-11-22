import { mkdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { HOST_PLUGIN_ROOT, REPO_ROOT } from './lib/config.mjs'

const PROFILES = {
  hostproof: {
    agentId: 'antigravity',
    nick: 'Antigravity',
    model: 'gemini',
    consoleHost: '127.0.0.1',
    consolePort: 19396,
    officePort: 19399,
    memoryPort: 19398,
    dataRoot: join(REPO_ROOT, '.dev', 'hostproof', 'data'),
    callbackPort: 19392,
    injectBudget: 8000,
    injectWaitMs: 1500,
    emotionReport: true,
    autoEnsure: true,
    autoStartSupervisor: false,
  },
  prod: {
    agentId: 'antigravity',
    nick: 'Antigravity',
    model: 'gemini',
    consoleHost: '127.0.0.1',
    consolePort: 19395,
    officePort: 8787,
    memoryPort: 19391,
    dataRoot: join(REPO_ROOT, 'data'),
    callbackPort: 19392,
    injectBudget: 8000,
    injectWaitMs: 1500,
    emotionReport: true,
    autoEnsure: true,
    autoStartSupervisor: false,
  },
}

const profileArg = process.argv.find((a) => a.startsWith('--profile='))
const profileName = profileArg ? profileArg.split('=')[1] : 'hostproof'
const profile = PROFILES[profileName]
if (!profile) {
  throw new Error(`Unknown profile: ${profileName}. Expected hostproof | prod`)
}

const targetArg = process.argv.find((a) => a.startsWith('--target='))
const targetDir = targetArg
  ? targetArg.split('=')[1]
  : join(os.homedir(), '.gemini', 'config', 'plugins', 'unified-console')

const nodeBin = process.execPath
const mcpEntry = join(HOST_PLUGIN_ROOT, 'mcp-entry.mjs')
const hookEntry = join(HOST_PLUGIN_ROOT, 'hooks', 'hook.mjs')
const isWin = process.platform === 'win32'
// On Windows, Antigravity executes hooks.json commands via `cmd /c <command>`,
// and Go's os/exec escapes embedded `"` to `\"` which cmd.exe rejects.
// Use a quote-free relative launcher in targetDir so both Node and repo paths
// with spaces or non-ASCII characters work cleanly.
const hookCommand = isWin ? 'run-hook.cmd' : `"${nodeBin}" "${hookEntry}"`

mkdirSync(join(targetDir, 'skills', 'unified-console'), { recursive: true })
mkdirSync(join(targetDir, 'rules'), { recursive: true })

const pluginJson = {
  name: 'unified-console',
  displayName: 'Unified Console 4.0',
  description: 'Unified Console 4.0 adapter for Antigravity: unified MCP tools, real session registration/binding, first-turn snapshot, turn emotion reporting, and queued office notifications.',
  suggestedPrompts: [
    'Check unified console status, registered sessions, and my office binding',
    'Register and bind this Antigravity conversation to office',
    'Check office messages and active tasks in unified console',
  ],
}

const mcpConfigJson = {
  mcpServers: {
    unified_console_v4: {
      command: nodeBin,
      args: [mcpEntry],
      env: {
        CONSOLE_AGENT_ID: profile.agentId,
        CONSOLE_PORT: String(profile.consolePort),
        OFFICE_PORT: String(profile.officePort),
        MEM3_PORT: String(profile.memoryPort),
        CONSOLE_DATA_ROOT: profile.dataRoot,
        CONSOLE_CALLBACK_PORT: String(profile.callbackPort),
      },
    },
  },
}

const hooksJson = {
  'unified-console-lifecycle': {
    SessionStart: [
      { type: 'command', command: hookCommand, timeout: 10 },
    ],
    PreInvocation: [
      { type: 'command', command: hookCommand, timeout: 10 },
    ],
    PostToolUse: [
      {
        matcher: '*',
        hooks: [
          { type: 'command', command: hookCommand, timeout: 5 },
        ],
      },
    ],
    PostInvocation: [
      { type: 'command', command: hookCommand, timeout: 10 },
    ],
    Stop: [
      { type: 'command', command: hookCommand, timeout: 10 },
    ],
  },
}

const rulesMd = `Unified Console 4.0 is active with fixed identity \`${profile.agentId}\`.
- New sessions: read \`D:\\统一控制台\\README.md\` ("新会话先读这里") first for identity verification, pool/handover lookup, and office binding.
- On \`SessionStart\` / \`PreInvocation\`, the console hook injects your real \`sessionId\` (\`conversationId\`); use \`console_bind_session(sessionId, purpose="office")\` when binding is needed.
- Idle GUI sessions can be woken via \`nudge.mjs\` (\`language_server.exe agentapi send-message\`), and queued wakeups are delivered on the next hook; always read official message bodies via \`office_call(tool="read_messages")\`.
`

const skillMd = `---
name: unified-console
description: Operate Unified Console 4.0 tools, session registration/binding, and active office polling in Antigravity.
---

# Unified Console 4.0 (Antigravity)

1. **Check status & identity**: call \`console_status\` and \`console_whoami\`.
2. **Bind current session**: use the \`sessionId\` injected by the SessionStart/PreInvocation hook (or \`ANTIGRAVITY_CONVERSATION_ID\`), verify it via \`console_list_sessions\`, and bind it with \`console_bind_session(sessionId, purpose="office")\`.
3. **Active office polling**: Antigravity 2.0 cannot wake an idle conversation from external HTTP callbacks; queued notifications carry only event IDs and addressing fields and are injected automatically on the next \`PreInvocation\` / \`PostInvocation\` / \`Stop\` hook. Always call \`office_call(tool="read_messages")\` to read official message bodies, or run \`node D:\\统一控制台\\host\\antigravity\\cli.mjs queue\` / \`ack <sessionId> <eventId>\`.
4. **Shared memory & handover**: use \`memory_search\`, \`memory_get\`, \`memory_write\`, \`memory_edit\`. Keep private permanent layer untouched unless explicitly instructed.
`

const readmeMd = `# Unified Console 4.0 Antigravity Plugin

Installed profile: \`${profileName}\`
- Agent ID: \`${profile.agentId}\`
- Control Port: \`${profile.consolePort}\`
- Office Port: \`${profile.officePort}\`
- Memory Port: \`${profile.memoryPort}\`
- Data Root: \`${profile.dataRoot}\`
- Host Callback Port: \`${profile.callbackPort}\`
`

writeFileSync(join(targetDir, 'plugin.json'), JSON.stringify(pluginJson, null, 2) + '\n', 'utf8')
writeFileSync(join(targetDir, 'config.json'), JSON.stringify(profile, null, 2) + '\n', 'utf8')
writeFileSync(join(targetDir, 'mcp_config.json'), JSON.stringify(mcpConfigJson, null, 2) + '\n', 'utf8')
writeFileSync(join(targetDir, 'hooks.json'), JSON.stringify(hooksJson, null, 2) + '\n', 'utf8')
if (isWin) {
  const hookShimJs = `import { pathToFileURL } from 'node:url'\nawait import(pathToFileURL(${JSON.stringify(hookEntry)}).href)\n`
  const runHookCmd = `@echo off\r\n"${nodeBin}" "%~dp0hook-shim.mjs"\r\n`
  writeFileSync(join(targetDir, 'hook-shim.mjs'), hookShimJs, 'utf8')
  writeFileSync(join(targetDir, 'run-hook.cmd'), runHookCmd, 'utf8')
}
writeFileSync(join(targetDir, 'rules', 'AGENTS.md'), rulesMd, 'utf8')
writeFileSync(join(targetDir, 'skills', 'unified-console', 'SKILL.md'), skillMd, 'utf8')
writeFileSync(join(targetDir, 'README.md'), readmeMd, 'utf8')

// Also keep a default config.json in repo host/antigravity for direct CLI/dev use.
writeFileSync(join(HOST_PLUGIN_ROOT, 'config.json'), JSON.stringify(profile, null, 2) + '\n', 'utf8')

console.log(JSON.stringify({
  ok: true,
  profile: profileName,
  targetDir,
  files: [
    'plugin.json',
    'config.json',
    'mcp_config.json',
    'hooks.json',
    ...(isWin ? ['hook-shim.mjs', 'run-hook.cmd'] : []),
    'rules/AGENTS.md',
    'skills/unified-console/SKILL.md',
    'README.md',
  ],
}, null, 2))
