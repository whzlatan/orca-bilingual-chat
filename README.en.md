# Bilingual Agent Chat (`bilingual-chat`) — Orca Plugin

**[简体中文](./README.md) | English**

**Bilingual Agent Chat (`bilingual-chat`)** is a sidebar plugin for **Orca IDE Native Chat** (defaulting to Alibaba Cloud Bailian / DashScope **Qwen-MT** via its OpenAI-compatible API). It lets you read and write in your native language inside Orca's right sidebar while keeping coding agents (Claude Code, Codex, Antigravity, etc.) in a **100% English prompt context**.

---

## Key Capabilities

- **Source-Language Isolation for Coding Models**: Write in your native language (Simplified/Traditional Chinese, Japanese, Korean, French, German, Spanish, Russian) in the sidebar and press **Translate & Send** (`Ctrl+Enter` / `Cmd+Enter`). The worker translates prose to English before sending it to Orca Native Chat, aborting immediately if translation fails, times out, or returns empty output.
- **Byte-for-Byte Code-Block Preservation**: Fenced Markdown code blocks (```` ```...``` ````) are masked locally before calling the translation API and restored verbatim afterward so syntax, indentation, CLI flags, and file paths are never mangled (strings or comments inside fenced code blocks remain unchanged).
- **Continuous Background Monitoring, Switch-Back Auto-Translation & Deduplication**: Continues monitoring active sessions in the background when you switch tabs or workspaces without hijacking focus; automatically and idempotently back-translates completed replies on tab switch-back, visibility restore, or remount without duplicate translation requests; uses a bounded sequence-overlap cursor (`syncCursor`) across `--limit` sliding windows while still translating identical short replies in later turns.
- **Lossless `>256 KiB` Sharded History, Retry Reuse & Streamed Viewing**: Shards oversized single bilingual messages, per-session overflow pages, and multi-session indexes strictly within Orca's `262,144`-byte (`256 KiB`) `storage.set` UTF-8 JSON cap (preserving `v0.1.0` histories), reuses already-translated chunks across transient retries, and streams/segments long messages safely within Orca's `256 KiB` push, `1 MiB` request, and `512 KiB` component-tree limits.
- **Fail-Closed Cross-Agent Prompt Guard**: Registers `agent.prompt.before` with `onError: "deny"` so non-ASCII orchestration prompts are translated to English or blocked on missing credentials, errors, or timeouts.

---

## Installation & Upgrade

Requires **Orca `>= 1.4.259`** with plugins enabled under `Settings → Plugins`. Releases: <https://github.com/whzlatan/orca-bilingual-chat/releases>

```bash
# 1. Inspect requested grants and obtain the approval fingerprint for v0.1.1 (exits with code 3)
orca plugin install whzlatan/orca-bilingual-chat@v0.1.1 --json

# 2. Approve and install/upgrade using the fingerprint printed by Orca (existing histories & secrets stay intact)
orca plugin install whzlatan/orca-bilingual-chat@v0.1.1 --approve <fingerprint> --json
```

Installed plugin key: `whzlatan.bilingual-chat` (`local.bilingual-chat` when loaded via `orca plugin dev load`).

---

## Configuration & Usage

1. **Open the Sidebar Panel** (4 built-in entry points work immediately after installation):
   - **Keyboard Shortcut**: `Ctrl+Shift+Y` (`Cmd+Shift+Y` on macOS)
   - **Right Sidebar Activity Bar**: Globe icon **双语对话 (Bilingual Chat)**
   - **Status Bar**: **`中⇄EN`** item in the bottom status bar
   - **Command Palette**: **`双语对话：打开侧边栏 (Open Bilingual Chat)`**
