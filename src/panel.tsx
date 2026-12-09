// Declarative Orca components sidebar panel (`"ui": "components"`).
// Isolates drafts and send locks per session, avoids focus hijacking on background send completion,
// pages arbitrarily large conversation histories seamlessly, and surfaces polling retry / keyring feedback.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  Markdown,
  on,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  Textarea,
  type HostError,
  type PanelContext,
  type PluginRequestArgs,
  type PluginRequestOutput,
  type PluginRequests,
  type ReadonlyAtom
} from 'orca'
import {
  stripUndefined,
  type BilingualMessage,
  type BotHandoffPayload,
  type ConversationRecord,
  type ConversationSummary,
  type SessionSummary,
  type TranslatorConfigView
} from './protocol'

// Mirrors LOCAL_HY_MT_* in translator.ts, which the panel can't import (it pulls in node:https).
const LOCAL_HY_MT_BASE_URL = 'http://127.0.0.1:8090/v1'
const LOCAL_HY_MT_MODEL = 'hy-mt3'
const CLOUD_QWEN_MT_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1'

const activeTab = atom('activeTab', 'chat', { persist: 'plugin' })
const selectedSessionId = atom<string>('new')
const autoFollowTabAtom = atom('autoFollowTab', true, { persist: 'plugin' })
/**
 * Components panels cannot set a scroll position, so a scroll box always opens at its top. The output
 * keeps chronological order but folds everything before the latest turn into a collapsed section, so the
 * latest messages are in view on open. Per session, memory-only: every panel open starts folded.
 */
const olderMessagesOpenAtom = atom<Record<string, boolean>>({})
/** Most messages shown unfolded: the latest user message and the replies after it, capped. */
const LATEST_TURN_MAX_MESSAGES = 3
const selectedNewAgent = atom('selectedNewAgent', 'claude', { persist: 'plugin' })

// Legacy workspace-persisted draft atoms kept solely for one-time non-destructive upgrade migration;
// live keystrokes write ONLY to in-memory `draftsMemoryAtom` and flush coalesced batches to the
// worker's temporary draft cache file (`drafts-cache-v1.json`) to eliminate `[frame] rate_limited` errors.
const legacyDraftInputAtom = atom('draftInput', '', { persist: 'workspace' })
const legacyDraftsBySessionAtom = atom<Record<string, string>>(
  'draftsBySessionV2',
  {},
  { persist: 'workspace' }
)
const draftsMemoryAtom = atom<Record<string, string>>({})

const sessionsAtom = atom<SessionSummary[]>([])
const conversationsAtom = atom<Record<string, ConversationRecord>>({})
const conversationSummariesAtom = atom<ConversationSummary[]>([])
const activePollingIdsAtom = atom<string[]>([])
const focusedWorkspaceKeyAtom = atom<string | null>(null)
const focusedWorkspaceNameAtom = atom<string | null>(null)
const configAtom = atom<TranslatorConfigView | null>(null)

const loadingInitialAtom = atom<boolean>(true)
const sendingSessionIdsAtom = atom<string[]>([])
const copyingBotSessionIdsAtom = atom<string[]>([])
const botHandoffsBySessionAtom = atom<Record<string, BotHandoffPayload>>({})
const loadingPageSessionIdsAtom = atom<string[]>([])
const loadingMessageKeysAtom = atom<string[]>([])
const messageSectionIndexAtom = atom<Record<string, number>>({})
const syncingAtom = atom<boolean>(false)
const backfillingSessionIdsAtom = atom<string[]>([])
const errorBannerAtom = atom<string>('')
const warningBannerAtom = atom<string>('')
const infoBannerAtom = atom<string>('')

// Settings form state
const apiKeyInputAtom = atom<string>('')
const baseUrlInputAtom = atom<string>('')
const csvPathInputAtom = atom<string>('')
const savingSettingsAtom = atom<boolean>(false)
const testingApiAtom = atom<boolean>(false)

const inFlightAutoSyncSessionIds = new Set<string>()
const autoHydratedMessageKeys = new Set<string>()
const dirtyDraftUpdates = new Map<string, string>()
let draftFlushTimer: ReturnType<typeof setTimeout> | null = null
let flushingDraftsPromise: Promise<void> | null = null
let panelVisibleAtomRef: ReadonlyAtom<boolean> | null = null
let panelSignalRef: AbortSignal | null = null
let lastObservedPanelVisible = true
let lastStateUpdatedAtMs = 0

const DRAFT_FLUSH_DEBOUNCE_MS = 500
const MAX_DRAFT_BATCH_REQUEST_BYTES = 512 * 1024
// Orca declarative UI enforces maxDocumentLength = 65,536 per <Markdown> and maxTreeBytes = 524,288 per render
const MAX_MARKDOWN_NODE_CHARS = 48_000
const MAX_SINGLE_MESSAGE_RENDER_BYTES = 240 * 1024
const MAX_TOTAL_TREE_MESSAGES_BYTES = 340 * 1024

function estimateStringUtf8Bytes(s: string): number {
  let bytes = 0
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4
      i += 1
    } else bytes += 3
  }
  return bytes
}

function estimateDraftMapBytes(map: Record<string, string>): number {
  let total = 2
  for (const [k, v] of Object.entries(map)) {
    total += k.length + estimateStringUtf8Bytes(v) + 12
  }
  return total
}

/**
 * Splits long Markdown text into `<= 48,000`-char chunks along newline boundaries (without splitting
 * surrogate pairs) so a message >65,536 chars renders completely across stacked `<Markdown>` nodes.
 */
function splitMarkdownIntoSafeNodes(text: string, maxChars = MAX_MARKDOWN_NODE_CHARS): string[] {
  if (!text) return ['']
  if (text.length <= maxChars) return [text]
  const out: string[] = []
  let offset = 0
  while (offset < text.length) {
    if (text.length - offset <= maxChars) {
      out.push(text.slice(offset))
      break
    }
    let end = offset + maxChars
    const doubleNl = text.lastIndexOf('\n\n', end)
    if (doubleNl > offset + Math.floor(maxChars * 0.5)) {
      end = doubleNl + 2
    } else {
      const singleNl = text.lastIndexOf('\n', end)
      if (singleNl > offset + Math.floor(maxChars * 0.5)) {
        end = singleNl + 1
      }
    }
    if (
      end < text.length &&
      text.charCodeAt(end - 1) >= 0xd800 &&
      text.charCodeAt(end - 1) <= 0xdbff &&
      text.charCodeAt(end) >= 0xdc00 &&
      text.charCodeAt(end) <= 0xdfff
    ) {
      end -= 1
    }
    out.push(text.slice(offset, end))
    offset = end
  }
  return out
}

/**
 * Splits ultra-large messages (>240 KiB UTF-8) into navigable sections so the total declarative panel tree
 * always stays well under Orca's 512 KiB `maxTreeBytes` limit while every byte remains viewable in-panel.
 */
function splitMessageIntoRenderSections(
  text: string,
  maxSectionBytes = MAX_SINGLE_MESSAGE_RENDER_BYTES
): string[] {
  if (estimateStringUtf8Bytes(text) <= maxSectionBytes) {
    return [text]
  }
  const approxCharsPerSection = Math.max(16_000, Math.floor(maxSectionBytes / 3))
  return splitMarkdownIntoSafeNodes(text, approxCharsPerSection)
}

function isRateLimitedHostError(err: unknown): err is HostError {
  if (!err) return false
  if (
    typeof err === 'object' &&
    'code' in err &&
    (err as { code?: unknown }).code === 'rate_limited'
  ) {
    return true
  }
  const msg = err instanceof Error ? err.message : String(err)
  return /\brate_limited\b|请求过多|too many requests/i.test(msg)
}

function isUnknownMethodHostError(err: unknown): boolean {
  if (!err) return false
  if (
    typeof err === 'object' &&
    'code' in err &&
    (err as { code?: unknown }).code === 'unknown_method'
  ) {
    return true
  }
  const msg = err instanceof Error ? err.message : String(err)
  return /\bunknown_method\b/i.test(msg)
}

function sleepWithAbort(ms: number, signal?: AbortSignal | null): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Calls `plugin.request` and honors `HostError.retryAfterMs` on `rate_limited` (`请求过多`)
 * so session-switch syncs and page loads never silently drop under transient IPC pressure.
 */
async function requestWithRateLimitRetry<K extends keyof PluginRequests>(
  name: K,
  ...args: PluginRequestArgs<K>
): Promise<PluginRequestOutput<K>> {
  const maxRetries = 3
  for (let attempt = 0; ; attempt++) {
    try {
      return await plugin.request(name, ...args)
    } catch (err) {
      if (!isRateLimitedHostError(err) || attempt >= maxRetries || panelSignalRef?.aborted) {
        throw err
      }
      const rawRetry =
        typeof err.retryAfterMs === 'number' && Number.isFinite(err.retryAfterMs)
          ? err.retryAfterMs
          : 350 * Math.pow(2, attempt)
      const delayMs = Math.min(Math.max(Math.ceil(rawRetry), 20), 10_000)
      const ok = await sleepWithAbort(delayMs, panelSignalRef)
      if (!ok) {
        throw err
      }
    }
  }
}

function cancelDraftFlushTimer(): void {
  if (draftFlushTimer !== null) {
    clearTimeout(draftFlushTimer)
    draftFlushTimer = null
  }
}

