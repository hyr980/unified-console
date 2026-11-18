// 探针：`agent/turn-stopping` 触发的那一刻，会话日志里那一轮的 `turn/end` 到了没有？
//
// 为什么必须实测：情绪结算想挂到 turn 边界上（那是唯一能保证"这一轮已经结束"的时刻），
// 但如果日志比钩子晚落盘，后端 `latestRound()` 仍然读不到 ⇒ 挂在边界上也白搭。
// 判据：同类事件的 `turn_stop`（诊断日志里，带毫秒）与日志里首次出现该轮 `turn/end` 的墙钟，差多少。
//
// 只读两个文件，不写、不碰库。跑法：node <此文件>   （Ctrl-C 结束）
import fs from 'node:fs'

const SESS = process.env.PROBE_SESS || 'D:\\DSH-data\\dsh\\data\\sessions\\--D-~7EDF~4E00~63A7~5236~53F0--\\session-89894350-5954-401a-a067-515196ecdef7\\session.v4.jsonl.zstd'
const DIAG = 'D:\\DSH-data\\dsh\\data\\console-host\\reminder-diag.jsonl'

const mod = await import('file:///D:/统一控制台/backend/memory/service/lib/emotion2/session.mjs')

let lastMtime = 0
const closedSeen = new Map()   // turn -> { visibleAt, eventTime }
const stopSeen = new Map()     // turn -> { at, t }
let diagOffset = 0
try { diagOffset = fs.statSync(DIAG).size } catch { /* 没有诊断文件就从 0 读 */ }

console.log('PROBE START', new Date().toISOString())

const readDiag = () => {
  try {
    const st = fs.statSync(DIAG)
    if (st.size <= diagOffset) return
    const fd = fs.openSync(DIAG, 'r')
    const len = st.size - diagOffset
    const buf = Buffer.alloc(len)
    fs.readSync(fd, buf, 0, len, diagOffset)
    fs.closeSync(fd)
    diagOffset = st.size
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line.trim()) continue
      let j; try { j = JSON.parse(line) } catch { continue }
      if (j.tag !== 'turn_stop' || !Number.isFinite(j.turn)) continue
      if (!stopSeen.has(j.turn)) stopSeen.set(j.turn, { at: j.t, wall: new Date(j.t).toISOString() })
    }
  } catch { /* 文件正被写 */ }
}

const readSess = () => {
  try {
    const st = fs.statSync(SESS)
    if (st.mtimeMs === lastMtime) return
    lastMtime = st.mtimeMs
    const rounds = mod.roundsOf(mod.readZstdLines(SESS))
    for (const r of rounds.values()) {
      if (r.lastTime <= 0 || closedSeen.has(r.turn)) continue
      closedSeen.set(r.turn, { visibleAt: Date.now(), eventTime: r.lastTime })
      const stop = stopSeen.get(r.turn)
      const lagFromStop = stop ? (Date.now() - stop.at) : null
      console.log(
        'CLOSED turn=' + r.turn,
        'turnEndTime=' + new Date(r.lastTime).toISOString(),
        'visibleAt=' + new Date().toISOString(),
        stop ? ('stopAt=' + stop.wall + ' lagAfterStopMs=' + lagFromStop) : 'stopAt=(未见)',
        'steps=' + r.steps, 'chars=' + r.reasoningChars,
      )
    }
  } catch { /* 文件正被写 */ }
}

readDiag(); readSess()
setInterval(() => { readDiag(); readSess() }, 120)
setTimeout(() => { console.log('PROBE END'); process.exit(0) }, 3 * 3600 * 1000)
