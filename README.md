# 双语 Agent 助手 (Bilingual Agent Chat) — Orca Plugin

**简体中文 | [English](./README.en.md)**

专为 **Orca IDE 原生 Chat** 设计的双语协作侧边栏插件。你可以使用母语读写交互，同时保持编码智能体（Claude Code、Codex、Antigravity 等）处于 **100% 纯英文上下文**。

## 核心功能

- **源语言隔离**：在侧边栏输入母语（中、日、韩、法、德、西、俄等），自动译为英文后发送给原生 Chat；翻译失败或超时则中止发送，避免泄露母语。
- **代码块保护**：自动遮罩 Markdown 围栏代码块（```` ```...``` ````），代码块内容不经过翻译，发送与回译后原样还原。
- **后台监听与本地历史**：切换标签页或工作区后持续监听并自动回译模型回复，在本地持久化保存双语记录与各会话独立草稿。
- **云端 / 本地翻译**：默认支持阿里云百炼 **Qwen-MT**，也支持本地 `llama.cpp` + 腾讯 **Hy-MT3**（无需 API Key，文本不出本机）。
- **跨 Agent 提示词拦截**：自动将跨 Agent 调度中的非英文提示词译为英文，翻译失败时默认拒绝放行。

## 安装

需要 **Orca `>= 1.4.291`**，并在 `Settings → Plugins` 中开启插件系统。发布页：<https://github.com/whzlatan/orca-bilingual-chat/releases>

```bash
# 1. 请求安装（首次会提示权限并输出审批指纹）
orca plugin install whzlatan/orca-bilingual-chat

# 2. 确认权限后附带指纹完成安装
orca plugin install whzlatan/orca-bilingual-chat --approve <fingerprint>
```

## 配置与使用

1. **打开侧边栏**：
   - 快捷键：`Ctrl+Shift+Y`（macOS 为 `Cmd+Shift+Y`）
   - 右侧活动栏地球图标、底部状态栏 **`中⇄EN`**，或命令面板运行 **`Open Bilingual Chat`**
2. **配置翻译服务**（面板内 **翻译设置** 标签页）：
   - **云端（阿里云百炼 Qwen-MT）**：保持默认 Base URL，填写 `sk-...` API Key 并保存；也支持自定义 OpenAI 兼容端点，或手动指定本地 CSV 文件导入密钥。
   - **本地（腾讯 Hy-MT3，无需密钥）**：用 [llama.cpp](https://github.com/ggml-org/llama.cpp/releases) 的 `llama-server` 运行 [`tencent/Hy-MT3-1.8B-GGUF`](https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF)（参考 `scripts/hy-mt3/start-hy-mt3.cmd`，`start-hy-mt3-hidden.vbs` 可用于静默自启），在设置中选择 **hy-mt3（本地）** 即可自动切换到本地地址。
3. **开始对话**：选择已有会话或新建原生 Chat 会话，输入母语后按 `Ctrl+Enter` / `Cmd+Enter` 翻译并发送。

## 隐私说明

- 使用云端接口时，仅向你配置的翻译服务发送去除代码块后的自然语言文本，无任何第三方遥测；使用本地 Hy-MT3 时所有文本仅在本机处理。
- API Key 通过系统密钥环加密保存，双语对话历史与草稿仅存储在本地，可随时在面板中清除。
