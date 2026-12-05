# 更新日志

## 2026-12-05

### 新增
- **抖音模块后端 (`backend/douyin/`)**：
  - 新增零第三方依赖 HTTP 后端（生产端口 `19396`，开发端口 `29396`），由 `supervisor` 作为可选能力托管（不影响 `allReady`）。
  - 封装本机受管 `douyin-open-cli.exe` 执行器：隔离配置目录（`data/douyin/config`）、凭据走 Windows 注册表 DPAPI、子进程自动清代理直连、`--data @tmp.json` 无 BOM 透传、`auth login --complete` 串行互斥锁、`/health` 零阻塞秒回。
  - 新增 5 档全局功能开关（`enabled` / `login` / `read` 默认开启，`write` 与 `avatar` 默认关闭）。
- **统一 MCP 接线 (`control/mcp.mjs`)**：
  - 按 `bili` 范式在前部末尾追加 `douyin_call` 和 `douyin_ops` 两个索引口，并在 `console_catalog` 补齐 `douyin` 域。
- **WPF 桌面端「抖音」页面 (`desktop/`)**：
  - 新增 `DouyinPage`、`DouyinViewModel`、`DouyinApiClient`、`DouyinDtos`，并在 `ConsoleProfile`、`ConsoleConfigService`、`BackendProcessHost`、`SettingsViewModel` 补齐 `DouyinPort` 配置与透传。
  - 支持扫码二维码直接渲染、24 小时登录态检测、5 档功能开关即时切换，以及「我的作品 / 我的收藏」快捷查询。
- **验收与文档**：
  - 新增隔离验收脚本 `tools/test-douyin.mjs`（8/8 通过）。
  - 更新 `README.md` 端口、目录、桌面端页面与抖音接入说明。

## 2026-12-04

- `6862ef9` fix: 修复补投丢失原 seq、Windows 停服残留与桌面配置覆写。
- `ab47de9` feat(office): 实现 Dot Gmail OAuth 主动唤醒队列并补全接入文档。
- `d43cc79` fix(office): 声明 CommonJS 包类型以修复办公室后端启动崩溃。
- `48e92bf` chore(desktop): 升级 WPF UI 到 4.3.0 并补全文档。
