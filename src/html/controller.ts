// All panel actions: loading, session switching, syncing, sending, Bot handoff, drafts, settings and worker
// posts. Talks to Orca only through `Bridge`, so it runs in Node tests with a fake bridge.
import type { PluginPanelEvents, PluginRequestOutput, PluginRequests } from 'orca'
import { stripUndefined, type ConversationRecord, type TranslatorConfigView } from '../protocol'
import {
  addId,
  batchDraftUpdates,
  errorText,
  isRateLimited,
  isUnknownMethod,
  mergeUpdatedWindow,
  prependEarlierPage,
  removeId,
  retryDelayMs,
  upsertSummary,
  type AppState,
  type Store,
  type TabId
} from './state'

// Mirrors LOCAL_HY_MT_* in translator.ts, which the panel can't import (it pulls in node:https).
export const LOCAL_HY_MT_BASE_URL = 'http://127.0.0.1:8090/v1'
export const LOCAL_HY_MT_MODEL = 'hy-mt3'
export const CLOUD_QWEN_MT_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1'

export type StateUpdatedPayload = PluginPanelEvents['bilingual.stateUpdated']

export type Prefs = { tab: TabId; autoFollow: boolean; newAgent: string }

export type Bridge = {
  request<K extends keyof PluginRequests>(
    name: K,
    input?: unknown,
    options?: { timeoutMs?: number }
  ): Promise<PluginRequestOutput<K>>
  onStateUpdated(handler: (payload: StateUpdatedPayload) => void): () => void
  onWorkspaceChanged(handler: () => void): () => void
  savePrefs(prefs: Prefs): void
}

const DRAFT_FLUSH_DEBOUNCE_MS = 500
/** Truncated messages up to this size are completed automatically; larger ones load on request. */
const AUTO_HYDRATE_MAX_CHARS = 200_000

export type Controller = ReturnType<typeof createController>

