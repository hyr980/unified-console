// 一次性资产生成：把 22 个情绪词投影到 VAD 三维，得到「词 → VAD 坐标」表。
//
// 为什么需要这步：bge 的 512 维向量是**语义**空间，不是情绪空间，
// 不能拿 3 维的 VAD 直接跟 512 维比余弦。
// 做法（SemAxis 那套，已在本机实测过有效）：
//   用朴素的正/负、高唤醒/低唤醒、强支配/弱支配种子词对造三个轴，
//   把每个情绪词投影上去 ⇒ 每个词得到一个 VAD 三元组。
// 之后「算出 VAD → 找最近的词」就是 3 维比距离，快且可解释。
import { embed, init } from '../embed.mjs'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { ROOT_DIR } from '../paths.mjs'

const LEXICON = [
  ['喜悦', 'joy'], ['兴奋', 'excitement'], ['欣慰', 'gratification'], ['自豪', 'pride'],
  ['感激', 'gratitude'], ['期待', 'anticipation'], ['满足', 'satisfaction'], ['踏实', 'contentment'],
  ['放松', 'relief'], ['安心', 'security'], ['愤怒', 'anger'], ['焦虑', 'anxiety'],
  ['挫败', 'frustration'], ['惊慌', 'panic'], ['沮丧', 'distress'], ['失望', 'disappointment'],
  ['懊悔', 'remorse'], ['愧疚', 'guilt'], ['疲惫', 'fatigue'], ['难过', 'sadness'],
  // ⚠️ 2026-11-02 实测补的：原词表在「轻度负面 + 低唤醒」这块是空的
  //    （v≈−0.4、a≈0 附近一个词都没有），导致「轻松搞砸」只能贴到「中性」。
  ['郁闷', 'gloomy'], ['失落', 'dejected'], ['不安', 'uneasy'],
  ['平静', 'calm'], ['中性', 'neutral'],
]

// 种子词：刻意用**非情绪词**（形容好坏的形容词），避免循环论证
// ⚠️ dominance 轴已弃用（2026-11-02 实测）：用「掌控/顺从」当种子时，
//    bge 给出的正面词 dominance 全是负的（喜悦 −0.48、欣慰 −0.76），
//    正交化后仍反 —— 说明 bge 的语义空间里「掌控」跟「喜悦」不同向，
//    这是模型的性质，不是调参能修的。强行修靠换种子词＝在拟合，不做。
// ⇒ dominance 改由「费劲度」直接定义（见 affect.mjs：费力但成了 = 掌握感强），
//    这本身有道理，也不依赖模型。
const SEEDS = {
  v_pos: ['优秀', '美好', '成功', '顺利', '舒服', '轻松'],
  v_neg: ['糟糕', '失败', '痛苦', '困难', '难受', '费劲'],
  a_hi:  ['激烈', '紧张', '刺激', '匆忙', '剧烈', '慌乱'],
  a_lo:  ['平静', '安静', '缓慢', '温和', '沉稳', '淡定'],
}

const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }
const norm = (a) => Math.sqrt(dot(a, a))
const mean = (arr) => {
  const d = new Float32Array(arr[0].length)
  for (const v of arr) for (let i = 0; i < d.length; i++) d[i] += v[i] / arr.length
  return d
}
const axisOf = (a, b) => {
  const m = mean(a), n = mean(b)
  const d = new Float32Array(m.length)
  for (let i = 0; i < d.length; i++) d[i] = m[i] - n[i]
  const nn = norm(d)
  for (let i = 0; i < d.length; i++) d[i] /= nn
  return d
}