async function flushDraftsToWorker(): Promise<void> {
  cancelDraftFlushTimer()
  if (dirtyDraftUpdates.size === 0 || panelSignalRef?.aborted) return
  if (flushingDraftsPromise) {
    return flushingDraftsPromise
  }

  const snapshotEntries = Array.from(dirtyDraftUpdates.entries())
  dirtyDraftUpdates.clear()

  const restoreUnsent = (entries: readonly [string, string][]) => {
    for (const [sid, text] of entries) {
      if (!dirtyDraftUpdates.has(sid)) {
        dirtyDraftUpdates.set(sid, text)
      }
    }
  }

  flushingDraftsPromise = (async () => {
    let idx = 0
    while (idx < snapshotEntries.length) {
      if (panelSignalRef?.aborted) {
        restoreUnsent(snapshotEntries.slice(idx))
        return
      }
      const batch: Record<string, string> = {}
      const batchPairs: [string, string][] = []
      let batchBytes = 16
      while (idx < snapshotEntries.length) {
        const [sid, val] = snapshotEntries[idx]
        const itemBytes = sid.length + estimateStringUtf8Bytes(val) + 12
        if (batchPairs.length > 0 && batchBytes + itemBytes > MAX_DRAFT_BATCH_REQUEST_BYTES) {
          break
        }
        batch[sid] = val
        batchPairs.push([sid, val])
        batchBytes += itemBytes
        idx += 1
        if (batchBytes >= MAX_DRAFT_BATCH_REQUEST_BYTES) {
          break
        }
      }

      try {
        await requestWithRateLimitRetry('bilingual.saveDrafts', { updates: batch })
      } catch (err) {
        if (isUnknownMethodHostError(err)) {
          // Stand-in unit test mockHosts without `bilingual.saveDrafts` keep drafts in memory cleanly
          return
        }
        restoreUnsent([...batchPairs, ...snapshotEntries.slice(idx)])
        if (!panelSignalRef?.aborted) {
          const retryMs =
            isRateLimitedHostError(err) && typeof err.retryAfterMs === 'number'
              ? Math.min(Math.max(Math.ceil(err.retryAfterMs), 100), 10_000)
              : 800
          scheduleDraftFlush(retryMs)
        }
        return
      }
    }
  })().finally(() => {
    flushingDraftsPromise = null
    if (dirtyDraftUpdates.size > 0 && !panelSignalRef?.aborted && draftFlushTimer === null) {
      scheduleDraftFlush(DRAFT_FLUSH_DEBOUNCE_MS)
    }
  })

  return flushingDraftsPromise
}

function scheduleDraftFlush(delayMs = DRAFT_FLUSH_DEBOUNCE_MS): void {
  cancelDraftFlushTimer()
  if (dirtyDraftUpdates.size === 0 || panelSignalRef?.aborted) return
  draftFlushTimer = setTimeout(() => {
    draftFlushTimer = null
    void flushDraftsToWorker()
  }, delayMs)
}

function getSessionDraft(sid: string): string {
  return read(draftsMemoryAtom)[sid] ?? ''
}

function setSessionDraft(
  sid: string,
  value: string,
  options?: { flushNow?: boolean; skipWorkerSync?: boolean }
): void {
  const current = { ...read(draftsMemoryAtom) }
  if (!value) {
    if (sid in current) {
      delete current[sid]
      set(draftsMemoryAtom, current)
    }
  } else {
    current[sid] = value
    const keys = Object.keys(current)
    if (keys.length > 80) {
      const evictKey = keys.find((k) => k !== sid)
      if (evictKey) delete current[evictKey]
    }
    set(draftsMemoryAtom, current)
  }

  if (options?.skipWorkerSync) {
    dirtyDraftUpdates.delete(sid)
    return
  }

  dirtyDraftUpdates.set(sid, value)
  if (options?.flushNow) {
    void flushDraftsToWorker()
  } else {
    scheduleDraftFlush(DRAFT_FLUSH_DEBOUNCE_MS)
  }
}

function upsertConversationSummary(conv: ConversationRecord): void {
  const total = conv.totalMessageCount ?? conv.messages.length
  const lastMsg = conv.messages[conv.messages.length - 1]
  const nextSummary: ConversationSummary = {
    sessionId: conv.sessionId,
    environment: conv.environment,
    title: conv.title,
    agent: conv.agent,
    workspace: conv.workspace,
    kind: conv.kind,
    updatedAt: conv.updatedAt,
    messageCount: total,
    lastMessageRole: lastMsg?.role,
    lastMessagePreview: lastMsg
      ? lastMsg.sourceText.replace(/\s+/g, ' ').slice(0, 96)
      : undefined
  }
  const rest = read(conversationSummariesAtom).filter((s) => s.sessionId !== conv.sessionId)
  set(
    conversationSummariesAtom,
    [nextSummary, ...rest].sort((a, b) => b.updatedAt - a.updatedAt)
  )
}

function mergeMessagePreservingHydrated(
  existingById: Map<string, BilingualMessage>,
  incomingMsg: BilingualMessage
): BilingualMessage {
  if (!incomingMsg.sourceTruncated) {
    return incomingMsg
  }
  const prev = existingById.get(incomingMsg.id)
  if (!prev) {
    return incomingMsg
  }
  const prevLoaded = prev.sourceTruncated
    ? (prev.loadedSourceChars ?? prev.sourceText.length)
    : prev.sourceText.length
  const incLoaded = incomingMsg.loadedSourceChars ?? incomingMsg.sourceText.length
  if (!prev.sourceTruncated || prevLoaded > incLoaded) {
    return prev
  }
  return incomingMsg
}

function mergeUpdatedWindow(existing: ConversationRecord | undefined, incoming: ConversationRecord): ConversationRecord {
  if (!existing || !existing.messages.length) {
    return incoming
  }
  const existingById = new Map<string, BilingualMessage>()
  for (const m of existing.messages) {
    existingById.set(m.id, m)
  }
  const mergedIncomingMessages = incoming.messages.map((m) =>
    mergeMessagePreservingHydrated(existingById, m)
  )

  // If user already paged in earlier messages (`existing.windowStartIndex < incoming.windowStartIndex`), preserve them!
  const existingStart = existing.windowStartIndex ?? 0
  const incomingStart = incoming.windowStartIndex ?? 0
  if (existingStart < incomingStart) {
    const keepCount = incomingStart - existingStart
    const prefix = existing.messages.slice(0, keepCount)
    return {
      ...incoming,
      messages: [...prefix, ...mergedIncomingMessages],
      windowStartIndex: existingStart,
      hasEarlierMessages: existingStart > 0
    }
  }
  return {
    ...incoming,
    messages: mergedIncomingMessages
  }
}