export function createController(store: Store, bridge: Bridge, options?: { draftDebounceMs?: number }) {
  const draftDebounceMs = options?.draftDebounceMs ?? DRAFT_FLUSH_DEBOUNCE_MS
  const inFlightAutoSync = new Set<string>()
  const autoHydrated = new Set<string>()
  const dirtyDrafts = new Map<string, string>()
  let draftTimer: ReturnType<typeof setTimeout> | null = null
  let flushing: Promise<void> | null = null
  let lastStateUpdatedAt = 0
  let disposed = false
  const disposers: (() => void)[] = []

  const s = () => store.get()
  const setBanner = (patch: Partial<AppState['banners']>) =>
    store.update((st) => ({ banners: { ...st.banners, ...patch } }))
  const clearBanners = (keepWarning = true) =>
    store.update((st) => ({ banners: { error: '', info: '', warning: keepWarning ? st.banners.warning : '' } }))

  /** `plugin.request` that waits out `rate_limited` refusals (`retryAfterMs`) instead of failing. */
  async function request<K extends keyof PluginRequests>(
    name: K,
    input?: unknown,
    opts?: { timeoutMs?: number }
  ): Promise<PluginRequestOutput<K>> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await bridge.request(name, input, opts)
      } catch (err) {
        if (!isRateLimited(err) || attempt >= 3 || disposed) throw err
        await new Promise((r) => setTimeout(r, retryDelayMs(err, attempt)))
      }
    }
  }

  function putConversation(conv: ConversationRecord, opts?: { summary?: boolean }): void {
    store.update((st) => ({
      conversations: {
        ...st.conversations,
        [conv.sessionId]: mergeUpdatedWindow(st.conversations[conv.sessionId], conv)
      },
      summaries: opts?.summary === false ? st.summaries : upsertSummary(st.summaries, conv)
    }))
  }

  function savePrefs(): void {
    const st = s()
    bridge.savePrefs({ tab: st.tab, autoFollow: st.autoFollow, newAgent: st.newAgent })
  }

  // ---- Drafts: kept in memory on every keystroke, flushed to the worker's cache off the typing path ----

  function setDraft(sid: string, value: string, opts?: { flushNow?: boolean; skipWorker?: boolean }): void {
    store.update((st) => {
      const drafts = { ...st.drafts }
      if (value) drafts[sid] = value
      else delete drafts[sid]
      return { drafts }
    })
    if (opts?.skipWorker) {
      dirtyDrafts.delete(sid)
      return
    }
    dirtyDrafts.set(sid, value)
    if (opts?.flushNow) void flushDrafts()
    else scheduleDraftFlush(draftDebounceMs)
  }

  function scheduleDraftFlush(delay: number): void {
    if (draftTimer) clearTimeout(draftTimer)
    draftTimer = setTimeout(() => {
      draftTimer = null
      void flushDrafts()
    }, delay)
  }

  async function flushDrafts(): Promise<void> {
    if (draftTimer) {
      clearTimeout(draftTimer)
      draftTimer = null
    }
    if (dirtyDrafts.size === 0 || disposed) return
    if (flushing) return flushing
    const entries = Array.from(dirtyDrafts.entries())
    dirtyDrafts.clear()
    flushing = (async () => {
      const batches = batchDraftUpdates(entries)
      for (let i = 0; i < batches.length; i++) {
        try {
          await request('bilingual.saveDrafts', { updates: batches[i] })
        } catch (err) {
          if (isUnknownMethod(err)) return
          // Put back what was not saved (unless typed over meanwhile) and retry later.
          for (const batch of batches.slice(i)) {
            for (const [sid, text] of Object.entries(batch)) {
              if (!dirtyDrafts.has(sid)) dirtyDrafts.set(sid, text)
            }
          }
          if (!disposed) scheduleDraftFlush(isRateLimited(err) ? retryDelayMs(err, 0) : 800)
          return
        }
      }
    })().finally(() => {
      flushing = null
      if (dirtyDrafts.size > 0 && !disposed && !draftTimer) scheduleDraftFlush(draftDebounceMs)
    })
    return flushing
  }

  // ---- Loading conversations and long messages ----

  async function hydrateMessage(sid: string, messageId: string, maxChunks = 8): Promise<void> {
    const key = `${sid}:${messageId}`
    if (sid === 'new' || s().hydrating.includes(key)) return
    store.update((st) => ({ hydrating: addId(st.hydrating, key) }))
    try {
      for (let step = 0; step < maxChunks; step++) {
        const msg = s().conversations[sid]?.messages.find((m) => m.id === messageId)
        if (!msg || !msg.sourceTruncated) break
        const offset = msg.loadedSourceChars ?? msg.sourceText.length
        const res = await request('bilingual.getMessageChunk', { sessionId: sid, messageId, offsetChars: offset })
        if (!res.found) break
        const conv = s().conversations[sid]
        if (!conv) break
        const messages = conv.messages.map((m) => {
          if (m.id !== messageId) return m
          const cur = m.loadedSourceChars ?? m.sourceText.length
          if (!m.sourceTruncated || cur !== offset) return m
          return stripUndefined({
            ...m,
            sourceText: m.sourceText + res.chunk,
            sourceTruncated: res.done ? undefined : true,
            loadedSourceChars: res.done ? undefined : res.nextOffsetChars,
            totalSourceChars: res.done ? undefined : res.totalChars
          })
        })
        store.update((st) => ({ conversations: { ...st.conversations, [sid]: { ...conv, messages } } }))
        if (res.done || res.nextOffsetChars <= offset) break
      }
    } catch (err) {
      setBanner({ error: errorText(err) })
    } finally {
      store.update((st) => ({ hydrating: removeId(st.hydrating, key) }))
    }
  }

  function autoHydrate(sid: string): void {
    const conv = s().conversations[sid]
    if (!conv) return
    for (const msg of conv.messages) {
      const key = `${sid}:${msg.id}`
      if (msg.sourceTruncated && !autoHydrated.has(key) && (msg.totalSourceChars ?? 0) <= AUTO_HYDRATE_MAX_CHARS) {
        autoHydrated.add(key)
        void hydrateMessage(sid, msg.id, 4)
      }
    }
  }

  async function ensureConversationLoaded(sid: string): Promise<void> {
    const st = s()
    if (sid === 'new' || st.conversations[sid] || st.loadingPage.includes(sid)) return
    if (!st.summaries.some((x) => x.sessionId === sid)) return
    store.update((x) => ({ loadingPage: addId(x.loadingPage, sid) }))
    try {
      const res = await request('bilingual.getConversationPage', { sessionId: sid })
      if (res.conversation) {
        putConversation(res.conversation, { summary: false })
        autoHydrate(sid)
      }
    } catch (err) {
      setBanner({ error: errorText(err) })
    } finally {
      store.update((x) => ({ loadingPage: removeId(x.loadingPage, sid) }))
    }
  }

  async function loadEarlier(sid: string): Promise<void> {
    const conv = s().conversations[sid]
    const before = conv?.windowStartIndex ?? 0
    if (!conv || before <= 0 || s().loadingPage.includes(sid)) return
    store.update((x) => ({ loadingPage: addId(x.loadingPage, sid) }))
    setBanner({ error: '' })
    try {
      const res = await request('bilingual.getConversationPage', { sessionId: sid, beforeIndex: before })
      if (res.conversation) {
        const latest = s().conversations[sid] ?? conv
        store.update((x) => ({
          conversations: { ...x.conversations, [sid]: prependEarlierPage(latest, res.conversation!) }
        }))
      }
    } catch (err) {
      setBanner({ error: errorText(err) })
    } finally {
      store.update((x) => ({ loadingPage: removeId(x.loadingPage, sid) }))
    }
  }

  // ---- Session switching and syncing ----

  /** Checks for unseen replies of `sid` without ever changing which session is selected. */
  function triggerAutoSync(sid: string): void {
    if (sid === 'new' || inFlightAutoSync.has(sid)) return
    inFlightAutoSync.add(sid)
    const env = s().sessions.find((x) => x.orcaSessionId === sid)?.environment
    void request('bilingual.syncSession', stripUndefined({ sessionId: sid, environment: env }))
      .then((res) => {
        if (res.conversation) {
          putConversation(res.conversation)
          if (s().selectedSessionId === sid) autoHydrate(sid)
        }
      })
      .catch((err) => {
        if (!disposed && s().selectedSessionId === sid) setBanner({ error: errorText(err) })
      })
      .finally(() => inFlightAutoSync.delete(sid))
  }

  function selectSession(sid: string): void {
    if (dirtyDrafts.size > 0) void flushDrafts()
    store.update((st) => ({ selectedSessionId: sid, banners: { ...st.banners, error: '', info: '' } }))
    if (sid !== 'new') {
      void ensureConversationLoaded(sid)
      autoHydrate(sid)
      triggerAutoSync(sid)
    }
  }

  async function loadInitialState(): Promise<void> {
    store.update({ loadingInitial: true })
    try {
      const snap = await request('bilingual.getState')
      const summaries =
        snap.conversationSummaries ??
        Object.values(snap.conversations).reduce(
          (acc, c) => upsertSummary(acc, c),
          [] as AppState['summaries']
        )
      const initial = snap.focusedSessionId ?? 'new'
      store.update((st) => ({
        sessions: snap.sessions,
        conversations: snap.conversations,
        summaries,
        activeSessionIds: snap.activeSessionIds,
        focusedWorkspaceKey: snap.focusedWorkspaceKey,
        focusedWorkspaceName: snap.focusedWorkspaceName,
        config: snap.config,
        newAgent: st.newAgent || snap.config.defaultAgent || 'claude',
        selectedSessionId: initial,
        drafts: { ...(snap.drafts ?? {}), ...st.drafts },
        banners: { ...st.banners, warning: snap.config.secretStorageWarning ?? st.banners.warning },
        settingsInputs: {
          ...st.settingsInputs,
          baseUrl: st.settingsInputs.baseUrl || snap.config.baseUrl,
          csvPath: st.settingsInputs.csvPath || snap.config.csvKeyPath
        }
      }))
      if (initial !== 'new') {
        await ensureConversationLoaded(initial)
        autoHydrate(initial)
        triggerAutoSync(initial)
      }
    } catch (err) {
      setBanner({ error: errorText(err) })
    } finally {
      store.update({ loadingInitial: false })
    }
  }

  async function refreshSessions(): Promise<void> {
    store.update({ syncing: true })
    setBanner({ error: '' })
    try {
      const cur = s().selectedSessionId
      const res = await request('bilingual.refreshSessions', stripUndefined({ syncSessionId: cur !== 'new' ? cur : undefined }))
      store.update({
        sessions: res.sessions,
        focusedWorkspaceKey: res.focusedWorkspaceKey,
        focusedWorkspaceName: res.focusedWorkspaceName
      })
      if (s().autoFollow && res.focusedSessionId) selectSession(res.focusedSessionId)
      if (res.syncedNewReplies > 0) {
        const sid = s().selectedSessionId
        if (sid !== 'new') {
          const page = await request('bilingual.getConversationPage', { sessionId: sid })
          if (page.conversation) putConversation(page.conversation)
        }
        setBanner({ info: `已同步并翻译 ${res.syncedNewReplies} 条最新回复` })
      }
    } catch (err) {
      setBanner({ error: errorText(err) })
    } finally {
      store.update({ syncing: false })
    }
  }

  async function syncCurrent(mode: 'auto' | 'backfill' = 'auto'): Promise<void> {
    const sid = s().selectedSessionId
    if (sid === 'new') return
    if (mode === 'backfill' ? s().backfilling.includes(sid) : s().syncing) return
    store.update((st) =>
      mode === 'backfill' ? { backfilling: addId(st.backfilling, sid) } : { syncing: true }
    )
    clearBanners()
    try {
      const env = s().sessions.find((x) => x.orcaSessionId === sid)?.environment
      const res = await request(
        'bilingual.syncSession',
        stripUndefined({ sessionId: sid, environment: env, mode: mode === 'backfill' ? 'backfill' : undefined }),
        mode === 'backfill' ? { timeoutMs: 90_000 } : undefined
      )
      if (res.conversation) {
        putConversation(res.conversation)
        if (s().selectedSessionId === sid) autoHydrate(sid)
      }
      if (s().selectedSessionId !== sid) return
      if (mode === 'backfill') {
        if (res.syncedCount > 0) {
          setBanner({
            info: res.skippedStreamingTail
              ? `对比补译完成：已补译 ${res.syncedCount} 条未翻译回复（末尾仍在输出的回复完成后会自动回译）`
              : `对比补译完成：已补译 ${res.syncedCount} 条未翻译回复`
          })
        } else if (res.skippedStreamingTail || res.sessionState === 'working') {
          setBanner({ info: '对比补译完成：没有需要补译的已完成回复（末尾仍在输出的回复完成后会自动回译）' })
        } else {
          setBanner({ info: '对比补译完成：最近 100 条记录中没有需要补译的回复' })
        }
      } else if (res.syncedCount > 0) {
        setBanner({ info: `已读取并翻译 ${res.syncedCount} 条英文回复` })
      } else if (res.sessionState === 'working') {
        setBanner({ info: '模型正在推理或执行工具，完成后将自动译回源语言' })
      } else {
        setBanner({ info: '当前已是最新回复，暂无新增英文输出' })
      }
    } catch (err) {
      if (s().selectedSessionId === sid) {
        setBanner({ error: mode === 'backfill' ? `对比补译失败：${errorText(err)}` : errorText(err) })
      }
    } finally {
      store.update((st) =>
        mode === 'backfill' ? { backfilling: removeId(st.backfilling, sid) } : { syncing: false }
      )
    }
  }

  // ---- Sending and Bot handoff ----

  async function send(): Promise<void> {
    const sid = s().selectedSessionId
    const text = (s().drafts[sid] ?? '').trim()
    if (!text || s().sending.includes(sid)) return
    store.update((st) => ({ sending: addId(st.sending, sid) }))
    clearBanners()
    try {
      const live = s().sessions.find((x) => x.orcaSessionId === sid)
      const res = await bridge.request(
        'bilingual.send',
        stripUndefined({ sessionId: sid, environment: live?.environment, agent: s().newAgent || undefined, sourceText: text }),
        { timeoutMs: 60_000 }
      )
      store.update({ sessions: res.sessions })
      if (res.mode === 'bot_handoff' && res.botHandoff) {
        // Keep the draft; nothing was sent. Show the English text to paste into the Bot's own input box.
        void flushDrafts()
        const handoff = res.botHandoff
        store.update((st) => ({ botHandoffs: { ...st.botHandoffs, [sid]: handoff } }))
        if (res.conversation) putConversation(res.conversation, { summary: false })
        if (s().selectedSessionId === sid) {
          setBanner({
            info: handoff.copied
              ? '已译为纯英文并复制到剪贴板：请切到原生 Bot 输入框粘贴发送（草稿已保留，Bot 回复会自动译回母语）'
              : '已译为纯英文：请点“一键复制纯英文译文”，或手动复制后粘贴到原生 Bot 输入框发送（草稿已保留）'
          })
        }
        return
      }
      setDraft(sid, '', { skipWorker: true })
      if (s().selectedSessionId === sid) store.update({ selectedSessionId: res.sessionId })
      if (res.conversation) putConversation(res.conversation)
    } catch (err) {
      setBanner({ error: `发送已安全中止（未向模型泄露任何源语言）：${errorText(err)}` })
    } finally {
      store.update((st) => ({ sending: removeId(st.sending, sid) }))
    }
  }

  async function copyHandoff(sid: string): Promise<void> {
    const handoff = s().botHandoffs[sid]
    if (!handoff || s().copying.includes(sid)) return
    store.update((st) => ({ copying: addId(st.copying, sid) }))
    clearBanners()
    try {
      const res = await bridge.request('bilingual.copyText', { sessionId: sid, text: handoff.englishText })
      store.update((st) => ({
        botHandoffs: {
          ...st.botHandoffs,
          [sid]: stripUndefined({ ...handoff, copied: res.copied, copyError: res.copied ? undefined : res.error })
        }
      }))
      if (res.copied) setBanner({ info: '已复制纯英文译文，请切到原生 Bot 输入框按 Ctrl+V 粘贴发送' })
      else setBanner({ error: res.error || '系统剪贴板暂不可用，请在译文框内全选复制（Ctrl+A / Ctrl+C）' })
    } catch (err) {
      setBanner({ error: errorText(err) })
    } finally {
      store.update((st) => ({ copying: removeId(st.copying, sid) }))
    }
  }

  function dismissHandoff(sid: string): void {
    store.update((st) => {
      const next = { ...st.botHandoffs }
      delete next[sid]
      return { botHandoffs: next }
    })
  }

  async function deleteHistory(sid: string): Promise<void> {
    try {
      await bridge.request('bilingual.deleteHistory', { sessionId: sid })
      store.update((st) => {
        const conversations = { ...st.conversations }
        delete conversations[sid]
        return {
          conversations,
          summaries: st.summaries.filter((x) => x.sessionId !== sid),
          selectedSessionId: st.selectedSessionId === sid ? 'new' : st.selectedSessionId
        }
      })
    } catch (err) {
      setBanner({ error: errorText(err) })
    }
  }

  // ---- Settings ----

  function setSettingsInput(field: keyof AppState['settingsInputs'], value: string): void {
    store.update((st) => ({ settingsInputs: { ...st.settingsInputs, [field]: value } }))
  }

  async function saveSettings(extra?: { importFromCsv?: boolean; clearApiKey?: boolean }): Promise<void> {
    store.update({ savingSettings: true, banners: { error: '', warning: '', info: '' } })
    try {
      const cfg = s().config
      const inputs = s().settingsInputs
      const res = await bridge.request(
        'bilingual.saveConfig',
        stripUndefined({
          apiKey: extra?.clearApiKey ? undefined : inputs.apiKey.trim() || undefined,
          clearApiKey: extra?.clearApiKey,
          importFromCsv: extra?.importFromCsv,
          baseUrl: inputs.baseUrl.trim() || cfg?.baseUrl,
          csvKeyPath: inputs.csvPath.trim(),
          model: cfg?.model,
          sourceLang: cfg?.sourceLang,
          defaultAgent: cfg?.defaultAgent,
          translateOrchestrationHook: cfg?.translateOrchestrationHook
        })
      )
      store.update({
        config: res.config,
        settingsInputs: { apiKey: '', baseUrl: res.config.baseUrl, csvPath: res.config.csvKeyPath }
      })
      if (res.warning || res.config.secretStorageWarning) {
        setBanner({ warning: res.warning || res.config.secretStorageWarning || '' })
      }
      setBanner({
        info: extra?.clearApiKey ? '已清除保存的 API Key' : extra?.importFromCsv ? '已从 CSV 导入 API Key' : '翻译设置已保存'
      })
    } catch (err) {
      setBanner({ error: errorText(err) })
    } finally {
      store.update({ savingSettings: false })
    }
  }

  async function patchConfig(patch: Partial<TranslatorConfigView>): Promise<void> {
    const cur = s().config
    if (cur) store.update({ config: { ...cur, ...patch } })
    try {
      const res = await bridge.request('bilingual.saveConfig', stripUndefined(patch))
      store.update({ config: res.config })
    } catch (err) {
      setBanner({ error: errorText(err) })
    }
  }

  /** Picks a translation model; switching between cloud and the local Hy-MT3 server moves the Base URL with it. */
  async function selectModel(model: string): Promise<void> {
    const cur = s().config
    const toLocal = model === LOCAL_HY_MT_MODEL
    const baseUrl =
      toLocal && cur?.baseUrl !== LOCAL_HY_MT_BASE_URL
        ? LOCAL_HY_MT_BASE_URL
        : !toLocal && cur?.baseUrl === LOCAL_HY_MT_BASE_URL
          ? CLOUD_QWEN_MT_BASE_URL
          : undefined
    if (baseUrl) setSettingsInput('baseUrl', baseUrl)
    await patchConfig(stripUndefined({ model, baseUrl }))
  }

  async function testApi(): Promise<void> {
    store.update({ testingApi: true })
    clearBanners()
    try {
      const res = await bridge.request('bilingual.testApi', undefined, { timeoutMs: 30_000 })
      setBanner({ info: `连接成功（${res.latencyMs} ms）：${res.sampleOutput}` })
    } catch (err) {
      setBanner({ error: `API 测试失败：${errorText(err)}` })
    } finally {
      store.update({ testingApi: false })
    }
  }

  // ---- Worker posts and Orca events ----

  function handleStateUpdated(payload: StateUpdatedPayload): void {
    lastStateUpdatedAt = Date.now()
    const prevWs = s().focusedWorkspaceKey
    if (payload.conversations) {
      store.update((st) => {
        const merged = { ...st.conversations }
        for (const [sid, conv] of Object.entries(payload.conversations ?? {})) {
          merged[sid] = mergeUpdatedWindow(merged[sid], conv)
        }
        return { conversations: merged }
      })
    }
    if (payload.updatedConversation) {
      putConversation(payload.updatedConversation)
      if (s().selectedSessionId === payload.updatedConversation.sessionId) {
        autoHydrate(payload.updatedConversation.sessionId)
      }
    }
    if (payload.deletedSessionId) {
      const gone = payload.deletedSessionId
      store.update((st) => {
        const conversations = { ...st.conversations }
        delete conversations[gone]
        return { conversations, summaries: st.summaries.filter((x) => x.sessionId !== gone) }
      })
    }
    store.update((st) => {
      const patch: Partial<AppState> = {}
      if (payload.conversationSummaries) patch.summaries = payload.conversationSummaries
      if (payload.sessions) patch.sessions = payload.sessions
      if (payload.activeSessionIds) patch.activeSessionIds = payload.activeSessionIds
      if (payload.focusedWorkspaceKey !== undefined) patch.focusedWorkspaceKey = payload.focusedWorkspaceKey
      if (payload.focusedWorkspaceName !== undefined) patch.focusedWorkspaceName = payload.focusedWorkspaceName
      const banners = { ...st.banners }
      if (payload.config) {
        patch.config = payload.config
        banners.warning = payload.config.secretStorageWarning ?? ''
        patch.settingsInputs = {
          ...st.settingsInputs,
          baseUrl: st.settingsInputs.baseUrl || payload.config.baseUrl,
          csvPath: st.settingsInputs.csvPath || payload.config.csvKeyPath
        }
      }
      if (payload.syncError === null) banners.error = ''
      else if (payload.syncError && (payload.syncError.sessionId === st.selectedSessionId || !payload.syncError.retrying)) {
        banners.error = payload.syncError.message
      }
      patch.banners = banners
      return patch
    })
    if (s().autoFollow && s().sending.length === 0) {
      const wsChanged = payload.focusedWorkspaceKey !== undefined && payload.focusedWorkspaceKey !== prevWs
      if (payload.autoSwitchSessionId) selectSession(payload.autoSwitchSessionId)
      else if (wsChanged) selectSession(payload.focusedSessionId ?? 'new')
    }
  }

  function handleWorkspaceChanged(): void {
    // The worker's own broadcast for the same change usually lands first; skip the duplicate refresh.
    if (Date.now() - lastStateUpdatedAt < 150) return
    void request('bilingual.refreshSessions')
      .then((res) => {
        store.update({
          sessions: res.sessions,
          focusedWorkspaceKey: res.focusedWorkspaceKey,
          focusedWorkspaceName: res.focusedWorkspaceName
        })
        if (s().autoFollow && s().sending.length === 0) {
          selectSession(res.autoSwitchSessionId ?? res.focusedSessionId ?? 'new')
        }
      })
      .catch(() => undefined)
  }

  /** The page stays alive while hidden (`whenHidden: keep`): catch up when shown, save drafts when hidden. */
  function setVisible(visible: boolean): void {
    if (visible) {
      const sid = s().selectedSessionId
      if (sid !== 'new' && !s().loadingInitial) triggerAutoSync(sid)
    } else if (dirtyDrafts.size > 0) {
      void flushDrafts()
    }
  }

  function setTab(tab: TabId): void {
    store.update({ tab })
    savePrefs()
  }

  function setAutoFollow(autoFollow: boolean): void {
    store.update({ autoFollow })
    savePrefs()
  }

  function setNewAgent(newAgent: string): void {
    store.update({ newAgent })
    savePrefs()
  }

  function start(): void {
    disposers.push(bridge.onStateUpdated(handleStateUpdated))
    disposers.push(bridge.onWorkspaceChanged(handleWorkspaceChanged))
    void loadInitialState()
  }

  function dispose(): void {
    disposed = true
    if (draftTimer) clearTimeout(draftTimer)
    if (dirtyDrafts.size > 0) {
      const updates = Object.fromEntries(dirtyDrafts)
      dirtyDrafts.clear()
      void bridge.request('bilingual.saveDrafts', { updates }).catch(() => undefined)
    }
    for (const d of disposers.splice(0)) d()
  }

  return {
    start,
    dispose,
    loadInitialState,
    selectSession,
    refreshSessions,
    syncCurrent,
    loadEarlier,
    hydrateMessage,
    send,
    copyHandoff,
    dismissHandoff,
    deleteHistory,
    setDraft,
    flushDrafts,
    setSettingsInput,
    saveSettings,
    patchConfig,
    selectModel,
    testApi,
    setVisible,
    setTab,
    setAutoFollow,
    setNewAgent,
    clearBanner: (kind: keyof AppState['banners']) => setBanner({ [kind]: '' }),
    handleStateUpdated
  }
}