2. **Configure Translation API Credentials** (**翻译设置 / Settings** tab):
   - **Standard DashScope API Key**: Keep Base URL `https://dashscope.aliyuncs.com/compatible-mode/v1`, paste your `sk-...` key, click **保存设置 (Save)**, and optionally click **测试翻译 API (Test API)**.
   - **Workspace Endpoint / Explicit CSV Import**: Set a custom OpenAI-compatible `Base URL`, or enter a local CSV path and explicitly click **从 CSV 导入密钥 (Import from CSV)** (`csvKeyPath` defaults to `""` and is never auto-read at startup).
   - **Clear Saved Key**: Click **清除已存密钥 (Clear Saved Key)** anytime to delete the key from `orca.secrets` and worker memory.
3. **Daily Workflow**: Select an existing tab or start a new Native Chat session, enter your request in your source language, and press `Ctrl+Enter`. Drafts are isolated per session, and switching sessions while a send is in-flight will not steal focus when it completes.

---

## Data Handling & Privacy Disclosure

- **External Translation Provider Requests**: When translating, the plugin worker sends HTTPS `POST` requests with `Authorization: Bearer <API Key>` to `${baseUrl}/chat/completions` (default `https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions`) carrying **prose with fenced Markdown code blocks masked out locally** (your submitted sidebar prose, completed English agent replies being translated back, non-ASCII cross-agent orchestration prompts when the hook is enabled, and the built-in test sentence when testing the API). This prose is processed by your configured translation provider; the plugin makes **no** other outbound network connections and collects **no** telemetry.
- **Coding Agent Delivery**: Only translated English prose (plus locally restored fenced code blocks) is delivered to Orca Native Chat via local `orca` CLI using a short-lived prompt file inside a private `0700`/`0600` temp directory cleaned up in `finally`.
- **Secrets & Local History**: API keys are stored encrypted via `orca.secrets` (`secrets:own`) backed by the OS keyring; if no OS keyring is available (`secrets.protection === "unavailable"`), keys are held in Worker memory for the current session only with an explicit warning and never written in plaintext to disk settings. Bilingual conversation history and drafts live locally in `orca.storage` / workspace state until deleted, and logs/errors redact `Bearer` tokens, `sk-*` keys, and secret fields.

---

## Verified Scope & Host Limitations

- **Verified Scope**: Verified on Windows with Orca `1.4.278` / `1.4.280` using `orca plugin validate`, `orca plugin check` (3 offline scenarios, 0 issues, 0 warnings), `orca plugin release-entry`, and `orca plugin test` (15/15 automated worker and panel tests with local stand-ins/synthetic fixtures, including strict `262,144`-byte storage/IPC caps, background tab completion, and retry chunk reuse). Live online Qwen-MT rate-limit behavior and native macOS/Linux desktop runs were not part of this offline test pass.
- **Host Limitations (Orca `<= 1.4.280`)**:
  1. **`/bilingual` Slash Skill**: `contributes.skills` is reserved in Orca's manifest v2 spec and is not auto-installed with plugins. Use the 4 built-in entry points above, or optionally create `~/.agents/skills/bilingual/SKILL.md` to resolve `.bilingual-chat` via `orca plugin list --environment local --json` and run `orca plugin open <pluginKey> --panel bilingual-chat --environment local --json`.
  2. **2-Second Hook Timeout (`agent.prompt.before`)**: Orca enforces a hard **2 s** deadline on `*.before` hooks. Because this plugin configures `"onError": "deny"`, cross-agent non-English prompts whose translation exceeds ~1.75–2.0 s are blocked rather than passed untranslated.
  3. **Manual Native Input**: Messages typed directly by a person into Orca's native left-hand chat input bypass `agent.prompt.before`; always use the Bilingual Sidebar to keep the model context strictly English.
  4. **Temp File Permissions**: POSIX `0700`/`0600` bits apply on macOS/Linux; Windows relies on per-user `%LOCALAPPDATA%\Temp` NTFS ACLs plus immediate `finally` cleanup.

---

## Verification Commands

```bash
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
orca plugin inspect . --json
```