async function hydrateTruncatedMessage(
  sid: string,
  messageId: string,
  maxChunks = 8
): Promise<void> {
  const opKey = `${sid}:${messageId}`
  if (!sid || sid === 'new' || read(loadingMessageKeysAtom).includes(opKey)) return

  set(loadingMessageKeysAtom, [...read(loadingMessageKeysAtom), opKey])
  try {
    for (let step = 0; step < maxChunks; step++) {
      const conv = read(conversationsAtom)[sid]
      const targetMsg = conv?.messages.find((m) => m.id === messageId)
      if (!conv || !targetMsg || !targetMsg.sourceTruncated) break

      const offset = targetMsg.loadedSourceChars ?? targetMsg.sourceText.length
      const res = await requestWithRateLimitRetry('bilingual.getMessageChunk', {
        sessionId: sid,
        messageId,
        offsetChars: offset
      })
      if (!res.found) break

      const latestConv = read(conversationsAtom)[sid]
      if (!latestConv) break

      const nextMessages = latestConv.messages.map((m) => {
        if (m.id !== messageId) return m
        const curOffset = m.loadedSourceChars ?? m.sourceText.length
        if (!m.sourceTruncated || curOffset !== offset) return m
        return {
          ...m,
          sourceText: `${m.sourceText}${res.chunk}`,
          sourceTruncated: res.done ? undefined : true,
          loadedSourceChars: res.done ? undefined : res.nextOffsetChars,
          totalSourceChars: res.done ? undefined : res.totalChars
        }
      })

      set(conversationsAtom, {
        ...read(conversationsAtom),
        [sid]: {
          ...latestConv,
          messages: nextMessages
        }
      })

      if (res.done || res.nextOffsetChars <= offset) break
    }
  } catch (err) {
    set(errorBannerAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(
      loadingMessageKeysAtom,
      read(loadingMessageKeysAtom).filter((k) => k !== opKey)
    )
  }
}

async function maybeAutoHydrateVisibleConversation(sid: string): Promise<void> {
  if (!sid || sid === 'new') return
  const conv = read(conversationsAtom)[sid]
  if (!conv) return
  const tasks: Promise<void>[] = []
  for (const msg of conv.messages) {
    if (!msg.sourceTruncated) continue
    const opKey = `${sid}:${msg.id}`
    // Automatically complete up to ~200k chars so 96 KiB - 500 KiB messages render in full seamlessly;
    // even larger multi-megabyte messages still provide 1-click progressive loading & section paging.
    if (
      !autoHydratedMessageKeys.has(opKey) &&
      (msg.totalSourceChars ?? 0) <= 200_000
    ) {
      autoHydratedMessageKeys.add(opKey)
      tasks.push(hydrateTruncatedMessage(sid, msg.id, 4))
    }
  }
  if (tasks.length > 0) {
    await Promise.all(tasks)
  }
}

function syncSettingsInputs(cfg: TranslatorConfigView): void {
  if (!read(baseUrlInputAtom)) set(baseUrlInputAtom, cfg.baseUrl)
  if (!read(csvPathInputAtom) && cfg.csvKeyPath) set(csvPathInputAtom, cfg.csvKeyPath)
}

async function ensureConversationWindowLoaded(sid: string): Promise<void> {
  if (!sid || sid === 'new') return
  if (read(conversationsAtom)[sid]) return
  const hasStoredSummary = read(conversationSummariesAtom).some((s) => s.sessionId === sid)
  if (!hasStoredSummary) return

  if (read(loadingPageSessionIdsAtom).includes(sid)) return
  set(loadingPageSessionIdsAtom, [...read(loadingPageSessionIdsAtom), sid])
  try {
    const res = await requestWithRateLimitRetry('bilingual.getConversationPage', { sessionId: sid })
    if (res.conversation) {
      set(conversationsAtom, {
        ...read(conversationsAtom),
        [sid]: mergeUpdatedWindow(read(conversationsAtom)[sid], res.conversation)
      })
      await maybeAutoHydrateVisibleConversation(sid)
    }
  } catch (err) {
    set(errorBannerAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(
      loadingPageSessionIdsAtom,
      read(loadingPageSessionIdsAtom).filter((id) => id !== sid)
    )
  }
}

async function handleLoadEarlierMessages(sid: string): Promise<void> {
  const conv = read(conversationsAtom)[sid]
  const beforeIdx = conv?.windowStartIndex ?? 0
  if (!conv || beforeIdx <= 0 || read(loadingPageSessionIdsAtom).includes(sid)) return

  set(loadingPageSessionIdsAtom, [...read(loadingPageSessionIdsAtom), sid])
  set(errorBannerAtom, '')
  try {
    const res = await requestWithRateLimitRetry('bilingual.getConversationPage', {
      sessionId: sid,
      beforeIndex: beforeIdx
    })
    if (res.conversation) {
      const latestConv = read(conversationsAtom)[sid] ?? conv
      const mergedMessages = [...res.conversation.messages, ...latestConv.messages]
      const nextStart = res.conversation.windowStartIndex ?? 0
      set(conversationsAtom, {
        ...read(conversationsAtom),
        [sid]: {
          ...latestConv,
          messages: mergedMessages,
          totalMessageCount:
            res.conversation.totalMessageCount ?? latestConv.totalMessageCount ?? mergedMessages.length,
          windowStartIndex: nextStart,
          hasEarlierMessages: nextStart > 0
        }
      })
    }
  } catch (err) {
    set(errorBannerAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(
      loadingPageSessionIdsAtom,
      read(loadingPageSessionIdsAtom).filter((id) => id !== sid)
    )
  }
}

/**
 * Automatically checks & back-translates any unseen completed replies when selecting, restoring,
 * or remounting onto `sid`, without interrupting background monitoring of other active sessions
 * and without ever altering `selectedSessionId` (zero focus hijacking).
 */
function triggerAutoSyncForSession(sid: string): void {
  if (!sid || sid === 'new' || inFlightAutoSyncSessionIds.has(sid)) return
  inFlightAutoSyncSessionIds.add(sid)
  const sess = read(sessionsAtom).find((s) => s.orcaSessionId === sid)
  void requestWithRateLimitRetry(
    'bilingual.syncSession',
    stripUndefined({ sessionId: sid, environment: sess?.environment })
  )
    .then((res) => {
      if (res.conversation) {
        set(conversationsAtom, {
          ...read(conversationsAtom),
          [sid]: mergeUpdatedWindow(read(conversationsAtom)[sid], res.conversation)
        })
        upsertConversationSummary(res.conversation)
        if (read(selectedSessionId) === sid) {
          void maybeAutoHydrateVisibleConversation(sid)
        }
      }
    })
    .catch((err) => {
      if (!panelSignalRef?.aborted && read(selectedSessionId) === sid) {
        set(errorBannerAtom, err instanceof Error ? err.message : String(err))
      }
    })
    .finally(() => {
      inFlightAutoSyncSessionIds.delete(sid)
    })
}

function selectAndSyncSession(sid: string): void {
  if (dirtyDraftUpdates.size > 0) {
    void flushDraftsToWorker()
  }
  set(selectedSessionId, sid)
  set(errorBannerAtom, '')
  set(infoBannerAtom, '')
  if (sid !== 'new') {
    void ensureConversationWindowLoaded(sid)
    void maybeAutoHydrateVisibleConversation(sid)
    triggerAutoSyncForSession(sid)
  }
}

async function loadInitialState(): Promise<void> {
  set(loadingInitialAtom, true)
  try {
    const snap = await requestWithRateLimitRetry('bilingual.getState')
    set(sessionsAtom, snap.sessions)
    set(conversationsAtom, snap.conversations)
    if (snap.conversationSummaries) {
      set(conversationSummariesAtom, snap.conversationSummaries)
    } else {
      set(
        conversationSummariesAtom,
        Object.values(snap.conversations)
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map((c) => ({
            sessionId: c.sessionId,
            environment: c.environment,
            title: c.title,
            agent: c.agent,
            workspace: c.workspace,
            kind: c.kind,
            updatedAt: c.updatedAt,
            messageCount: c.totalMessageCount ?? c.messages.length
          }))
      )
    }
    set(activePollingIdsAtom, snap.activeSessionIds)
    set(focusedWorkspaceKeyAtom, snap.focusedWorkspaceKey)
    set(focusedWorkspaceNameAtom, snap.focusedWorkspaceName)
    set(configAtom, snap.config)
    if (snap.config.secretStorageWarning) {
      set(warningBannerAtom, snap.config.secretStorageWarning)
    }
    syncSettingsInputs(snap.config)
    set(selectedNewAgent, snap.config.defaultAgent || 'claude')

    const initialTarget = snap.focusedSessionId ?? 'new'
    set(selectedSessionId, initialTarget)

    // Hydrate cached drafts from worker's temporary draft cache file, preserving any in-memory/migrated drafts
    if (snap.drafts && Object.keys(snap.drafts).length > 0) {
      set(draftsMemoryAtom, {
        ...snap.drafts,
        ...read(draftsMemoryAtom)
      })
    }

    // Migrate any non-empty legacy workspace draft into the initial session's draft slot once
    const legacyDraft = read(legacyDraftInputAtom)
    if (legacyDraft) {
      if (!getSessionDraft(initialTarget)) {
        setSessionDraft(initialTarget, legacyDraft)
      }
      set(legacyDraftInputAtom, '')
    }
    if (dirtyDraftUpdates.size > 0) {
      void flushDraftsToWorker()
    }

    if (initialTarget !== 'new') {
      await ensureConversationWindowLoaded(initialTarget)
      await maybeAutoHydrateVisibleConversation(initialTarget)
      triggerAutoSyncForSession(initialTarget)
    }
  } catch (err) {
    set(errorBannerAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(loadingInitialAtom, false)
  }
}

async function refreshSessionsAndSync(): Promise<void> {
  set(syncingAtom, true)
  set(errorBannerAtom, '')
  try {
    const cur = read(selectedSessionId)
    const res = await requestWithRateLimitRetry(
      'bilingual.refreshSessions',
      stripUndefined({
        syncSessionId: cur !== 'new' ? cur : undefined
      })
    )
    set(sessionsAtom, res.sessions)
    set(focusedWorkspaceKeyAtom, res.focusedWorkspaceKey)
    set(focusedWorkspaceNameAtom, res.focusedWorkspaceName)
    if (read(autoFollowTabAtom) && res.focusedSessionId) {
      selectAndSyncSession(res.focusedSessionId)
    }
    if (res.syncedNewReplies > 0) {
      const targetSid = read(selectedSessionId)
      if (targetSid !== 'new') {
        const page = await requestWithRateLimitRetry('bilingual.getConversationPage', {
          sessionId: targetSid
        })
        if (page.conversation) {
          set(conversationsAtom, {
            ...read(conversationsAtom),
            [targetSid]: page.conversation
          })
          upsertConversationSummary(page.conversation)
        }
      }
      set(infoBannerAtom, `已同步并翻译 ${res.syncedNewReplies} 条最新回复`)
    }
  } catch (err) {
    set(errorBannerAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(syncingAtom, false)
  }
}

async function manualSyncCurrentSession(): Promise<void> {
  const sid = read(selectedSessionId)
  if (sid === 'new') return
  set(syncingAtom, true)
  set(errorBannerAtom, '')
  set(infoBannerAtom, '')
  try {
    const sess = read(sessionsAtom).find((s) => s.orcaSessionId === sid)
    const res = await requestWithRateLimitRetry(
      'bilingual.syncSession',
      stripUndefined({
        sessionId: sid,
        environment: sess?.environment
      })
    )
    if (res.conversation) {
      set(conversationsAtom, {
        ...read(conversationsAtom),
        [sid]: mergeUpdatedWindow(read(conversationsAtom)[sid], res.conversation)
      })
      upsertConversationSummary(res.conversation)
      if (read(selectedSessionId) === sid) {
        void maybeAutoHydrateVisibleConversation(sid)
      }
    }
    if (res.syncedCount > 0) {
      set(infoBannerAtom, `已读取并翻译 ${res.syncedCount} 条英文回复`)
    } else if (res.sessionState === 'working') {
      set(infoBannerAtom, '模型正在推理/执行工具中，完成后将自动译回源语言')
    } else {
      set(infoBannerAtom, '当前已是最新回复，暂无新增英文输出')
    }
  } catch (err) {
    set(errorBannerAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(syncingAtom, false)
  }
}

/**
 * Explicit "对比补译": reads the current session's latest 100 entries (`orca agent read --limit 100`),
 * idempotently compares them against stored translated records, skips any still-streaming tail reply,
 * and backfills all untranslated completed assistant replies.
 */
async function handleBackfillCurrentSession(): Promise<void> {
  const sid = read(selectedSessionId)
  if (!sid || sid === 'new' || read(backfillingSessionIdsAtom).includes(sid)) return

  set(backfillingSessionIdsAtom, [...read(backfillingSessionIdsAtom), sid])
  set(errorBannerAtom, '')
  set(infoBannerAtom, '')
  try {
    const sess = read(sessionsAtom).find((s) => s.orcaSessionId === sid)
    const res = await requestWithRateLimitRetry(
      'bilingual.syncSession',
      stripUndefined({
        sessionId: sid,
        environment: sess?.environment,
        mode: 'backfill' as const
      }),
      { timeoutMs: 90000 }
    )
    if (res.conversation) {
      set(conversationsAtom, {
        ...read(conversationsAtom),
        [sid]: mergeUpdatedWindow(read(conversationsAtom)[sid], res.conversation)
      })
      upsertConversationSummary(res.conversation)
      if (read(selectedSessionId) === sid) {
        void maybeAutoHydrateVisibleConversation(sid)
      }
    }
    if (read(selectedSessionId) === sid) {
      if (res.syncedCount > 0) {
        set(
          infoBannerAtom,
          res.skippedStreamingTail
            ? `对比补译完成：已补译 ${res.syncedCount} 条未翻译回复（末尾仍在流式输出的回复将在完成后自动回译）`
            : `对比补译完成：已补译 ${res.syncedCount} 条未翻译回复`
        )
      } else if (res.skippedStreamingTail || res.sessionState === 'working') {
        set(
          infoBannerAtom,
          '对比补译完成：没有需要补译的已完成回复（末尾仍在流式输出的回复已跳过，完成后自动回译）'
        )
      } else {
        set(infoBannerAtom, '对比补译完成：最近 100 条记录中没有需要补译的回复')
      }
    }
  } catch (err) {
    if (read(selectedSessionId) === sid) {
      set(errorBannerAtom, `对比补译失败：${err instanceof Error ? err.message : String(err)}`)
    }
  } finally {
    set(
      backfillingSessionIdsAtom,
      read(backfillingSessionIdsAtom).filter((id) => id !== sid)
    )
  }
}

async function handleSend(): Promise<void> {
  const targetSid = read(selectedSessionId)
  const text = getSessionDraft(targetSid).trim()
  if (!text || read(sendingSessionIdsAtom).includes(targetSid)) return

  set(sendingSessionIdsAtom, [...read(sendingSessionIdsAtom), targetSid])
  set(errorBannerAtom, '')
  set(infoBannerAtom, '')
  try {
    const liveSess = read(sessionsAtom).find((s) => s.orcaSessionId === targetSid)
    const res = await plugin.request(
      'bilingual.send',
      stripUndefined({
        sessionId: targetSid,
        environment: liveSess?.environment,
        agent: read(selectedNewAgent),
        sourceText: text
      }),
      { timeoutMs: 60000 }
    )
    set(sessionsAtom, res.sessions)

    if (res.mode === 'bot_handoff' && res.botHandoff) {
      // Bot session handoff: preserve user draft, flush it to cache file, do NOT fabricate sent history, display & copy pure English
      void flushDraftsToWorker()
      set(botHandoffsBySessionAtom, {
        ...read(botHandoffsBySessionAtom),
        [targetSid]: res.botHandoff
      })
      if (res.conversation) {
        set(conversationsAtom, {
          ...read(conversationsAtom),
          [res.sessionId]: mergeUpdatedWindow(read(conversationsAtom)[res.sessionId], res.conversation)
        })
      }
      if (read(selectedSessionId) === targetSid) {
        set(
          infoBannerAtom,
          res.botHandoff.copied
            ? '已译为纯英文并复制到剪贴板：请切到原生 Bot 输入框粘贴发送（草稿已保留，Bot 回复将自动译回母语）'
            : '已译为纯英文：请点击下方“一键复制纯英文译文”或手动复制后粘贴到原生 Bot 输入框发送（草稿已保留）'
        )
      }
      return
    }

    // Clear only the originating session's draft (worker already cleared its draft cache entry), preserving drafts in other sessions
    setSessionDraft(targetSid, '', { skipWorkerSync: true })
    // Only switch active session if the user has NOT manually switched away while send was in-flight
    if (read(selectedSessionId) === targetSid) {
      set(selectedSessionId, res.sessionId)
    }
    if (res.conversation) {
      set(conversationsAtom, {
        ...read(conversationsAtom),
        [res.sessionId]: mergeUpdatedWindow(read(conversationsAtom)[res.sessionId], res.conversation)
      })
      upsertConversationSummary(res.conversation)
    }
  } catch (err) {
    set(
      errorBannerAtom,
      `发送已安全中止（未向模型泄露任何源语言）：${err instanceof Error ? err.message : String(err)}`
    )
  } finally {
    set(
      sendingSessionIdsAtom,
      read(sendingSessionIdsAtom).filter((id) => id !== targetSid)
    )
  }
}

async function handleCopyBotHandoff(sid: string): Promise<void> {
  const handoff = read(botHandoffsBySessionAtom)[sid]
  if (!handoff || read(copyingBotSessionIdsAtom).includes(sid)) return

  set(copyingBotSessionIdsAtom, [...read(copyingBotSessionIdsAtom), sid])
  set(errorBannerAtom, '')
  set(infoBannerAtom, '')
  try {
    const res = await plugin.request('bilingual.copyText', {
      sessionId: sid,
      text: handoff.englishText
    })
    set(botHandoffsBySessionAtom, {
      ...read(botHandoffsBySessionAtom),
      [sid]: stripUndefined({
        ...handoff,
        copied: res.copied,
        copyError: res.copied ? undefined : res.error
      })
    })
    if (res.copied) {
      set(infoBannerAtom, '已复制纯英文译文，请切到原生 Bot 输入框按 Ctrl+V 粘贴发送')
    } else {
      set(
        errorBannerAtom,
        res.error || '系统剪贴板暂不可用，请直接在下方纯英文译文框内全选复制（Ctrl+A / Ctrl+C）'
      )
    }
  } catch (err) {
    set(errorBannerAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(
      copyingBotSessionIdsAtom,
      read(copyingBotSessionIdsAtom).filter((id) => id !== sid)
    )
  }
}

function dismissBotHandoff(sid: string): void {
  const next = { ...read(botHandoffsBySessionAtom) }
  delete next[sid]
  set(botHandoffsBySessionAtom, next)
}

async function handleDeleteHistory(sid: string): Promise<void> {
  try {
    await plugin.request('bilingual.deleteHistory', { sessionId: sid })
    const nextMap = { ...read(conversationsAtom) }
    delete nextMap[sid]
    set(conversationsAtom, nextMap)
    set(
      conversationSummariesAtom,
      read(conversationSummariesAtom).filter((s) => s.sessionId !== sid)
    )
    if (read(selectedSessionId) === sid) {
      set(selectedSessionId, 'new')
    }
  } catch (err) {
    set(errorBannerAtom, err instanceof Error ? err.message : String(err))
  }
}

async function handleSaveSettings(extra?: {
  importFromCsv?: boolean
  clearApiKey?: boolean
}): Promise<void> {
  set(savingSettingsAtom, true)
  set(errorBannerAtom, '')
  set(warningBannerAtom, '')
  set(infoBannerAtom, '')
  try {
    const cfg = read(configAtom)
    const res = await plugin.request(
      'bilingual.saveConfig',
      stripUndefined({
        apiKey: extra?.clearApiKey ? undefined : read(apiKeyInputAtom).trim() || undefined,
        clearApiKey: extra?.clearApiKey,
        importFromCsv: extra?.importFromCsv,
        baseUrl: read(baseUrlInputAtom).trim() || cfg?.baseUrl,
        csvKeyPath: read(csvPathInputAtom).trim(),
        model: cfg?.model,
        sourceLang: cfg?.sourceLang,
        defaultAgent: cfg?.defaultAgent,
        translateOrchestrationHook: cfg?.translateOrchestrationHook
      })
    )
    set(configAtom, res.config)
    set(apiKeyInputAtom, '')
    set(baseUrlInputAtom, res.config.baseUrl)
    set(csvPathInputAtom, res.config.csvKeyPath)
    if (res.warning || res.config.secretStorageWarning) {
      set(warningBannerAtom, res.warning || res.config.secretStorageWarning || '')
    }
    if (extra?.clearApiKey) {
      set(infoBannerAtom, '已清除保存的 API Key')
    } else if (extra?.importFromCsv) {
      set(infoBannerAtom, '已从 CSV 显式导入 API Key')
    } else {
      set(infoBannerAtom, '翻译设置已保存')
    }
  } catch (err) {
    set(errorBannerAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(savingSettingsAtom, false)
  }
}

async function handleQuickConfigPatch(patch: Partial<TranslatorConfigView>): Promise<void> {
  const current = read(configAtom)
  if (current) {
    set(configAtom, { ...current, ...patch })
  }
  try {
    const res = await plugin.request('bilingual.saveConfig', stripUndefined(patch))
    set(configAtom, res.config)
  } catch (err) {
    set(errorBannerAtom, err instanceof Error ? err.message : String(err))
  }
}

async function handleTestApi(): Promise<void> {
  set(testingApiAtom, true)
  set(errorBannerAtom, '')
  set(infoBannerAtom, '')
  try {
    const res = await plugin.request('bilingual.testApi', undefined, { timeoutMs: 30000 })
    set(infoBannerAtom, `连接成功 (${res.latencyMs}ms)：${res.sampleOutput}`)
  } catch (err) {
    set(errorBannerAtom, `API 测试失败：${err instanceof Error ? err.message : String(err)}`)
  } finally {
    set(testingApiAtom, false)
  }
}

export function setup(ctx: PanelContext): void {
  panelVisibleAtomRef = ctx.visible
  panelSignalRef = ctx.signal
  lastObservedPanelVisible = read(ctx.visible)
  lastStateUpdatedAtMs = 0
  cancelDraftFlushTimer()
  dirtyDraftUpdates.clear()
  flushingDraftsPromise = null
  inFlightAutoSyncSessionIds.clear()
  autoHydratedMessageKeys.clear()
  set(botHandoffsBySessionAtom, {})
  set(copyingBotSessionIdsAtom, [])
  set(backfillingSessionIdsAtom, [])

  // Non-destructively migrate any legacy workspace-persisted `draftsBySessionV2` into in-memory + worker draft cache once,
  // clearing the persisted workspace atom immediately so typing never hits Orca's 256 KiB / rate-limited workspace storage.
  const legacyMap = read(legacyDraftsBySessionAtom)
  const migratedDrafts: Record<string, string> = {}
  if (legacyMap && typeof legacyMap === 'object' && Object.keys(legacyMap).length > 0) {
    for (const [k, v] of Object.entries(legacyMap)) {
      if (k && typeof v === 'string' && v) {
        migratedDrafts[k] = v
        dirtyDraftUpdates.set(k, v)
      }
    }
    set(legacyDraftsBySessionAtom, {})
  }
  set(draftsMemoryAtom, migratedDrafts)

  ctx.subscriptions.push({
    dispose() {
      cancelDraftFlushTimer()
      if (dirtyDraftUpdates.size > 0) {
        const finalPatch = Object.fromEntries(dirtyDraftUpdates.entries())
        dirtyDraftUpdates.clear()
        void plugin.request('bilingual.saveDrafts', { updates: finalPatch }).catch(() => undefined)
      }
      panelVisibleAtomRef = null
      panelSignalRef = null
      inFlightAutoSyncSessionIds.clear()
      autoHydratedMessageKeys.clear()
    }
  })

  ctx.subscriptions.push(
    plugin.on('bilingual.stateUpdated', (payload) => {
      lastStateUpdatedAtMs = Date.now()
      const prevWsKey = read(focusedWorkspaceKeyAtom)
      if (payload.conversations) {
        const merged = { ...read(conversationsAtom) }
        for (const [sid, conv] of Object.entries(payload.conversations)) {
          merged[sid] = mergeUpdatedWindow(merged[sid], conv)
        }
        set(conversationsAtom, merged)
      }
      if (payload.updatedConversation) {
        const sid = payload.updatedConversation.sessionId
        set(conversationsAtom, {
          ...read(conversationsAtom),
          [sid]: mergeUpdatedWindow(read(conversationsAtom)[sid], payload.updatedConversation)
        })
        upsertConversationSummary(payload.updatedConversation)
        if (read(selectedSessionId) === sid) {
          void maybeAutoHydrateVisibleConversation(sid)
        }
      }
      if (payload.deletedSessionId) {
        const nextMap = { ...read(conversationsAtom) }
        delete nextMap[payload.deletedSessionId]
        set(conversationsAtom, nextMap)
        set(
          conversationSummariesAtom,
          read(conversationSummariesAtom).filter((s) => s.sessionId !== payload.deletedSessionId)
        )
      }
      if (payload.conversationSummaries) {
        set(conversationSummariesAtom, payload.conversationSummaries)
      }
      if (payload.sessions) set(sessionsAtom, payload.sessions)
      if (payload.activeSessionIds) set(activePollingIdsAtom, payload.activeSessionIds)
      if (payload.focusedWorkspaceKey !== undefined) {
        set(focusedWorkspaceKeyAtom, payload.focusedWorkspaceKey)
      }
      if (payload.focusedWorkspaceName !== undefined) {
        set(focusedWorkspaceNameAtom, payload.focusedWorkspaceName)
      }
      if (payload.config) {
        set(configAtom, payload.config)
        set(warningBannerAtom, payload.config.secretStorageWarning ?? '')
        syncSettingsInputs(payload.config)
      }
      if (payload.syncError !== undefined) {
        if (payload.syncError === null) {
          set(errorBannerAtom, '')
        } else if (
          payload.syncError.sessionId === read(selectedSessionId) ||
          !payload.syncError.retrying
        ) {
          set(errorBannerAtom, payload.syncError.message)
        }
      }

      if (read(autoFollowTabAtom) && read(sendingSessionIdsAtom).length === 0) {
        const wsChanged =
          payload.focusedWorkspaceKey !== undefined && payload.focusedWorkspaceKey !== prevWsKey
        if (payload.autoSwitchSessionId) {
          selectAndSyncSession(payload.autoSwitchSessionId)
        } else if (wsChanged) {
          selectAndSyncSession(payload.focusedSessionId ?? 'new')
        }
      }
    })
  )

  ctx.subscriptions.push(
    on('workspace.changed', () => {
      // Skip redundant panel-initiated refresh if the worker's own `workspace.changed` broadcast just landed
      if (Date.now() - lastStateUpdatedAtMs < 150) {
        return
      }
      void requestWithRateLimitRetry('bilingual.refreshSessions')
        .then((res) => {
          set(sessionsAtom, res.sessions)
          set(focusedWorkspaceKeyAtom, res.focusedWorkspaceKey)
          set(focusedWorkspaceNameAtom, res.focusedWorkspaceName)
          if (read(autoFollowTabAtom) && read(sendingSessionIdsAtom).length === 0) {
            selectAndSyncSession(res.autoSwitchSessionId ?? res.focusedSessionId ?? 'new')
          }
        })
        .catch(() => undefined)
    })
  )

  void loadInitialState()
}

function renderMessageCard(sid: string, msg: BilingualMessage) {
  const isUser = msg.role === 'user'
  const opKey = `${sid}:${msg.id}`
  const isHydrating = read(loadingMessageKeysAtom).includes(opKey)
  const loadedChars = msg.loadedSourceChars ?? msg.sourceText.length
  const totalChars = msg.totalSourceChars ?? msg.sourceText.length
  const pct =
    msg.sourceTruncated && totalChars > 0
      ? Math.min(99, Math.max(1, Math.round((loadedChars / totalChars) * 100)))
      : 100

  const sections = splitMessageIntoRenderSections(msg.sourceText)
  const totalSections = sections.length
  const rawSecIdx = read(messageSectionIndexAtom)[opKey] ?? 0
  const secIdx = Math.min(Math.max(0, rawSecIdx), totalSections - 1)
  const visibleSectionText = sections[secIdx] ?? ''
  const markdownNodes = splitMarkdownIntoSafeNodes(visibleSectionText)

  const setSectionIdx = (nextIdx: number) => {
    set(messageSectionIndexAtom, {
      ...read(messageSectionIndexAtom),
      [opKey]: Math.min(Math.max(0, nextIdx), totalSections - 1)
    })
  }

  return (
    <Box
      key={msg.id}
      padding="sm"
      gap="xs"
      border={isUser ? 'accent' : true}
      radius="md"
      background={isUser ? 'accent' : 'card'}
    >
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Badge tone={isUser ? 'accent' : 'success'}>
            {isUser ? '我' : 'Agent'}
          </Badge>
          {totalSections > 1 ? (
            <Badge tone="neutral">
              第 {secIdx + 1}/{totalSections} 段
            </Badge>
          ) : null}
        </Row>
        <RelativeTime at={msg.createdAt} format="short" muted />
      </Row>
      {markdownNodes.map((segment, idx) => (
        <Markdown key={`${msg.id}_md_${secIdx}_${idx}`} content={segment} />
      ))}
      {totalSections > 1 ? (
        <Row justify="between" align="center" wrap>
          <Text size="xs" muted>
            超长消息分段浏览（当前显示第 {secIdx + 1}/{totalSections} 段）
          </Text>
          <Row gap="xs">
            <Button
              size="xs"
              variant="outline"
              disabled={secIdx <= 0}
              onPress={() => setSectionIdx(secIdx - 1)}
            >
              上一段
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={secIdx >= totalSections - 1}
              onPress={() => setSectionIdx(secIdx + 1)}
            >
              下一段
            </Button>
            {secIdx < totalSections - 1 ? (
              <Button
                size="xs"
                variant="ghost"
                onPress={() => setSectionIdx(totalSections - 1)}
              >
                跳至末段
              </Button>
            ) : null}
          </Row>
        </Row>
      ) : null}
      {msg.sourceTruncated ? (
        <Row justify="between" align="center" wrap>
          <Text size="xs" muted>
            长消息分片预览（已加载 {pct}%，完整译文已无损保存在本地）
          </Text>
          <Button
            size="xs"
            variant="outline"
            icon="expand"
            disabled={isHydrating}
            onPress={() => hydrateTruncatedMessage(sid, msg.id, 8)}
          >
            {isHydrating ? '正在加载完整内容…' : '加载完整消息内容'}
          </Button>
        </Row>
      ) : null}
    </Box>
  )
}

function renderChatTab() {
  const sessions = read(sessionsAtom)
  const conversations = read(conversationsAtom)
  const summaries = read(conversationSummariesAtom)
  const currentSid = read(selectedSessionId)
  const autoFollow = read(autoFollowTabAtom)
  const focusedWsName = read(focusedWorkspaceNameAtom)
  const newAgent = read(selectedNewAgent)
  const draft = getSessionDraft(currentSid)
  const isSendingCurrent = read(sendingSessionIdsAtom).includes(currentSid)
  const isLoadingPage = read(loadingPageSessionIdsAtom).includes(currentSid)
  const isSyncing = read(syncingAtom)
  const isBackfilling = currentSid !== 'new' && read(backfillingSessionIdsAtom).includes(currentSid)
  const activePollingIds = read(activePollingIdsAtom)
  const cfg = read(configAtom)

  const currentWorkspaceTabs = sessions.filter((s) => s.isFocusedWorkspace)

  const sessionOptions: { value: string; label: string }[] = [
    { value: 'new', label: '➕ 新建纯英文原生 Chat 会话' },
    ...sessions.map((s) => {
      const prefix = s.isFocusedWorkspace ? '★ ' : ''
      const botPrefix = s.isBot ? '🤖 Bot · ' : ''
      const envTag = s.environment !== 'local' ? `@${s.environment}` : ''
      const stateTag = s.state === 'working' ? '⏳' : ''
      const shortTitle = s.title.length > 22 ? `${s.title.slice(0, 22)}…` : s.title
      return {
        value: s.orcaSessionId,
        label: `${prefix}[${botPrefix}${s.agent}${envTag} · ${s.workspace}] ${stateTag}${shortTitle}`
      }
    })
  ]

  const currentConv = currentSid !== 'new' ? conversations[currentSid] : undefined
  const currentSummary =
    currentSid !== 'new' ? summaries.find((s) => s.sessionId === currentSid) : undefined

  if (
    currentSid !== 'new' &&
    !sessionOptions.some((o) => o.value === currentSid) &&
    (currentConv || currentSummary)
  ) {
    const agentLabel = currentConv?.agent || currentSummary?.agent || 'agent'
    const titleLabel = (currentConv?.title || currentSummary?.title || currentSid).slice(0, 24)
    sessionOptions.push({
      value: currentSid,
      label: `[历史/${agentLabel}] ${titleLabel}`
    })
  }

  const liveSession = sessions.find((s) => s.orcaSessionId === currentSid)
  const isModelWorking =
    currentSid !== 'new' &&
    (activePollingIds.includes(currentSid) || liveSession?.state === 'working')

  const totalCount =
    currentConv?.totalMessageCount ??
    currentSummary?.messageCount ??
    currentConv?.messages.length ??
    0
  const renderedMessages = (() => {
    const msgs = currentConv?.messages ?? []
    if (msgs.length <= 1) return { list: msgs, hiddenEarlierInMemory: 0 }
    const keptReversed: BilingualMessage[] = []
    let usedBytes = 0
    for (let i = msgs.length - 1; i >= 0; i--) {
      const cardEst = Math.min(
        estimateStringUtf8Bytes(msgs[i].sourceText) + 512,
        MAX_SINGLE_MESSAGE_RENDER_BYTES + 1024
      )
      if (keptReversed.length > 0 && usedBytes + cardEst > MAX_TOTAL_TREE_MESSAGES_BYTES) {
        break
      }
      keptReversed.push(msgs[i])
      usedBytes += cardEst
    }
    keptReversed.reverse()
    return {
      list: keptReversed,
      hiddenEarlierInMemory: msgs.length - keptReversed.length
    }
  })()

  const hasEarlier =
    Boolean(currentConv?.hasEarlierMessages) && (currentConv?.windowStartIndex ?? 0) > 0

  return (
    <Stack gap="sm">
      {cfg && !cfg.hasApiKey && cfg.apiKeyRequired !== false ? (
        <Callout tone="warning" icon="warning" title="尚未加载翻译 API Key">
          <Text size="xs">
            请切换到上方“翻译设置”标签页粘贴 API Key 或填写 CSV 路径后点击“从 CSV 导入密钥”。在配置完成前，所有发送都会被拦截，确保源语言绝不发给模型。
          </Text>
        </Callout>
      ) : null}

      {currentWorkspaceTabs.length > 0 ? (
        <Box padding="xs" gap="xs" border radius="md" background="muted">
          <Row justify="between" align="center">
            <Text size="xs" weight="semibold" muted>
              当前工作区标签页{focusedWsName ? `（${focusedWsName}）` : ''}
            </Text>
            <Switch
              label="自动跟随"
              checked={autoFollow}
              onChange={(checked) => set(autoFollowTabAtom, checked)}
            />
          </Row>
          <Row gap="xs" wrap>
            {currentWorkspaceTabs.map((tabSess) => {
              const selected = currentSid === tabSess.orcaSessionId
              const shortLabel =
                tabSess.title.length > 14 ? `${tabSess.title.slice(0, 14)}…` : tabSess.title
              return (
                <Button
                  key={tabSess.orcaSessionId}
                  size="xs"
                  variant={selected ? 'solid' : 'outline'}
                  tone={selected ? 'accent' : 'neutral'}
                  onPress={() => selectAndSyncSession(tabSess.orcaSessionId)}
                >
                  {tabSess.isBot ? '🤖 ' : ''}
                  {tabSess.agent}: {shortLabel}
                </Button>
              )
            })}
            <Button
              size="xs"
              variant={currentSid === 'new' ? 'solid' : 'ghost'}
              tone={currentSid === 'new' ? 'accent' : 'neutral'}
              icon="add"
              onPress={() => selectAndSyncSession('new')}
            >
              新建
            </Button>
          </Row>
        </Box>
      ) : null}

      <Row gap="xs" align="end">
        <Box grow>
          <Select
            label="全部会话切换"
            value={currentSid}
            options={sessionOptions}
            onChange={(val) => selectAndSyncSession(val)}
          />
        </Box>
        <IconButton
          icon="refresh"
          label="刷新并定位当前会话"
          tooltip="立即刷新当前激活工作区的标签页并同步"
          disabled={isSyncing}
          onPress={refreshSessionsAndSync}
        />
        {currentSid !== 'new' ? (
          <IconButton
            icon="download"
            label="同步并翻译最新回复"
            tooltip="立即从原生 Chat 读取最新英文输出并译回源语言"
            disabled={isSyncing}
            onPress={manualSyncCurrentSession}
          />
        ) : null}
      </Row>

      {currentSid === 'new' ? (
        <Select
          label="选择要启动的智能体 (纯英文原生 Chat)"
          value={newAgent}
          options={[
            { value: 'claude', label: 'Claude Code（原生 Chat）' },
            { value: 'antigravity', label: 'Antigravity（原生 Chat）' },
            { value: 'codex', label: 'Codex（原生 Chat）' }
          ]}
          onChange={(val) => set(selectedNewAgent, val)}
        />
      ) : null}

      <Separator />

      <Row justify="between" align="center" wrap>
        <Text size="xs" weight="semibold" muted>
          对话输出与历史 {totalCount > 0 ? `(${totalCount} 条)` : ''}
        </Text>
        <Row gap="xs" align="center" wrap>
          {isModelWorking ? (
            <Row gap="xs" align="center">
              <Spinner label="模型英文推理中" labelHidden />
              <Badge tone="warning">英文推理中，完成后自动回译…</Badge>
            </Row>
          ) : null}
          {currentSid !== 'new' ? (
            <Row gap="xs" align="center">
              {isBackfilling ? <Spinner label="正在对比补译最近 100 条记录…" labelHidden /> : null}
              <Button
                size="xs"
                variant="outline"
                icon="search"
                tooltip="读取当前会话最近 100 条记录，与插件已翻译历史幂等对比并补译所有未翻译的已完成回复"
                disabled={isBackfilling || isSyncing}
                onPress={handleBackfillCurrentSession}
              >
                {isBackfilling ? '对比补译中…' : '对比补译'}
              </Button>
            </Row>
          ) : null}
        </Row>
      </Row>

      {isLoadingPage && (!currentConv || currentConv.messages.length === 0) ? (
        <Row gap="xs" align="center">
          <Spinner label="正在加载会话历史…" />
          <Text size="xs" muted>
            正在按页加载会话历史…
          </Text>
        </Row>
      ) : !currentConv || currentConv.messages.length === 0 ? (
        <Box padding="md" border radius="md" background="muted">
          <EmptyState
            icon={liveSession?.isBot ? 'bot' : 'globe'}
            title={
              currentSid === 'new'
                ? '准备就绪：纯英文隔离对话'
                : liveSession?.isBot
                  ? 'Bot 会话：译后粘贴交接 + 自动回译'
                  : '暂无记录（点击右上角下载图标可翻译已有回复）'
            }
            description={
              currentSid === 'new'
                ? '在下方输入内容并点击发送，插件会先用 Qwen-MT 译为纯英文再拉起原生 Chat，模型全程 0% 接触源语言。'
                : liveSession?.isBot
                  ? '当前 Orca 暂未向插件开放 Bot 普通人类对话直发接口。在下方输入母语点击按钮，插件会先译为纯英文并复制供你粘贴到原生 Bot 输入框发送；Bot 回复英文后将在此自动译回母语。'
                  : '在下方继续输入追问即可直接投递到当前标签页。'
            }
          />
        </Box>
      ) : (
        <Box scroll="y" maxHeight={380} gap="sm" padding="xs" border radius="md">
          {(() => {
            // Chronological order. The latest turn (last user message and the replies after it, at most
            // LATEST_TURN_MAX_MESSAGES) is shown; everything older is folded above it, so the newest
            // messages are in view when the panel opens.
            const list = renderedMessages.list
            let lastUserIdx = -1
            for (let i = list.length - 1; i >= 0; i--) {
              if (list[i].role === 'user') {
                lastUserIdx = i
                break
              }
            }
            const tailStart = Math.max(lastUserIdx, list.length - LATEST_TURN_MAX_MESSAGES, 0)
            const folded = list.slice(0, tailStart)
            const latest = list.slice(tailStart)
            const unloadedCount = hasEarlier ? (currentConv.windowStartIndex ?? 0) : 0
            const olderCount = folded.length + unloadedCount
            const olderOpen = Boolean(read(olderMessagesOpenAtom)[currentSid])

            const loadEarlier = hasEarlier ? (
              <Row key="load-earlier" justify="center">
                <Button
                  size="xs"
                  variant="outline"
                  icon="expand"
                  disabled={isLoadingPage}
                  onPress={() => handleLoadEarlierMessages(currentSid)}
                >
                  {isLoadingPage
                    ? '正在加载更早记录…'
                    : `加载更早历史消息（还有 ${currentConv.windowStartIndex ?? 0} 条）`}
                </Button>
              </Row>
            ) : null

            return [
              olderCount > 0 ? (
                <Collapsible
                  key="older-messages"
                  title={`更早的 ${olderCount} 条消息`}
                  description={olderOpen ? undefined : '点击展开查看'}
                  open={olderOpen}
                  onChange={(open) =>
                    set(olderMessagesOpenAtom, { ...read(olderMessagesOpenAtom), [currentSid]: open })
                  }
                >
                  <Stack gap="sm">
                    {loadEarlier}
                    {folded.map((msg) => renderMessageCard(currentSid, msg))}
                  </Stack>
                </Collapsible>
              ) : null,
              ...latest.map((msg) => renderMessageCard(currentSid, msg))
            ]
          })()}
        </Box>
      )}

      {(() => {
        const handoff = currentSid !== 'new' ? read(botHandoffsBySessionAtom)[currentSid] : undefined
        if (!handoff) return null
        const isCopying = read(copyingBotSessionIdsAtom).includes(currentSid)
        const previewLimit = 15_800
        const isPreviewCapped =
          Boolean(handoff.englishTruncated) || handoff.englishText.length > previewLimit
        const safePreview =
          handoff.englishText.length > previewLimit
            ? `${handoff.englishText.slice(0, previewLimit)}\n…`
            : handoff.englishText
        const targetLabel = handoff.botName ? `Bot「${handoff.botName}」` : '当前 Bot 会话'

        return (
          <Box padding="sm" gap="xs" border="accent" radius="md" background="card">
            <Row justify="between" align="center" wrap>
              <Row gap="xs" align="center">
                <Badge tone="accent">Bot 译文交接</Badge>
                <Badge tone={handoff.copied ? 'success' : 'warning'}>
                  {handoff.copied ? '已复制到剪贴板' : '待复制'}
                </Badge>
              </Row>
              <RelativeTime at={handoff.createdAt} format="short" muted />
            </Row>
            <Text size="xs">
              当前宿主暂未开放 {targetLabel} 的普通人类对话直发接口（本消息未假装发送、未写入已发历史，也不会降级为 status/question/handoff 编排请求）。请切到原生 Bot 输入框按 Ctrl+V 粘贴发送；发送后本面板会自动把 Bot 的英文回复译回母语。
            </Text>
            {handoff.copyError ? (
              <Text size="xs" tone="warning">
                自动复制提示：{handoff.copyError}
              </Text>
            ) : null}
            <Textarea
              label={
                isPreviewCapped
                  ? '纯英文译文预览（超长内容点击下方“一键复制纯英文译文”可无损复制全文）'
                  : '纯英文译文（可直接全选复制或点击下方按钮一键复制）'
              }
              rows={4}
              value={safePreview}
            />
            <Row justify="between" align="center" wrap>
              <Row gap="xs" wrap>
                <Button
                  size="xs"
                  tone="accent"
                  icon="copy"
                  disabled={isCopying}
                  onPress={() => handleCopyBotHandoff(currentSid)}
                >
                  {isCopying ? '正在复制…' : '一键复制纯英文译文'}
                </Button>
                {draft ? (
                  <Button
                    size="xs"
                    variant="outline"
                    icon="delete"
                    onPress={() => setSessionDraft(currentSid, '', { flushNow: true })}
                  >
                    清空输入草稿
                  </Button>
                ) : null}
              </Row>
              <Button
                size="xs"
                variant="ghost"
                icon="close"
                onPress={() => dismissBotHandoff(currentSid)}
              >
                收起译文卡片
              </Button>
            </Row>
          </Box>
        )
      })()}

      <Separator />

      <Textarea
        label="输入内容"
        placeholder={
          liveSession?.isBot
            ? '在这里输入给 Bot 的内容（支持代码块 ``` 保护）… 按 Ctrl+Enter 生成纯英文译文并复制'
            : '在这里输入需求（支持代码块 ``` 保护）… 按 Ctrl+Enter 或点击下方“翻译并发送”'
        }
        rows={4}
        value={draft}
        disabled={isSendingCurrent}
        onChange={(val) => setSessionDraft(currentSid, val)}
        onSubmit={() => {
          void handleSend()
        }}
      />

      <Row justify="between" align="center" wrap>
        <Button
          tone="accent"
          icon={liveSession?.isBot ? 'copy' : 'play'}
          disabled={isSendingCurrent || !draft.trim()}
          onPress={handleSend}
        >
          {liveSession?.isBot
            ? isSendingCurrent
              ? '正在译为纯英文…'
              : '译为英文并复制（交接原生输入框）'
            : isSendingCurrent
              ? '正在译为英文并发送…'
              : '翻译并发送'}
        </Button>
        {currentSid !== 'new' && (currentConv || currentSummary) ? (
          <Button
            variant="ghost"
            size="xs"
            tone="danger"
            icon="delete"
            tooltip="仅清除侧边栏中的本地历史记录，不关闭左侧原生 Chat"
            onPress={() => handleDeleteHistory(currentSid)}
          >
            清空此记录
          </Button>
        ) : null}
      </Row>
    </Stack>
  )
}

function renderHistoryTab() {
  const conversations = read(conversationsAtom)
  const summaries = read(conversationSummariesAtom)
  const sessions = read(sessionsAtom)
  const liveIds = new Set(sessions.map((s) => s.orcaSessionId))

  const summaryById = new Map<string, ConversationSummary>()
  for (const s of summaries) {
    summaryById.set(s.sessionId, s)
  }
  for (const conv of Object.values(conversations)) {
    const lastMsg = conv.messages[conv.messages.length - 1]
    const existing = summaryById.get(conv.sessionId)
    summaryById.set(conv.sessionId, {
      sessionId: conv.sessionId,
      environment: conv.environment,
      title: conv.title,
      agent: conv.agent,
      workspace: conv.workspace,
      kind: conv.kind,
      updatedAt: Math.max(conv.updatedAt, existing?.updatedAt ?? 0),
      messageCount: conv.totalMessageCount ?? existing?.messageCount ?? conv.messages.length,
      lastMessageRole: lastMsg?.role ?? existing?.lastMessageRole,
      lastMessagePreview: lastMsg
        ? lastMsg.sourceText.replace(/\s+/g, ' ').slice(0, 80)
        : existing?.lastMessagePreview
    })
  }

  const list = Array.from(summaryById.values()).sort((a, b) => b.updatedAt - a.updatedAt)

  if (list.length === 0) {
    return (
      <EmptyState
        icon="book"
        title="暂无历史对话"
        description="你在侧边栏发送和自动翻译的所有对话都会持久化保存在本地，重启 Orca 后依然可随时查阅。"
      />
    )
  }

  return (
    <Stack gap="sm">
      <Text size="xs" muted>
        共保存 {list.length} 个会话的历史记录（跨重启无损持久化保存在本地插件存储中）：
      </Text>
      <Box scroll="y" maxHeight={480} gap="sm">
        {list.map((item) => {
          const isOnline = liveIds.has(item.sessionId)
          return (
            <Box
              key={item.sessionId}
              padding="sm"
              gap="xs"
              border
              radius="md"
              background="card"
            >
              <Row justify="between" align="center">
                <Row gap="xs" align="center">
                  <Badge tone={isOnline ? 'success' : 'neutral'}>
                    {isOnline ? '在线' : '已归档'}
                  </Badge>
                  <Badge tone="accent">{item.agent}</Badge>
                </Row>
                <RelativeTime at={item.updatedAt} format="short" muted />
              </Row>
              <Text weight="semibold" size="sm" truncate>
                {item.title}
              </Text>
              {item.lastMessagePreview ? (
                <Text size="xs" muted truncate>
                  {item.lastMessageRole === 'user' ? '我：' : 'Agent：'}
                  {item.lastMessagePreview}
                </Text>
              ) : null}
              <Row justify="between" align="center">
                <Text size="xs" muted>
                  {item.messageCount} 条消息 · 工作区 {item.workspace}
                </Text>
                <Row gap="xs">
                  <Button
                    size="xs"
                    variant="outline"
                    icon="open-external"
                    onPress={() => {
                      selectAndSyncSession(item.sessionId)
                      set(activeTab, 'chat')
                    }}
                  >
                    查看对话
                  </Button>
                  <IconButton
                    size="xs"
                    variant="ghost"
                    tone="danger"
                    icon="delete"
                    label={`删除会话 ${item.title} 的历史记录`}
                    onPress={() => handleDeleteHistory(item.sessionId)}
                  />
                </Row>
              </Row>
            </Box>
          )
        })}
      </Box>
    </Stack>
  )
}

function renderSettingsTab() {
  const cfg = read(configAtom)
  const apiKeyDraft = read(apiKeyInputAtom)
  const baseUrlDraft = read(baseUrlInputAtom)
  const csvPathDraft = read(csvPathInputAtom)
  const isSaving = read(savingSettingsAtom)
  const isTesting = read(testingApiAtom)

  if (!cfg) {
    return <Spinner label="正在加载配置…" />
  }

  const keySourceLabel =
    cfg.keySource === 'keyring'
      ? '系统加密密钥环'
      : cfg.keySource === 'memory'
        ? '本次会话内存'
        : 'CSV 导入'

  return (
    <Stack gap="sm">
      <Box padding="sm" gap="xs" border radius="md" background="card">
        <Row justify="between" align="center">
          <Text weight="semibold" size="sm">
            Qwen-MT 密钥状态
          </Text>
          <Badge
            tone={
              cfg.hasApiKey
                ? cfg.keySource === 'memory'
                  ? 'warning'
                  : 'success'
                : cfg.apiKeyRequired === false
                  ? 'success'
                  : 'danger'
            }
          >
            {cfg.hasApiKey
              ? `已就绪 (${keySourceLabel})`
              : cfg.apiKeyRequired === false
                ? '本地服务，无需密钥'
                : '未配置'}
          </Badge>
        </Row>
        {cfg.hasApiKey ? (
          <Row justify="between" align="center">
            <Text size="xs" muted>
              当前生效密钥：{cfg.maskedApiKey}
            </Text>
            <Button
              size="xs"
              variant="ghost"
              tone="danger"
              icon="delete"
              disabled={isSaving}
              onPress={() => handleSaveSettings({ clearApiKey: true })}
            >
              清除已存密钥
            </Button>
          </Row>
        ) : null}
      </Box>

      {cfg.secretsProtection === 'unavailable' ? (
        <Callout tone="warning" icon="warning" title="系统加密密钥环不可用">
          <Text size="xs">
            当前操作系统的加密凭据库不可用，保存或导入的密钥仅在本次 Worker 运行内存中有效，不会明文落盘。
          </Text>
        </Callout>
      ) : null}

      <Select
        label="翻译模型"
        value={cfg.model}
        options={[
          { value: 'qwen-mt-flash', label: 'qwen-mt-flash（推荐：快速高质量）' },
          { value: 'qwen-mt-plus', label: 'qwen-mt-plus（最高专业技术质量）' },
          { value: 'qwen-mt-lite', label: 'qwen-mt-lite（极速低延迟）' },
          { value: LOCAL_HY_MT_MODEL, label: 'hy-mt3（本地 Hy-MT3，无需密钥）' }
        ]}
        onChange={(val) => {
          // Switching between the cloud and the local model also moves the Base URL with it.
          const toLocal = val === LOCAL_HY_MT_MODEL
          const baseUrl =
            toLocal && cfg.baseUrl !== LOCAL_HY_MT_BASE_URL
              ? LOCAL_HY_MT_BASE_URL
              : !toLocal && cfg.baseUrl === LOCAL_HY_MT_BASE_URL
                ? CLOUD_QWEN_MT_BASE_URL
                : undefined
          if (baseUrl) set(baseUrlInputAtom, baseUrl)
          void handleQuickConfigPatch({ model: val, baseUrl })
        }}
      />

      <Select
        label="我的源语言 (Source Language)"
        value={cfg.sourceLang}
        options={[
          { value: 'Chinese', label: '简体中文 (Chinese)' },
          { value: 'Traditional Chinese', label: '繁體中文 (Traditional Chinese)' },
          { value: 'Japanese', label: '日本語 (Japanese)' },
          { value: 'Korean', label: '한국어 (Korean)' },
          { value: 'French', label: 'Français (French)' },
          { value: 'German', label: 'Deutsch (German)' },
          { value: 'Spanish', label: 'Español (Spanish)' },
          { value: 'Russian', label: 'Русский (Russian)' }
        ]}
        onChange={(val) => handleQuickConfigPatch({ sourceLang: val })}
      />

      <Select
        label="新建对话默认智能体"
        value={cfg.defaultAgent}
        options={[
          { value: 'claude', label: 'Claude Code' },
          { value: 'antigravity', label: 'Antigravity' },
          { value: 'codex', label: 'Codex' }
        ]}
        onChange={(val) => {
          set(selectedNewAgent, val)
          void handleQuickConfigPatch({ defaultAgent: val })
        }}
      />

      <Input
        label="OpenAI 兼容接口地址 (Base URL)"
        value={baseUrlDraft}
        placeholder="https://dashscope.aliyuncs.com/compatible-mode/v1"
        onChange={(val) => set(baseUrlInputAtom, val)}
      />

      <Input
        label="手动更新 API Key（留空则保持现有密钥）"
        type="password"
        value={apiKeyDraft}
        placeholder="sk-..."
        onChange={(val) => set(apiKeyInputAtom, val)}
      />

      <Input
        label="API Key CSV 文件路径（可选，仅点击下方导入时读取）"
        value={csvPathDraft}
        placeholder="可选：本地百炼 API Key CSV 文件路径"
        onChange={(val) => set(csvPathInputAtom, val)}
      />

      <Switch
        label="拦截 Orca Orchestration 跨 Agent 调度并自动译为英语（失败不放行）"
        checked={cfg.translateOrchestrationHook}
        onChange={(checked) => handleQuickConfigPatch({ translateOrchestrationHook: checked })}
      />

      <Row gap="xs" wrap>
        <Button
          tone="accent"
          icon="check"
          disabled={isSaving}
          onPress={() => handleSaveSettings()}
        >
          {isSaving ? '保存中…' : '保存设置'}
        </Button>
        <Button
          variant="outline"
          icon="upload"
          disabled={isSaving}
          onPress={() => handleSaveSettings({ importFromCsv: true })}
        >
          从 CSV 导入密钥
        </Button>
        <Button
          variant="outline"
          icon="zap"
          disabled={isTesting}
          onPress={handleTestApi}
        >
          {isTesting ? '测试中…' : '测试翻译 API'}
        </Button>
      </Row>
    </Stack>
  )
}

export default function Panel() {
  const isLoading = read(loadingInitialAtom)
  const tab = read(activeTab)
  const errText = read(errorBannerAtom)
  const warnText = read(warningBannerAtom)
  const infoText = read(infoBannerAtom)

  if (panelVisibleAtomRef) {
    const isVisible = read(panelVisibleAtomRef)
    if (isVisible && !lastObservedPanelVisible) {
      lastObservedPanelVisible = true
      queueMicrotask(() => {
        const sid = read(selectedSessionId)
        if (sid && sid !== 'new' && !read(loadingInitialAtom)) {
          triggerAutoSyncForSession(sid)
        }
      })
    } else if (!isVisible && lastObservedPanelVisible) {
      lastObservedPanelVisible = false
      if (dirtyDraftUpdates.size > 0) {
        queueMicrotask(() => {
          void flushDraftsToWorker()
        })
      }
    }
  }

  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Heading level={2}>双语 Agent 助手</Heading>
        <Badge tone="accent">100% EN Context</Badge>
      </Row>

      {errText ? (
        <Callout tone="danger" icon="error" title="操作提示">
          <Text size="xs">{errText}</Text>
        </Callout>
      ) : null}

      {warnText ? (
        <Callout tone="warning" icon="warning" title="密钥存储提示">
          <Text size="xs">{warnText}</Text>
        </Callout>
      ) : null}

      {infoText ? (
        <Callout tone="success" icon="check">
          <Text size="xs">{infoText}</Text>
        </Callout>
      ) : null}

      {isLoading ? (
        <Row gap="xs" align="center">
          <Spinner label="正在连接后台翻译服务…" />
          <Text size="xs" muted>
            正在连接后台翻译服务…
          </Text>
        </Row>
      ) : (
        <Tabs
          label="双语助手视图切换"
          value={tab}
          onChange={(nextTab) => {
            if (dirtyDraftUpdates.size > 0) {
              void flushDraftsToWorker()
            }
            set(activeTab, nextTab)
            set(errorBannerAtom, '')
            set(infoBannerAtom, '')
          }}
        >
          <Tab value="chat" label="对话" icon="globe">
            {renderChatTab()}
          </Tab>
          <Tab value="history" label="历史记录" icon="book">
            {renderHistoryTab()}
          </Tab>
          <Tab value="settings" label="翻译设置" icon="settings">
            {renderSettingsTab()}
          </Tab>
        </Tabs>
      )}
    </Stack>
  )
}
