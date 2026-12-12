# Bilingual Agent Chat — Orca Plugin

**[简体中文](./README.md) | English**

A bilingual sidebar plugin for **Orca IDE Native Chat**. Read and write in your native language while keeping coding agents (Claude Code, Codex, Antigravity, etc.) in a **100% English prompt context**.

## Features

- **Source-Language Isolation**: Type in your native language (Chinese, Japanese, Korean, French, German, Spanish, Russian, etc.) in the sidebar and translate to English before sending to Native Chat. Delivery aborts if translation fails or times out.
- **Code-Block Preservation**: Fenced Markdown code blocks (```` ```...``` ````) are masked locally before translation and restored verbatim afterward.
- **Background Sync & Local History**: Continuously monitors active sessions across tabs/workspaces, automatically translates completed replies, and stores bilingual histories and per-session drafts locally.
- **Cloud & Local Backends**: Supports Alibaba Cloud Bailian (**Qwen-MT**) by default, as well as local `llama.cpp` + Tencent **Hy-MT3** (no API key required; data stays on your machine).
- **Cross-Agent Prompt Guard**: Automatically translates non-ASCII cross-agent orchestration prompts to English and fails closed on translation errors or timeouts.

## Installation

Requires **Orca `>= 1.4.291`** with plugins enabled in `Settings → Plugins`. Releases: <https://github.com/whzlatan/orca-bilingual-chat/releases>

```bash
# 1. Request installation (displays required permissions and an approval fingerprint)
orca plugin install whzlatan/orca-bilingual-chat

# 2. Approve and complete installation with the printed fingerprint
orca plugin install whzlatan/orca-bilingual-chat --approve <fingerprint>
```

## Configuration & Usage

1. **Open the Sidebar**:
   - Shortcut: `Ctrl+Shift+Y` (`Cmd+Shift+Y` on macOS)
   - Globe icon in the right activity bar, **`中⇄EN`** in the status bar, or **`Open Bilingual Chat`** from the Command Palette
2. **Configure Translation** (in the **Settings** tab):
   - **Cloud (Alibaba Cloud Bailian / Qwen-MT)**: Keep the default Base URL, enter your `sk-...` API key, and save. Custom OpenAI-compatible endpoints and explicit local CSV key import are also supported.
   - **Local (Tencent Hy-MT3, no API key)**: Run [`tencent/Hy-MT3-1.8B-GGUF`](https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF) with [llama.cpp](https://github.com/ggml-org/llama.cpp/releases) `llama-server` (see `scripts/hy-mt3/start-hy-mt3.cmd`; `start-hy-mt3-hidden.vbs` supports hidden startup), then select **hy-mt3 (local)** in Settings.
3. **Chat**: Pick an existing session or start a new Native Chat session, write in your native language, and press `Ctrl+Enter` / `Cmd+Enter` to translate and send.

## Privacy

- When using a cloud endpoint, only prose with fenced code blocks masked out is sent to your configured translation provider, with no third-party telemetry. When using local Hy-MT3, all text stays on your machine.
- API keys are stored encrypted via the OS keyring, and conversation histories and drafts remain strictly local and can be cleared anytime.
