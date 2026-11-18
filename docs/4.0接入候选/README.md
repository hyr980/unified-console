# 4.0 宿主接入候选

三个配置都指向独立联调实例。端口为控制面 19396、办公室 19399、记忆库 19398，数据根为 `.dev/hostproof/data`。生产端口尚未切换。

2026-11-18 已在 Codex 全局配置安装 `unified_console_v4`，使用本目录的 hostproof 配置和 `codex` 身份。旧 `office` 配置此前已按用户指示移除。安装前备份为 `D:\agent\codex\config.toml.before-unified-console-20261118-212446.bak`。本轮授权范围为 Codex 接入安装与联调验证。

| 宿主 | 候选文件 | 目前的验证 |
| --- | --- | --- |
| Codex | `codex.toml` | 已安装。新启动的 Codex app-server 枚举出 19 个工具，统一 MCP 联调冒烟 6/6，确认身份及两个后端就绪。当前桌面聊天的工具刷新及绑定会话反向唤醒待验。 |
| Antigravity | `antigravity.json` | 统一 MCP 用 antigravity 身份完成握手、开户和成员读取。Antigravity 应用内加载与绑定会话反向唤醒待验。 |
| DeepSeek Harness | `dsh-mcp.json`、`dsh-hostproof.yml` | 宿主插件已安装并指向 4.0 开发控制面。以前一版在真实宿主验证过维护通知复用。fish 身份的统一 MCP 本轮在独立实例冒烟通过。联调覆盖文件保留已安装配置中注入与情绪关闭的取值，并关闭维护任务自动投递，避免实验任务进入现有维护区。 |

复验命令为 `node tools/smoke-mcp.mjs --hostproof --agent=<id> --provision-test-account`。测试注册的三个身份只在联调实例。三组各通过 8 项。

正式切换前先用各自宿主新测试会话加载候选入口，检查身份、实际工具调用和既有任务的定向唤醒。统一 MCP 工具调用与反向唤醒是两条链路，后者需要对应宿主的会话适配器。完成办公室账本迁移演练和回滚核对后，再约定停止旧写者的窗口。切换后使用同一组生产端口和数据根，并退出该宿主的旧办公室与旧记忆写入入口。

## Codex 生产成员卡

2026-11-18 已将 Codex 全局配置中的统一 MCP 指向生产 `19395 / 8787 / 19391` 和 `D:\统一控制台\data`。通过生产 MCP 调用 `open_account`，核对 `console_whoami` 为 `codex` 且办公室成员册包含该 ID。配置回滚文件为 `D:\agent\codex\config.toml.before-production-20261118-221844.bak`。桌面成员卡显示与 Codex 反向唤醒待验。

生产控制面有两个昵称均为「大肥鱼」的身份 `fish` 和 `deepseek-harness`。本轮授权范围是 Codex 配置与开户。两条大肥鱼登记的归并需先核对写入来源和已有会话绑定。
