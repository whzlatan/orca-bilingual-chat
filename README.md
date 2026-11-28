# 双语 Agent 助手 (Bilingual Agent Chat) — Orca Plugin

**[简体中文](#中文说明) | [English](#english-documentation) ([Standalone English File](./README.en.md))**

---

<a id="中文说明"></a>

## 中文说明

**双语 Agent 助手 (`bilingual-chat`)** 是一款专为 **Orca IDE 原生 Chat** 设计的双语协作侧边栏插件（默认对接阿里云百炼 **Qwen-MT** OpenAI 兼容翻译接口）。它帮助开发者使用母语读写交互，同时保持左侧编码智能体（Claude Code、Codex、Antigravity 等）处于 **100% 纯英文提示词上下文**。

### 核心功能

- **编码模型侧源语言隔离**：在右侧边栏输入母语（中文、日文、韩文、法文、德文、西文、俄文等），点击 **翻译并发送**（或按 `Ctrl+Enter` / `Cmd+Enter`），插件 Worker 先调用配置的翻译服务将自然语言译为英文，再投递至 Orca 原生 Chat。若翻译请求失败、超时或返回空内容，发送立即中止，避免将未翻译的母语直接发给编码模型。
- **代码块原样保护**：自动提取并遮罩 Markdown 围栏代码块（```` ```...``` ````），代码块本身不送入机器翻译，翻译完成后字节级原样还原，避免破坏代码缩进、命令参数与标识符。（注：代码块内部的字符串或注释按原样保留。）
- **模型英文回复持续监听、切回自动补译与滑窗去重**：活动会话在切换标签页或工作区后仍保持后台持续监听，不抢占当前标签焦点；当后台会话完成或切回标签页、恢复面板可见、重挂载面板时自动幂等补译且不重复调用翻译接口；采用回合边界与有界序列重叠游标（`syncCursor`），既防止 `--limit` 滑窗在长工具链中重复回译旧消息，也确保后续轮次出现相同短英文回复时不遗漏。
- **超 256 KiB 历史无损分块与按需完整呈现**：严格适配 Orca 宿主 `storage.set` 单值 `262,144` 字节（`256 KiB`）UTF-8 JSON 上限，对单条超大中英消息、会话溢出页及多会话持久化索引做分层无损分片（无缝兼容 `v0.1.0` 已存历史），并在暂时落盘/网络重试期间复用已译分块避免重复请求；支持按页加载更早历史及超长单条消息流式拉取与分段浏览。
- **跨 Agent 调度失败关闭拦截**：注册 `agent.prompt.before` 钩子（`onError: "deny"`），自动将含非 ASCII 语言字符的跨 Agent Orchestration 提示词译为英文；若未配置密钥、翻译报错或超时则拒绝放行。

### 安装与更新方法

要求 **Orca `>= 1.4.259`**，且已在 `Settings → Plugins` 开启插件系统。正式发布页：<https://github.com/whzlatan/orca-bilingual-chat/releases>

```bash
# 1. 从 GitHub 仓库指定版本标签安装或升级至 v0.1.1（首次或升级新版本会退出码 3 并展示权限列表与审批指纹）
orca plugin install whzlatan/orca-bilingual-chat@v0.1.1 --json

# 2. 核对终端输出的权限说明后，附带 Orca 给出的 --approve <fingerprint> 完成授权安装（原有本地历史与加密密钥自动保留）
orca plugin install whzlatan/orca-bilingual-chat@v0.1.1 --approve <fingerprint> --json
```

安装完成后插件正式键名为 `whzlatan.bilingual-chat`（本地开发目录 `orca plugin dev load` 加载时为 `local.bilingual-chat`）。

### 配置与使用

1. **打开侧边栏面板**（安装并批准后以下 4 种入口开箱即用，自动适配正式安装键与本地开发键）：
   - **快捷键**：`Ctrl+Shift+Y`（macOS 为 `Cmd+Shift+Y`）
   - **右侧边栏活动栏**：点击地球图标 **双语对话 (Bilingual Chat)**
   - **底部状态栏**：点击右下角 **`中⇄EN`** 状态项
   - **命令面板**：运行 **`双语对话：打开侧边栏 (Open Bilingual Chat)`**
2. **配置翻译服务凭据**（切换至面板内 **翻译设置** 标签页）：
   - **通用百炼 API Key**：保持默认 Base URL `https://dashscope.aliyuncs.com/compatible-mode/v1`，粘贴 `sk-...` 密钥并点击 **保存设置**，可点击 **测试翻译 API** 验证连通性。
   - **百炼业务空间专属端点 / CSV 显式导入**：填写专属 OpenAI 兼容 `Base URL` 并保存密钥；或填写本地 CSV 文件路径后**显式点击“从 CSV 导入密钥”**（默认路径为空，插件启动时绝不会自动扫描或读取本地磁盘 CSV 文件）。
   - **清除密钥**：随时点击 **清除已存密钥** 从 `orca.secrets` 及内存中移除凭据。
3. **日常对话**：在 **对话** 标签页选择“新建纯英文原生 Chat 会话”或切换已有标签页，输入母语后按 `Ctrl+Enter` 发送；各会话未发送草稿彼此独立，发送挂起期间切换会话不会抢夺当前焦点。

### 数据处理与隐私说明

- **发送给翻译供应商的数据（外部网络传输披露）**：启用并使用本插件时，插件后台 Worker 会通过 HTTPS 向你配置的翻译接口（默认阿里云百炼 `https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions`）发送 `Authorization: Bearer <API Key>` 请求头，以及**遮罩围栏代码块（```` ```...``` ````）之后的自然语言文本**——包括你在侧边栏提交的母语文本、从 `orca agent read` 读取的待回译英文回复、启用跨 Agent 钩子时含非英文字符的调度提示词，以及点击“测试翻译 API”时的内置示例句。上述内容受你所选翻译服务商的数据处理条款约束；插件不包含任何其他第三方遥测、统计或上传逻辑。
- **发送给编码智能体的数据**：通过本机 `orca` CLI（在系统临时目录创建 `0700` 目录与 `0600` 临时文件并在调用结束后立即删除）仅向目标原生 Chat 会话投递翻译后的英文文本及本地还原的代码块。
- **本地凭据与历史存储**：API Key 通过 `orca.secrets`（`secrets:own`）加密保存在操作系统密钥环；若当前桌面环境缺少系统密钥环（`secrets.protection === "unavailable"`），密钥仅暂存于当次 Worker 进程内存中并提示用户，绝不明文写入 `orca.settings` 或 `orca.storage`。双语对话历史与会话草稿仅保存在本机插件私有存储（`orca.storage` / 工作区面板状态），可在 **历史记录** 页随时单条清理；错误消息与插件日志会对 `Bearer`、`sk-*` 及密钥字段做脱敏截断。

### 已验证范围与宿主限制

- **已验证范围**：已在 Windows + Orca `1.4.278` / `1.4.280` 宿主工具链下完成 `orca plugin validate`、`orca plugin check`（3 套离线场景 0 错误 0 告警）、`orca plugin release-entry` 及 `orca plugin test`（15/15 单元与组件回归用例：覆盖代码块字节级保留、多轮同文与 `--limit 100` 滑窗去重、切走会话持续后台监听与切回幂等自动补译、并发回译/发送/删除防复活、严格 `262,144` 字节单值限额下单条超大消息与多会话索引无损分片及重试分块复用、超长消息流式补齐与分段呈现、跨 Agent 钩子失败关闭、非 `local` 安装键解析、显式 CSV 导入、密钥清除/无密钥环降级与临时文件清理）。真实线上 Qwen-MT 限流边界及 macOS / Linux 桌面宿主尚未在本次自动化套件中作端到端实机联调。
- **已知宿主限制（Orca `<= 1.4.280`）**：
  1. **`/bilingual` 斜杠命令需手动可选配置**：当前 Orca 清单规范将 `contributes.skills` 列为保留字段，独立安装插件包不会自动向 `~/.agents/skills/` 注入 `/bilingual` 技能。如需使用 `/bilingual`，可手动创建 `~/.agents/skills/bilingual/SKILL.md`，通过 `orca plugin list --environment local --json` 查找 `.bilingual-chat` 插件键并执行 `orca plugin open <pluginKey> --panel bilingual-chat --environment local --json`。
  2. **`agent.prompt.before` 2 秒宿主硬超时**：Orca 对所有 `*.before` 钩子强制施加 **2 秒超时上限**。本插件设为 `"onError": "deny"`（失败关闭），若跨 Agent 中文调度文本过长导致翻译耗时超过约 1.75–2.0 秒，宿主会拦截该次投递以防泄露源语言；建议精简跨 Agent 提示词或重试。
  3. **左侧原生输入框直发不触发钩子**：按 Orca 宿主规范，用户在左侧原生 Chat 输入框亲手键入并提交的内容不经过 `agent.prompt.before`；如需维持纯英文上下文，请始终通过右侧双语侧边栏输入发送。
  4. **临时文件权限平台差异**：macOS / Linux 下强制生效 POSIX `0700` / `0600` 权限位；Windows 下依赖用户专属 `%LOCALAPPDATA%\Temp` 目录的 NTFS 用户级 ACL 隔离并在 `finally` 块即时销毁。

---

<a id="english-documentation"></a>

## English Documentation

**Bilingual Agent Chat (`bilingual-chat`)** is a sidebar plugin for **Orca IDE Native Chat** (defaulting to Alibaba Cloud Bailian / DashScope **Qwen-MT** via its OpenAI-compatible endpoint). It lets you read and write in your preferred native language in the right sidebar while keeping coding agents (Claude Code, Codex, Antigravity, etc.) in a **100% English prompt context**.

### Features

- **Source-Language Isolation for Coding Agents**: Type in your native language (Simplified/Traditional Chinese, Japanese, Korean, French, German, Spanish, Russian) in the sidebar and press **Translate & Send** (`Ctrl+Enter` / `Cmd+Enter`). The plugin worker translates prose to English before delivering it to Orca Native Chat, and aborts immediately if translation fails, times out, or returns empty text.
- **Lossless Fenced Code-Block Protection**: Fenced Markdown code blocks (```` ```...``` ````) are masked locally as placeholders before translation and restored byte-for-byte afterward so syntax, indentation, paths, and flags remain untouched (strings/comments inside fenced code blocks stay as written).
- **Continuous Background Monitoring, Switch-Back Auto-Translation & Deduplication**: Keeps active sessions continuously monitored even after you switch to another tab or workspace without hijacking focus; automatically and idempotently translates completed replies when switching back, restoring panel visibility, or remounting without duplicate API calls; uses a bounded sequence-overlap cursor (`syncCursor`) that prevents duplicate translations when `--limit` windows slide while preserving identical short replies in later turns.
- **Lossless `>256 KiB` Sharded History, Retry Reuse & Streamed Viewing**: Shards oversized single bilingual messages, per-session overflow pages, and multi-session indexes strictly within Orca's `262,144`-byte (`256 KiB`) `storage.set` UTF-8 JSON limit (backward-compatible with `v0.1.0` histories), reuses already-translated chunks across transient retries, and streams/segments arbitrarily long messages within Orca's `256 KiB` push, `1 MiB` request, and `512 KiB` component-tree limits.
- **Fail-Closed Cross-Agent Prompt Guard**: Hooks `agent.prompt.before` with `onError: "deny"` to translate non-ASCII orchestration prompts into English and block delivery on missing keys, errors, or timeouts.

### Installation & Upgrade

Requires **Orca `>= 1.4.259`** with plugins enabled in `Settings → Plugins`. Releases: <https://github.com/whzlatan/orca-bilingual-chat/releases>

```bash
# 1. Request installation or upgrade to the v0.1.1 release tag (exits with code 3 to display requested grants and fingerprint)
orca plugin install whzlatan/orca-bilingual-chat@v0.1.1 --json

# 2. Review the permissions printed by Orca, then re-run with the provided --approve <fingerprint> (existing histories & secrets are preserved)
orca plugin install whzlatan/orca-bilingual-chat@v0.1.1 --approve <fingerprint> --json
```

When installed from GitHub, the plugin identity is `whzlatan.bilingual-chat` (`local.bilingual-chat` when loaded from a local development folder).

### Configuration & Usage

1. **Open the Sidebar Panel** (all 4 built-in entry points work out of the box for both `whzlatan.bilingual-chat` and `local.bilingual-chat`):
   - **Shortcut**: `Ctrl+Shift+Y` (`Cmd+Shift+Y` on macOS)
   - **Right Sidebar Activity Bar**: Click the globe icon **双语对话 (Bilingual Chat)**
   - **Status Bar**: Click **`中⇄EN`** in the bottom status bar
   - **Command Palette**: Run **`双语对话：打开侧边栏 (Open Bilingual Chat)`**
2. **Configure Translation Credentials** (in the **翻译设置 / Settings** tab):
   - **Standard DashScope Key**: Keep default Base URL `https://dashscope.aliyuncs.com/compatible-mode/v1`, paste your `sk-...` API key, click **保存设置 (Save)**, and optionally click **测试翻译 API (Test API)**.
   - **Workspace Endpoint / Explicit CSV Import**: Enter a custom OpenAI-compatible `Base URL`, or specify a local CSV file path and explicitly click **从 CSV 导入密钥 (Import from CSV)** (`csvKeyPath` defaults to empty `""`; the plugin never scans or reads local CSV files automatically at startup).
   - **Clear Saved Key**: Click **清除已存密钥 (Clear Saved Key)** at any time to delete the key from `orca.secrets` and memory.
3. **Chatting**: Pick an active tab or start a new Native Chat session, write in your source language, and press `Ctrl+Enter`. Unsent drafts are isolated per session, and switching tabs while a message is sending will not hijack focus when the background request completes.

### Data Handling & Privacy Disclosure

- **Data Sent to Your Configured Translation Provider**: During active use, the plugin worker sends HTTPS `POST` requests with `Authorization: Bearer <API Key>` to `${baseUrl}/chat/completions` (default `https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions`) containing **prose with fenced Markdown code blocks masked out locally** — specifically: sidebar messages you submit, completed English agent replies being translated back, non-ASCII cross-agent prompts intercepted by `agent.prompt.before` (when enabled), and the static test sentence when testing connectivity. That prose is processed by your configured translation provider under its terms; the plugin performs **no** other external network calls, analytics, or telemetry.
- **Data Sent to Coding Agents**: Only translated English prose (with locally restored fenced code blocks) is passed to Orca Native Chat via local `orca` CLI using a temporary file inside a private `0700`/`0600` temp directory that is removed immediately in `finally`.
- **Local Secret & History Storage**: API keys are encrypted at rest via `orca.secrets` (`secrets:own`) when an OS keyring is available (`secrets.protection === "os-keyring"`); if unavailable, keys live only in Worker memory for the current session with an explicit UI warning and are never written in plaintext to `orca.settings` or `orca.storage`. Bilingual histories and drafts remain in local `orca.storage` / workspace state until deleted by the user, and logs/errors redact `Bearer` tokens, `sk-*` keys, and secret fields.

### Verified Scope & Host Limitations

- **Verified Scope**: Verified on Windows with Orca `1.4.278` / `1.4.280` via `orca plugin validate`, `orca plugin check` (3 offline scenarios, 0 issues, 0 warnings), `orca plugin release-entry`, and `orca plugin test` (15/15 automated worker & component tests using local mocks/synthetic fixtures, including strict `262,144`-byte storage/IPC enforcement, multi-tab background completion, and retry chunk reuse). Live online Qwen-MT rate-limit behavior and native macOS/Linux desktop host runs were not executed in this offline test pass.
- **Host Limitations (Orca `<= 1.4.280`)**:
  1. **`/bilingual` Slash Skill Is Optional & External**: `contributes.skills` is currently reserved in Orca's manifest v2 specification, so `orca plugin install` cannot auto-install slash skills. Use the 4 built-in entry points above, or optionally add `~/.agents/skills/bilingual/SKILL.md` resolving `.bilingual-chat` from `orca plugin list --environment local --json` and calling `orca plugin open <pluginKey> --panel bilingual-chat --environment local --json`.
  2. **2-Second Hard Hook Deadline on `agent.prompt.before`**: Orca enforces a hard **2 s** timeout on `*.before` hooks. With `"onError": "deny"`, cross-agent non-English prompts whose translation takes longer than ~1.75–2.0 s fail closed (are blocked rather than passed untranslated).
  3. **Direct Native Chat Typing Bypasses Hooks**: Prompts typed manually into Orca's native left-hand chat input are never passed through `agent.prompt.before` by Orca; always send native-language prompts from the Bilingual Sidebar to maintain a pure-English model context.
  4. **Temp File Permission Semantics**: POSIX `0700`/`0600` mode bits apply on macOS/Linux; on Windows, isolation relies on per-user `%LOCALAPPDATA%\Temp` NTFS ACLs plus immediate `finally` deletion.

### Development & Verification Commands

```bash
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
orca plugin inspect . --json
```