export async function buildWordVad(outPath) {
  await init()
  const seedWords = Object.values(SEEDS).flat()
  const lexWords = LEXICON.map((x) => x[0])
  const all = await embed([...seedWords, ...lexWords])
  const seedVecs = all.slice(0, seedWords.length)
  const lexVecs = all.slice(seedWords.length)

  const s = (k) => seedVecs.slice(seedWords.indexOf(SEEDS[k][0]), seedWords.indexOf(SEEDS[k][0]) + SEEDS[k].length)

  // ⚠️ 三条轴必须正交，否则它们不携带独立信息。
  //    实测：不做正交时 dominance 与 valence 相关 0.75，导致「喜悦 d=−0.22」
  //    「欣慰 d=−0.64」——正向情绪反而显得弱势，这明显不对。
  //    做法：Gram-Schmidt。先定 valence，再让 arousal 减掉 valence 分量，
  //    最后让 dominance 减掉前两条的分量。
  const AX_V0 = axisOf(s('v_pos'), s('v_neg'))
  const AX_A0 = axisOf(s('a_hi'), s('a_lo'))

  const unit = (v) => {
    const n = norm(v) || 1
    const o = new Float32Array(v.length)
    for (let i = 0; i < v.length; i++) o[i] = v[i] / n
    return o
  }
  const subProj = (v, axis) => {
    const d = dot(v, axis)
    const o = new Float32Array(v.length)
    for (let i = 0; i < v.length; i++) o[i] = v[i] - d * axis[i]
    return o
  }

  const AX_V = unit(AX_V0)
  const AX_A = unit(subProj(AX_A0, AX_V))

  // ⚠️ 归一化必须用**种子词**定 ±1，不能用词表自身的极值。
  //    用极值时最极端的词必然被压到 ±1，中间位置全被扭曲 —— 实测出过
  //    「中性 valence=0.41」「欣慰 dominance=-0.24」这种明显错误。
  // ⚠️ 第二版还不行：种子轴本身带褒贬污染（「平静」是正面词、「强大/弱小」
  //    也是褒贬轴），算出来中性仍然 v=0.23、dominance 退化成第二条 valence 轴。
  // ⇒ 第三版：**原点用「中性」这个词本身**（它在情感空间里就是参照点，
  //    这是定义不是拟合），尺度用 正/负 种子均值差。这样中性必然落在 (0,0,0)。
  const projOf = (vec, axis) => dot(vec, axis)
  // ⚠️ LEXICON 的每项是 [中文, 英文] 数组，不是对象 —— 用 x[1] 取英文
  const neutralIdx = LEXICON.findIndex((x) => x[1] === 'neutral')
  if (neutralIdx < 0) throw new Error('词表里没有 neutral，原点定不了')

  const scaleOf = (axis, posKey, negKey, neutralVec) => {
    const center = projOf(neutralVec, axis)
    const posMean = s(posKey).map((v) => projOf(v, axis)).reduce((a, b) => a + b, 0) / SEEDS[posKey].length
    const negMean = s(negKey).map((v) => projOf(v, axis)).reduce((a, b) => a + b, 0) / SEEDS[negKey].length
    const scale = ((posMean - center) + (center - negMean)) / 2 || 1
    return { center, scale }
  }
  const neutralVec = lexVecs[neutralIdx]
  const SV = scaleOf(AX_V, 'v_pos', 'v_neg', neutralVec)
  const SA = scaleOf(AX_A, 'a_hi', 'a_lo', neutralVec)
  const norm1 = (proj, { center, scale }) => +((proj - center) / scale).toFixed(4)

  const raw = LEXICON.map(([zh, en], i) => {
    const v = lexVecs[i]
    return {
      zh, en,
      v: norm1(dot(v, AX_V), SV),
      a: norm1(dot(v, AX_A), SA),
    }
  })

  const out = { dim: 2, axes: ['valence', 'arousal'], source: 'bge-small-zh-v1.5 + SemAxis 种子投影', table: raw }
  fs.writeFileSync(outPath, JSON.stringify(out, null, 1))
  return out
}

// 直接跑：node lib/emotion2/wordvad.mjs
if (process.argv[1] && process.argv[1].endsWith('wordvad.mjs')) {
  const target = process.argv[2] || join(ROOT_DIR, 'models', 'emotion-word-vad.json')
  const r = await buildWordVad(target)
  console.log('写到', target)
  for (const w of r.table) console.log(`  ${w.zh.padEnd(4)}${w.en.padEnd(16)} v=${String(w.v).padStart(7)} a=${String(w.a).padStart(7)}`)
}
