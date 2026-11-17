// 统一的环境解析：端口、数据根、各服务的落点。
//
// ⚠️ 为什么单独一个文件：4.0 起要同时存在「生产实例」和「开发实例」，
//    两边端口和数据目录都必须能一起改、且**只有一处正本**。
//    散在各个文件里写 `process.env.X || 8787`，改一次要搜五个地方，必然漏。
//
// 约定：
//   · 所有端口只绑 127.0.0.1（本机回环，不对外）。
//   · 数据根用 CONSOLE_DATA_ROOT 覆盖；不给就用仓库下 data/（已 gitignore）。
//   · 开发实例由 tools/dev.mjs 统一注入 CONSOLE_DATA_ROOT=…/.dev/data 与 OFFICE_PORT/MEM3_PORT。

import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
/** 仓库根 —— 所有相对路径都从它算，不写死盘符 */
export const REPO_ROOT = resolve(HERE, '..')

/** 数据根：一切可变数据（库、账本、日志、注册表）都在它下面 */
export const DATA_ROOT = process.env.CONSOLE_DATA_ROOT
  ? resolve(process.env.CONSOLE_DATA_ROOT)
  : join(REPO_ROOT, 'data')

/** 控制面（托管进程）本身的目录 */
export const CONTROL_DATA = join(DATA_ROOT, 'control')
/** 两个后端各自的数据目录 —— 宿主侧不碰，由后端独占 */
export const OFFICE_DATA = join(DATA_ROOT, 'office')
export const MEMORY_DATA = join(DATA_ROOT, 'memory')

export const PORTS = {
  /** 控制面：托管进程自己，也是单实例互斥的载体（见 supervisor/index.mjs） */
  control: Number(process.env.CONSOLE_PORT || 19395),
  /** 办公室后端 */
  office: Number(process.env.OFFICE_PORT || 8787),
  /** 记忆库后端 */
  memory: Number(process.env.MEM3_PORT || 19391),
}

export const HOST = '127.0.0.1'

/** 探测某个服务身份用：/health 回的 service 字段必须是它，否则算「打错靶子」 */
export const SERVICE_IDS = {
  office: 'office-bridge',
  memory: 'memory3',
}

/** 后端代码位置（相对仓库） */
export const BACKEND = {
  office: join(REPO_ROOT, 'backend', 'office', 'server.js'),
  memory: join(REPO_ROOT, 'backend', 'memory', 'service', 'index.mjs'),
}

/** 向量模型：记忆库要它才能建索引；开发实例复用生产模型目录，不复制 400MB */
export const MEMORY_MODEL = process.env.MEM3_MODEL
  || 'D:\\DSH-data\\记忆库3.0\\models\\bge-small-zh-v1.5'

export function baseUrl(service) {
  return `http://${HOST}:${PORTS[service]}`
}

/** 给后端进程用的环境变量（子进程继承 + 覆盖） */
export function backendEnv(service) {
  if (service === 'office') {
    return {
      OFFICE_DATA_DIR: OFFICE_DATA,
      OFFICE_PORT: String(PORTS.office),
    }
  }
  if (service === 'memory') {
    return {
      MEM3_DATA_DIR: MEMORY_DATA,
      MEM3_DB: join(MEMORY_DATA, 'mem.db'),
      MEM3_PORT: String(PORTS.memory),
      MEM3_HOST: HOST,
      // 这份实例不推 GitHub：云同步挂起来会后台打网络，开发/验收阶段是干扰
      MEM3_CLOUDSYNC_H: '0',
      MEM3_MODEL: MEMORY_MODEL,
    }
  }
  throw new Error(`未知服务：${service}`)
}
