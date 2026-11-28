// Worker entry (`main` in orca-plugin.json).
// Guarantees zero source-language leakage to the LLM (including fail-closed `agent.prompt.before`),
// serializes conversation storage mutations with delete-epoch fencing, tracks multi-turn & sliding-window
// assistant replies without dropping identical short replies, bounds polling retries with panel feedback,
// and windows/shards large histories so `panels.post` (256 KiB) and `plugin.request` (1 MiB) never overflow.
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  stripUndefined,
  type BilingualMessage,
  type ConversationRecord,
  type ConversationSummary,
  type FullStateSnapshot,
  type SessionSummary,
  type SyncCursor,
  type SyncErrorNotice,
  type TranslatorConfigView
} from './protocol'
import {
  containsNonAsciiLanguage,
  defaultHttpPostJson,
  parseBailianCsv,
  sanitizeSensitiveText,
  translateMarkdown,
  type HttpPostJsonFn
} from './translator'
import {
  createNoopOrcaCliAdapter,
  createOrcaCliAdapter,
  isOfflineCheckProcess,
  PANEL_ID,
  PLUGIN_ID,
  type OrcaCliAdapter,
  type ReadChatEntry
} from './orca-cli'

const STORAGE_CONVERSATIONS_KEY = 'bilingualConversationsV1'
const STORAGE_OVERFLOW_PREFIX = 'bilingualConvOverflowV1:'
const SECRET_API_KEY = 'dashscopeApiKey'
const STATUS_BAR_ID = 'bilingual-status'

export const DEFAULT_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
export const DEFAULT_CSV_PATH = ''

const MAX_WINDOW_TOKENS = 120
const MAX_POLL_RETRIES = 3

// Strict IPC & storage byte budgets (Orca caps `panels.post` at 256 KiB and `plugin.request` at 1 MiB)
export const MAX_PANEL_POST_BYTES = 200 * 1024
const MAX_UPDATED_CONV_POST_BYTES = 92 * 1024
export const MAX_PANEL_REQUEST_BYTES = 750 * 1024
const MAX_CONV_PAGE_BYTES = 450 * 1024
const MAX_STORAGE_INLINE_CONV_BYTES = 192 * 1024
const MAX_STORAGE_OVERFLOW_PAGE_BYTES = 180 * 1024

export type WorkerDeps = {
  cli?: OrcaCliAdapter
  httpPostJson?: HttpPostJsonFn
  readCsvFile?: (filePath: string) => string | null
  pollIntervalMs?: number
  maxPollRetries?: number
  hookTimeoutMs?: number
  modulePath?: string
}

let activeCleanup: (() => void) | null = null

function utf8ByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function maskKey(key: string): string {
  if (!key) return ''
  if (key.length <= 12) return `${key.slice(0, 3)}***`
  return `${key.slice(0, 8)}...${key.slice(-4)}`
}

/** SHA-1 content digest for message tokens. */
export function hashAssistantText(text: string): string {
  return createHash('sha1').update(text.trim()).digest('hex').slice(0, 20)
}

/**
 * Longest suffix of `prev` that equals a prefix of `curr`.
 * Used to align sliding `--limit 100` windows without dropping repeated replies in later turns.
 */
export function findSuffixPrefixOverlap(prev: readonly string[], curr: readonly string[]): number {
  const maxK = Math.min(prev.length, curr.length)
  for (let k = maxK; k >= 1; k--) {
    let match = true
    const offset = prev.length - k
    for (let i = 0; i < k; i++) {
      if (prev[offset + i] !== curr[i]) {
        match = false
        break
      }
    }
    if (match) return k
  }
  return 0
}

/** Extracts UUID from `structured-agent-session-<uuid>:<tabId>` pane keys. */
function extractOrcaSessionIdFromPaneKey(paneKey?: string): string | null {
  if (!paneKey) return null
  const m = /^structured-agent-session-([0-9a-f]{8}-[0-9a-f-]{27}):/i.exec(paneKey.trim())
  return m ? m[1] : null
}

/** True when text is already predominantly CJK and target language is Chinese (avoids wasted self-translation). */
function isAlreadyChineseText(text: string, targetLang: string): boolean {
  if (targetLang !== 'Chinese' && targetLang !== 'Traditional Chinese') return false
  const stripped = text.replace(/```[\s\S]*?```/g, '')
  const cjkMatches = stripped.match(/[\u4e00-\u9fff]/g)
  const latinMatches = stripped.match(/[A-Za-z]/g)
  const cjkCount = cjkMatches ? cjkMatches.length : 0
  const latinCount = latinMatches ? latinMatches.length : 0
  return cjkCount >= 12 && cjkCount * 2 > latinCount
}

function generateId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}

function isPermanentSessionGoneError(err: unknown): boolean {
  const msg = String(err ?? '')
  return /no agent\b|unknown session|session.*not found|invalid.*session/i.test(msg)
}

/**
 * Cleans legacy adjacent duplicates ONLY on v0.1.0 records that do not yet have `syncCursor`,
 * resetting `prevAssistantHash` on every `user` message so identical replies in separate turns are never dropped.
 */
function normalizeLegacyConversationRecord(conv: ConversationRecord): {
  record: ConversationRecord
  cleaned: boolean
} {
  if (conv.syncCursor) {
    return { cleaned: false, record: conv }
  }

  const hashSet = new Set<string>(conv.seenAssistantHashes ?? [])
  const dedupedMessages: BilingualMessage[] = []
  let prevAssistantHashInSameTurn = ''
  let cleaned = false

  for (const msg of conv.messages ?? []) {
    if (msg.role === 'user') {
      prevAssistantHashInSameTurn = ''
      dedupedMessages.push(msg)
      continue
    }
    const h = hashAssistantText(msg.englishText || msg.sourceText)
    hashSet.add(h)
    if (h === prevAssistantHashInSameTurn) {
      cleaned = true
      continue
    }
    prevAssistantHashInSameTurn = h
    dedupedMessages.push(msg)
  }

  const nextHashes = Array.from(hashSet).slice(-200)
  if (
    cleaned ||
    !conv.seenAssistantHashes ||
    conv.seenAssistantHashes.length !== nextHashes.length
  ) {
    return {
      cleaned: true,
      record: {
        ...conv,
        seenAssistantHashes: nextHashes,
        messages: dedupedMessages
      }
    }
  }
  return { cleaned: false, record: conv }
}

type CompletedEntryItem = {
  role: 'user' | 'assistant'
  text: string
  hash: string
  token: string
  entryIndex: number
}

function extractCompletedMessages(
  entries: readonly ReadChatEntry[],
  isStillWorking: boolean
): CompletedEntryItem[] {
  const out: CompletedEntryItem[] = []
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    if (entry.kind !== 'message' || (entry.role !== 'user' && entry.role !== 'assistant')) {
      continue
    }
    const text = (entry.text ?? '').trim()
    if (!text) continue
    if (entry.role === 'assistant' && isStillWorking && i === entries.length - 1) {
      continue
    }
    const hash = hashAssistantText(text)
    out.push({
      role: entry.role,
      text,
      hash,
      token: `${entry.role === 'user' ? 'u' : 'a'}:${hash}`,
      entryIndex: i
    })
  }
  return out
}

function makeConversationSummary(conv: ConversationRecord): ConversationSummary {
  const total = conv.totalMessageCount ?? conv.messages.length
  const lastMsg = conv.messages[conv.messages.length - 1]
  return stripUndefined({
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
  })
}

function projectMessageForWire(msg: BilingualMessage, maxTextBytes: number): BilingualMessage {
  // Panel renders `sourceText`; keep `englishText` compact on wire while storage retains 100% lossless text.
  const compactEnglish =
    msg.englishText.length > 512 ? `${msg.englishText.slice(0, 512)}…` : msg.englishText
  const candidate: BilingualMessage = {
    ...msg,
    englishText: compactEnglish
  }
  if (utf8ByteLength(candidate) <= maxTextBytes) {
    return candidate
  }

  const notice =
    '\n\n> *(此条超长消息完整内容已无损保存在本地存储，当前面板预览已按通道上限截断)*'
  const targetChars = Math.max(256, Math.floor((maxTextBytes - 1024) / 3))
  return {
    ...msg,
    englishText: '',
    sourceText: `${msg.sourceText.slice(0, targetChars)}${notice}`
  }
}

/**
 * Produces a byte-budgeted window of `conv` so IPC payloads (`panels.post` <= 256 KiB,
 * `plugin.request` <= 1 MiB) never throw `too_large`, without modifying or dropping stored history.
 */
export function sliceConversationWindow(
  conv: ConversationRecord,
  options: {
    beforeIndex?: number
    maxBytes: number
    maxMessages?: number
  }
): ConversationRecord {
  const fullMessages = conv.messages ?? []
  const total = fullMessages.length
  const endIndex =
    options.beforeIndex !== undefined
      ? Math.min(Math.max(0, options.beforeIndex), total)
      : total
  const maxMessages = options.maxMessages ?? 80
  const perMessageCap = Math.max(8 * 1024, options.maxBytes - 4096)

  const selectedReversed: BilingualMessage[] = []
  let usedBytes = 1024 // envelope overhead

  for (let i = endIndex - 1; i >= 0 && selectedReversed.length < maxMessages; i--) {
    const projected = projectMessageForWire(fullMessages[i], perMessageCap)
    const itemBytes = utf8ByteLength(projected) + 2
    if (selectedReversed.length > 0 && usedBytes + itemBytes > options.maxBytes) {
      break
    }
    selectedReversed.push(projected)
    usedBytes += itemBytes
  }

  selectedReversed.reverse()
  const startIndex = endIndex - selectedReversed.length

  return stripUndefined({
    sessionId: conv.sessionId,
    environment: conv.environment,
    title: conv.title,
    agent: conv.agent,
    workspace: conv.workspace,
    kind: conv.kind,
    updatedAt: conv.updatedAt,
    syncedAssistantCount: conv.syncedAssistantCount,
    lastAssistantSignature: conv.lastAssistantSignature,
    messages: selectedReversed,
    totalMessageCount: total,
    windowStartIndex: startIndex,
    hasEarlierMessages: startIndex > 0
  })
}

function partitionMessagesByBytes(
  messages: readonly BilingualMessage[],
  maxChunkBytes: number
): BilingualMessage[][] {
  if (messages.length === 0) return []
  const pages: BilingualMessage[][] = []
  let current: BilingualMessage[] = []
  let currentBytes = 2

  for (const msg of messages) {
    const msgBytes = utf8ByteLength(msg) + 2
    if (current.length > 0 && currentBytes + msgBytes > maxChunkBytes) {
      pages.push(current)
      current = [msg]
      currentBytes = msgBytes + 2
    } else {
      current.push(msg)
      currentBytes += msgBytes
    }
  }
  if (current.length > 0) pages.push(current)
  return pages
}

export function createWorkerRuntime(orca: OrcaWorkerApi, deps: WorkerDeps = {}) {
  const cli =
    deps.cli ??
    (isOfflineCheckProcess()
      ? createNoopOrcaCliAdapter()
      : createOrcaCliAdapter({ modulePath: deps.modulePath }))
  const postFn = deps.httpPostJson ?? defaultHttpPostJson
  const readCsv =
    deps.readCsvFile ??
    ((filePath: string) => {
      try {
        return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null
      } catch {
        return null
      }
    })
  const pollIntervalMs = deps.pollIntervalMs ?? 2500
  const maxPollRetries = deps.maxPollRetries ?? MAX_POLL_RETRIES
  const hookTimeoutMs = deps.hookTimeoutMs ?? 1750

  let inMemoryApiKey: string | null = null
  let lastSecretWarning: string | undefined
  let lastEventOrcaSessionId: string | null = null
  const knownSessionIds = new Set<string>()
  const activeWatchingSessions = new Set<string>()
  const syncingLocks = new Set<string>()
  const sessionDeleteEpoch = new Map<string, number>()
  const deletedSessionBaselines = new Map<string, string[]>()
  const pollRetryState = new Map<
    string,
    { attempts: number; nextRetryAt: number; lastError: string }
  >()

  let storageChain: Promise<unknown> = Promise.resolve()
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let focusPollTimer: ReturnType<typeof setInterval> | null = null
  let lastBroadcastFocusKey = ''
  let disposed = false

  function withStorageLock<T>(task: () => Promise<T>): Promise<T> {
    const next = storageChain.then(task, task)
    storageChain = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  /**
   * Reads `bilingualConversationsV1` and seamlessly reassembles any overflow message pages,
   * preserving 100% of existing and large multi-megabyte histories without loss.
   */
  async function loadConversationsUnlocked(): Promise<Record<string, ConversationRecord>> {
    const raw = await orca.storage.get(STORAGE_CONVERSATIONS_KEY)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {}
    }
    const inputMap = raw as unknown as Record<string, ConversationRecord>
    const outMap: Record<string, ConversationRecord> = {}
    let anyLegacyCleaned = false

    for (const [sid, rawConv] of Object.entries(inputMap)) {
      if (!rawConv || typeof rawConv !== 'object') continue
      let fullMessages = Array.isArray(rawConv.messages) ? [...rawConv.messages] : []

      if (Array.isArray(rawConv.overflowPageKeys) && rawConv.overflowPageKeys.length > 0) {
        const pageValues = await Promise.all(
          rawConv.overflowPageKeys.map((key) => orca.storage.get(key).catch(() => null))
        )
        const olderMessages: BilingualMessage[] = []
        for (const page of pageValues) {
          if (Array.isArray(page)) {
            olderMessages.push(...(page as unknown as BilingualMessage[]))
          }
        }
        fullMessages = [...olderMessages, ...fullMessages]
      }

      const hydrated: ConversationRecord = {
        ...rawConv,
        messages: fullMessages,
        totalMessageCount: fullMessages.length,
        windowStartIndex: 0,
        hasEarlierMessages: false
      }
      const norm = normalizeLegacyConversationRecord(hydrated)
      outMap[sid] = norm.record
      if (norm.cleaned) anyLegacyCleaned = true
    }

    if (anyLegacyCleaned) {
      await saveConversationsUnlocked(outMap).catch(() => undefined)
    }
    return outMap
  }

  /**
   * Saves all conversations losslessly: normal-sized sessions stay inline in `bilingualConversationsV1`,
   * while oversized sessions spill older message chunks into `bilingualConvOverflowV1:<sid>:<idx>`.
   */
  async function saveConversationsUnlocked(
    map: Record<string, ConversationRecord>
  ): Promise<void> {
    const existingKeys = await orca.storage.keys().catch(() => [] as string[])
    const desiredOverflowKeys = new Set<string>()
    const rootOut: Record<string, ConversationRecord> = {}

    for (const [sid, conv] of Object.entries(map)) {
      const fullMessages = conv.messages ?? []
      const cleanRecord: ConversationRecord = {
        ...conv,
        messages: fullMessages,
        totalMessageCount: fullMessages.length,
        windowStartIndex: undefined,
        hasEarlierMessages: undefined,
        overflowPageKeys: undefined
      }

      if (utf8ByteLength(cleanRecord) <= MAX_STORAGE_INLINE_CONV_BYTES) {
        rootOut[sid] = cleanRecord
      } else {
        const pages = partitionMessagesByBytes(fullMessages, MAX_STORAGE_OVERFLOW_PAGE_BYTES)
        const tailMessages = pages.length > 0 ? pages[pages.length - 1] : []
        const olderPages = pages.slice(0, -1)
        const pageKeys: string[] = []

        for (let idx = 0; idx < olderPages.length; idx++) {
          const pageKey = `${STORAGE_OVERFLOW_PREFIX}${sid}:${idx}`
          pageKeys.push(pageKey)
          desiredOverflowKeys.add(pageKey)
          await orca.storage.set(
            pageKey,
            stripUndefined(olderPages[idx]) as unknown as Parameters<typeof orca.storage.set>[1]
          )
        }

        rootOut[sid] = {
          ...cleanRecord,
          messages: tailMessages,
          totalMessageCount: fullMessages.length,
          overflowPageKeys: pageKeys.length > 0 ? pageKeys : undefined
        }
      }
    }

    await orca.storage.set(
      STORAGE_CONVERSATIONS_KEY,
      stripUndefined(rootOut) as unknown as Parameters<typeof orca.storage.set>[1]
    )

    // Clean up obsolete overflow keys (including deleted conversations or compacted pages)
    for (const key of existingKeys) {
      if (key.startsWith(STORAGE_OVERFLOW_PREFIX) && !desiredOverflowKeys.has(key)) {
        await orca.storage.delete(key).catch(() => undefined)
      }
    }
  }

  function buildSummaries(map: Record<string, ConversationRecord>): ConversationSummary[] {
    return Object.values(map)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 200)
      .map(makeConversationSummary)
  }

  function postStateUpdatedSafe(
    payload: Parameters<typeof orca.panels.post<'bilingual.stateUpdated'>>[1]
  ): void {
    const candidate = { ...payload }
    if (candidate.updatedConversation) {
      candidate.updatedConversation = sliceConversationWindow(candidate.updatedConversation, {
        maxBytes: MAX_UPDATED_CONV_POST_BYTES
      })
    }
    if (candidate.conversations) {
      const windowedMap: Record<string, ConversationRecord> = {}
      let mapBytes = 2
      const ordered = Object.values(candidate.conversations).sort(
        (a, b) => b.updatedAt - a.updatedAt
      )
      for (const conv of ordered) {
        const win = sliceConversationWindow(conv, { maxBytes: 48 * 1024, maxMessages: 40 })
        const entryBytes = utf8ByteLength(win) + conv.sessionId.length + 6
        if (mapBytes + entryBytes > 110 * 1024) {
          // Drop bulk `conversations` map on broadcast when large; panel uses `updatedConversation` + `conversationSummaries`
          delete candidate.conversations
          break
        }
        windowedMap[conv.sessionId] = win
        mapBytes += entryBytes
      }
      if (candidate.conversations) {
        candidate.conversations = windowedMap
      }
    }

    if (utf8ByteLength(candidate) > MAX_PANEL_POST_BYTES) {
      delete candidate.conversations
    }
    if (utf8ByteLength(candidate) > MAX_PANEL_POST_BYTES && candidate.conversationSummaries) {
      candidate.conversationSummaries = candidate.conversationSummaries.slice(0, 60)
    }

    orca.panels.post('bilingual.stateUpdated', stripUndefined(candidate))
  }

  async function readSecretsProtection(): Promise<'os-keyring' | 'unavailable'> {
    if (!orca.host.has('secrets.protection')) return 'os-keyring'
    try {
      const res = await orca.host.call('secrets.protection')
      return res.status === 'unavailable' ? 'unavailable' : 'os-keyring'
    } catch {
      return 'os-keyring'
    }
  }

  async function resolveCredentials(): Promise<{
    apiKey: string
    keySource: 'keyring' | 'memory' | 'csv' | 'none'
    secretsProtection: 'os-keyring' | 'unavailable'
  }> {
    const protection = await readSecretsProtection()
    const secretKey = await orca.secrets.get(SECRET_API_KEY).catch(() => null)
    if (secretKey && secretKey.trim()) {
      return {
        apiKey: secretKey.trim(),
        keySource: 'keyring',
        secretsProtection: protection
      }
    }
    if (inMemoryApiKey && inMemoryApiKey.trim()) {
      return {
        apiKey: inMemoryApiKey.trim(),
        keySource: 'memory',
        secretsProtection: protection
      }
    }
    return {
      apiKey: '',
      keySource: 'none',
      secretsProtection: protection
    }
  }

  async function getEffectiveConfig(): Promise<{
    view: TranslatorConfigView
    apiKey: string
  }> {
    const [raw, creds] = await Promise.all([orca.settings.get(), resolveCredentials()])

    const baseUrl =
      (typeof raw.baseUrl === 'string' && raw.baseUrl.trim()) || DEFAULT_BASE_URL
    const model = (typeof raw.model === 'string' && raw.model.trim()) || 'qwen-mt-flash'
    const sourceLang = (typeof raw.sourceLang === 'string' && raw.sourceLang.trim()) || 'Chinese'
    const defaultAgent =
      (typeof raw.defaultAgent === 'string' && raw.defaultAgent.trim()) || 'claude'
    const csvKeyPath =
      typeof raw.csvKeyPath === 'string' ? raw.csvKeyPath.trim() : DEFAULT_CSV_PATH
    const translateOrchestrationHook =
      typeof raw.translateOrchestrationHook === 'boolean' ? raw.translateOrchestrationHook : true

    return {
      apiKey: creds.apiKey,
      view: {
        baseUrl,
        model,
        sourceLang,
        defaultAgent,
        csvKeyPath,
        translateOrchestrationHook,
        hasApiKey: Boolean(creds.apiKey),
        maskedApiKey: maskKey(creds.apiKey),
        keySource: creds.keySource,
        secretsProtection: creds.secretsProtection,
        secretStorageWarning: lastSecretWarning
      }
    }
  }

  async function resolveSessionsAndFocus(): Promise<{
    sessions: SessionSummary[]
    focusedWorkspaceKey: string | null
    focusedWorkspaceName: string | null
    focusedSessionId: string | null
    newlyCreatedSessionId: string | null
  }> {
    const [rawSessions, hostCtx, hostAgentsRes, activeWt] = await Promise.all([
      cli.listSessions().catch(() => [] as SessionSummary[]),
      orca.host.call('workspace.readContext').catch(() => null),
      orca.host.call('agents.list').catch(() => ({ agents: [] })),
      cli.getActiveWorktreeInfo().catch(() => null)
    ])

    const activeWtSessionIds = new Set(activeWt?.activeSessionIds ?? [])
    const hostTitles = new Set(
      (hostAgentsRes?.agents ?? [])
        .map((a) => a.title?.trim())
        .filter((t): t is string => Boolean(t))
    )

    const focusedWorkspaceKey =
      activeWt?.worktreeId || hostCtx?.workspaceId || hostCtx?.displayName || null
    const focusedWorkspaceName = activeWt?.displayName || hostCtx?.displayName || null

    const sessions = rawSessions.map((s) => {
      const inFocused =
        activeWtSessionIds.has(s.orcaSessionId) ||
        (Boolean(activeWt?.worktreeId) && s.worktreeId === activeWt?.worktreeId) ||
        (activeWtSessionIds.size === 0 &&
          Boolean(focusedWorkspaceName) &&
          s.workspace === focusedWorkspaceName &&
          (hostTitles.size === 0 || hostTitles.has(s.title)))
      return {
        ...s,
        isFocusedWorkspace: inFocused
      }
    })

    const hadBaseline = knownSessionIds.size > 0
    let newlyCreatedSessionId: string | null = null
    for (const s of sessions) {
      if (!knownSessionIds.has(s.orcaSessionId)) {
        knownSessionIds.add(s.orcaSessionId)
        if (hadBaseline && s.isFocusedWorkspace && !newlyCreatedSessionId) {
          newlyCreatedSessionId = s.orcaSessionId
        }
      }
    }

    const focusedWorkspaceSessions = sessions.filter((s) => s.isFocusedWorkspace)
    let focusedSessionId: string | null = null

    if (newlyCreatedSessionId) {
      focusedSessionId = newlyCreatedSessionId
    } else if (
      lastEventOrcaSessionId &&
      focusedWorkspaceSessions.some((s) => s.orcaSessionId === lastEventOrcaSessionId)
    ) {
      focusedSessionId = lastEventOrcaSessionId
    } else {
      const workingInFocus = focusedWorkspaceSessions.find((s) => s.state === 'working')
      const newestChatInFocus = focusedWorkspaceSessions.find((s) => s.kind === 'chat')
      focusedSessionId =
        workingInFocus?.orcaSessionId ||
        newestChatInFocus?.orcaSessionId ||
        focusedWorkspaceSessions[0]?.orcaSessionId ||
        null
    }

    sessions.sort((a, b) => {
      if (a.isFocusedWorkspace !== b.isFocusedWorkspace) {
        return a.isFocusedWorkspace ? -1 : 1
      }
      return b.updatedAt - a.updatedAt
    })

    return {
      sessions,
      focusedWorkspaceKey,
      focusedWorkspaceName,
      focusedSessionId,
      newlyCreatedSessionId
    }
  }

  function updateStatusBar(): void {
    const busy = activeWatchingSessions.size > 0
    void orca.host
      .call('statusBar.update', {
        id: STATUS_BAR_ID,
        text: busy ? '中⇄EN 翻译同步中…' : '中⇄EN',
        tone: busy ? 'warning' : 'accent',
        tooltip: busy
          ? `正在等待 ${activeWatchingSessions.size} 个英文会话回复并自动译回母语`
          : '双语 Agent 对话助手 (Ctrl+Shift+Y)'
      })
      .catch(() => undefined)
  }

  async function handleBackgroundSyncFailure(sid: string, err: unknown): Promise<void> {
    const cleanMsg = sanitizeSensitiveText(err, 180)
    orca.log(`[bilingual] poll sync error for ${sid}: ${cleanMsg}`)

    if (isPermanentSessionGoneError(err)) {
      activeWatchingSessions.delete(sid)
      pollRetryState.delete(sid)
      ensurePollingLoop()
      const focusState = await resolveSessionsAndFocus().catch(() => null)
      postStateUpdatedSafe({
        sessions: focusState?.sessions,
        activeSessionIds: Array.from(activeWatchingSessions)
      })
      return
    }

    const prev = pollRetryState.get(sid)
    const attempts = (prev?.attempts ?? 0) + 1
    if (attempts < maxPollRetries) {
      const backoffMs = pollIntervalMs * Math.pow(2, attempts - 1)
      pollRetryState.set(sid, {
        attempts,
        nextRetryAt: Date.now() + backoffMs,
        lastError: cleanMsg
      })
      const notice: SyncErrorNotice = {
        sessionId: sid,
        message: `自动回译暂时失败（正在进行第 ${attempts}/${maxPollRetries - 1} 次重试）：${cleanMsg}`,
        retrying: true,
        attempts
      }
      postStateUpdatedSafe({
        activeSessionIds: Array.from(activeWatchingSessions),
        syncError: notice
      })
      return
    }

    // Bounded retries exhausted: stop watching and explicitly clear UI spinner + notify panel
    activeWatchingSessions.delete(sid)
    pollRetryState.delete(sid)
    ensurePollingLoop()
    const focusState = await resolveSessionsAndFocus().catch(() => null)
    const finalNotice: SyncErrorNotice = {
      sessionId: sid,
      message: `自动回译连续失败 ${attempts} 次，已停止后台轮询（可点击右上角下载图标手动重试）：${cleanMsg}`,
      retrying: false,
      attempts
    }
    postStateUpdatedSafe({
      sessions: focusState?.sessions,
      activeSessionIds: Array.from(activeWatchingSessions),
      syncError: finalNotice
    })
  }

  function ensurePollingLoop(): void {
    if (disposed) return
    if (activeWatchingSessions.size === 0) {
      if (pollTimer) {
        clearInterval(pollTimer)
        pollTimer = null
      }
      updateStatusBar()
      return
    }
    updateStatusBar()
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        const now = Date.now()
        for (const sid of Array.from(activeWatchingSessions)) {
          const retryInfo = pollRetryState.get(sid)
          if (retryInfo && now < retryInfo.nextRetryAt) {
            continue
          }
          void syncOneSession(sid).catch((err) => {
            void handleBackgroundSyncFailure(sid, err)
          })
        }
      }, pollIntervalMs)
      pollTimer.unref?.()
    }
  }

/**
 * Aligns `prev` and `curr` even when `isWorking` temporarily hides the trailing message at the right end of `prev`.
 */
function findWindowOverlapWithWorkingTail(
  prev: readonly string[],
  curr: readonly string[]
): number {
  const direct = findSuffixPrefixOverlap(prev, curr)
  if (prev.length >= 2 && prev[prev.length - 1].startsWith('a:')) {
    const trimmed = findSuffixPrefixOverlap(prev.slice(0, -1), curr)
    return Math.max(direct, trimmed)
  }
  return direct
}

  /**
   * Computes which completed assistant replies in `readData.entries` have not yet been translated,
   * supporting identical replies in separate turns AND sliding `--limit 100` windows.
   */
  function selectUnseenCandidates(params: {
    sessionId: string
    entries: readonly ReadChatEntry[]
    isWorking: boolean
    existingConv: ConversationRecord | undefined
  }): {
    candidates: CompletedEntryItem[]
    nextCursor: SyncCursor | null
    legacySeenHashes: string[]
  } {
    const { sessionId, entries, isWorking, existingConv } = params
    const completedItems = extractCompletedMessages(entries, isWorking)
    const allItemsIncludingStreaming = isWorking
      ? extractCompletedMessages(entries, false)
      : completedItems
    const currTokens = completedItems.map((item) => item.token)
    const allTokensIncludingStreaming = allItemsIncludingStreaming.map((item) => item.token)

    let lastUserItemIdx = -1
    for (let i = completedItems.length - 1; i >= 0; i--) {
      if (completedItems[i].role === 'user') {
        lastUserItemIdx = i
        break
      }
    }

    // 1. First-time sync of a session that has no stored conversation (or after explicit history delete)
    if (!existingConv) {
      const deletedBaseline = deletedSessionBaselines.get(sessionId)
      if (deletedBaseline) {
        if (currTokens.length === 0) {
          return { candidates: [], nextCursor: null, legacySeenHashes: [] }
        }
        const overlap = findWindowOverlapWithWorkingTail(deletedBaseline, currTokens)
        const after = completedItems
          .slice(overlap)
          .filter(
            (item) =>
              item.role === 'assistant' &&
              item.entryIndex >
                (lastUserItemIdx >= 0 ? completedItems[lastUserItemIdx].entryIndex : -1)
          )
        return {
          candidates: after,
          nextCursor: { windowTokens: currTokens.slice(-MAX_WINDOW_TOKENS) },
          legacySeenHashes: currTokens.slice(0, -1)
        }
      }

      const latestTurnAssistants = completedItems.filter(
        (item, idx) => item.role === 'assistant' && idx > lastUserItemIdx
      )
      const firstViewCandidate = latestTurnAssistants.slice(-1)
      return {
        candidates: firstViewCandidate,
        nextCursor: { windowTokens: currTokens.slice(-MAX_WINDOW_TOKENS) },
        legacySeenHashes: completedItems
          .filter((x) => x.role === 'assistant')
          .slice(0, -1)
          .map((x) => x.hash)
      }
    }

    // 2. Modern sequence-overlap cursor (`syncCursor`)
    if (existingConv.syncCursor) {
      const cursor = existingConv.syncCursor
      if (currTokens.length === 0) {
        return {
          candidates: [],
          nextCursor: cursor,
          legacySeenHashes: existingConv.seenAssistantHashes ?? []
        }
      }

      if (cursor.pendingNewUserTurn) {
        const baseline = cursor.preSendTokens ?? cursor.windowTokens
        // Fast check: if every message currently visible in `entries` was already part of `baseline`,
        // the newly sent user prompt has not materialized in `agent read` yet!
        if (
          allTokensIncludingStreaming.length > 0 &&
          findSuffixPrefixOverlap(baseline, allTokensIncludingStreaming) ===
            allTokensIncludingStreaming.length
        ) {
          return {
            candidates: [],
            nextCursor: cursor,
            legacySeenHashes: existingConv.seenAssistantHashes ?? []
          }
        }

        const preOverlap = findWindowOverlapWithWorkingTail(baseline, currTokens)
        const afterPre = completedItems.slice(preOverlap)
        const newUserOffset = afterPre.findIndex((item) => item.role === 'user')

        if (newUserOffset >= 0) {
          // New user prompt has landed in `agent read`! All assistant replies after the latest user turn are fresh.
          const freshCandidates = completedItems.filter(
            (item, idx) => item.role === 'assistant' && idx > lastUserItemIdx
          )
          return {
            candidates: freshCandidates,
            nextCursor: { windowTokens: currTokens.slice(-MAX_WINDOW_TOKENS) },
            legacySeenHashes: existingConv.seenAssistantHashes ?? []
          }
        }

        const hasManyTools = entries.filter((e) => e.kind === 'tool').length >= 50
        if (preOverlap === 0 && baseline.length > 0 && hasManyTools) {
          // Extreme >100-entry tool burst scrolled both `baseline` and the new `user` entry off the window
          const burstCandidates = completedItems.filter((item) => item.role === 'assistant')
          return {
            candidates: burstCandidates,
            nextCursor: { windowTokens: currTokens.slice(-MAX_WINDOW_TOKENS) },
            legacySeenHashes: existingConv.seenAssistantHashes ?? []
          }
        }

        // Mail hasn't materialized as a new turn in `agent read` yet; hold steady so prior turn never repeats
        return {
          candidates: [],
          nextCursor: cursor,
          legacySeenHashes: existingConv.seenAssistantHashes ?? []
        }
      }

      const overlap = findWindowOverlapWithWorkingTail(cursor.windowTokens, currTokens)
      const candidates = completedItems.filter(
        (item, idx) => idx >= overlap && item.role === 'assistant' && idx > lastUserItemIdx
      )
      return {
        candidates,
        nextCursor: { windowTokens: currTokens.slice(-MAX_WINDOW_TOKENS) },
        legacySeenHashes: existingConv.seenAssistantHashes ?? []
      }
    }

    // 3. One-time upgrade path for v0.1.0 records stored without `syncCursor`
    const legacyHashes = new Set<string>(existingConv.seenAssistantHashes ?? [])
    for (const m of existingConv.messages) {
      if (m.role === 'assistant') {
        legacyHashes.add(hashAssistantText(m.englishText || m.sourceText))
      }
    }
    const upgradeCandidates = completedItems.filter(
      (item, idx) =>
        item.role === 'assistant' && idx > lastUserItemIdx && !legacyHashes.has(item.hash)
    )
    for (const c of upgradeCandidates) {
      legacyHashes.add(c.hash)
    }
    return {
      candidates: upgradeCandidates,
      nextCursor: { windowTokens: currTokens.slice(-MAX_WINDOW_TOKENS) },
      legacySeenHashes: Array.from(legacyHashes).slice(-200)
    }
  }

  async function syncOneSession(
    sessionId: string,
    environment?: string
  ): Promise<{
    syncedCount: number
    sessionState: string
    conversation: ConversationRecord | null
  }> {
    if (syncingLocks.has(sessionId)) {
      const map = await withStorageLock(() => loadConversationsUnlocked())
      const existing = map[sessionId]
      return {
        syncedCount: 0,
        sessionState: activeWatchingSessions.has(sessionId) ? 'working' : 'waiting',
        conversation: existing
          ? sliceConversationWindow(existing, { maxBytes: MAX_CONV_PAGE_BYTES })
          : null
      }
    }

    syncingLocks.add(sessionId)
    const epochAtStart = sessionDeleteEpoch.get(sessionId) ?? 0
    try {
      const [focusState, initialMap, cfg] = await Promise.all([
        resolveSessionsAndFocus(),
        withStorageLock(() => loadConversationsUnlocked()),
        getEffectiveConfig()
      ])

      const initialConv = initialMap[sessionId]
      const initialMsgIds = new Set((initialConv?.messages ?? []).map((m) => m.id))
      const liveRow = focusState.sessions.find((s) => s.orcaSessionId === sessionId)
      const targetEnv = environment || liveRow?.environment || initialConv?.environment

      const readData = await cli.readSession(sessionId, 100, targetEnv)
      const readCompletedAt = Date.now()

      const sessionState = liveRow?.state || readData.state || 'waiting'
      const isWorking = sessionState === 'working' || readData.state === 'working'

      const plan = selectUnseenCandidates({
        sessionId,
        entries: readData.entries,
        isWorking,
        existingConv: initialConv
      })

      const newlyTranslated: BilingualMessage[] = []
      for (const candidate of plan.candidates) {
        // Abort early if history was deleted mid-translation
        if ((sessionDeleteEpoch.get(sessionId) ?? 0) !== epochAtStart || disposed) {
          return { syncedCount: 0, sessionState, conversation: null }
        }
        const skipApi =
          !cfg.apiKey || isAlreadyChineseText(candidate.text, cfg.view.sourceLang)
        const translatedReply = skipApi
          ? candidate.text
          : await translateMarkdown(
              candidate.text,
              {
                baseUrl: cfg.view.baseUrl,
                apiKey: cfg.apiKey,
                model: cfg.view.model,
                sourceLang: 'English',
                targetLang: cfg.view.sourceLang
              },
              postFn
            )

        newlyTranslated.push({
          id: generateId('asst'),
          role: 'assistant',
          sourceText: translatedReply,
          englishText: candidate.text,
          createdAt: readCompletedAt
        })
      }

      // Commit under serialized storage mutex, re-checking delete epoch and merging concurrent user sends
      const commitResult = await withStorageLock(async () => {
        if (disposed || (sessionDeleteEpoch.get(sessionId) ?? 0) !== epochAtStart) {
          return {
            aborted: true as const,
            syncedCount: 0,
            conversation: null as ConversationRecord | null,
            summaries: [] as ConversationSummary[],
            allConversations: {} as Record<string, ConversationRecord>
          }
        }

        const freshMap = await loadConversationsUnlocked()
        const latestConv = freshMap[sessionId]

        // Check if `bilingual.send` added a new user message concurrently while we were translating!
        const concurrentSendHappened =
          Boolean(latestConv?.syncCursor?.pendingNewUserTurn) &&
          !initialConv?.syncCursor?.pendingNewUserTurn

        let mergedConv: ConversationRecord | undefined = latestConv
        if (!mergedConv) {
          if (newlyTranslated.length > 0) {
            deletedSessionBaselines.delete(sessionId)
            mergedConv = {
              sessionId,
              environment: targetEnv || 'local',
              title: liveRow?.title || `Session ${sessionId.slice(0, 8)}`,
              agent: liveRow?.agent || readData.agent || cfg.view.defaultAgent,
              workspace: liveRow?.workspace || '~',
              kind: liveRow?.kind || readData.kind || 'chat',
              updatedAt: Date.now(),
              seenAssistantHashes: plan.legacySeenHashes,
              syncCursor: plan.nextCursor ?? undefined,
              syncedAssistantCount: newlyTranslated.length,
              lastAssistantSignature:
                newlyTranslated.length > 0
                  ? hashAssistantText(newlyTranslated[newlyTranslated.length - 1].englishText)
                  : '',
              messages: [...newlyTranslated]
            }
          }
        } else {
          const baseMessages = [...mergedConv.messages]
          if (newlyTranslated.length > 0) {
            // Insert before any concurrent user message appended AFTER this sync began (immune to 1ms clock ties!)
            const firstConcurrentUserIdx = baseMessages.findIndex(
              (m) => m.role === 'user' && !initialMsgIds.has(m.id)
            )
            if (firstConcurrentUserIdx >= 0) {
              baseMessages.splice(firstConcurrentUserIdx, 0, ...newlyTranslated)
            } else {
              baseMessages.push(...newlyTranslated)
            }
          }

          // Preserve concurrent send's `pendingNewUserTurn`, while advancing `preSendTokens` to include what we just synced
          const mergedCursor: SyncCursor | undefined = concurrentSendHappened
            ? {
                windowTokens: plan.nextCursor?.windowTokens ?? mergedConv.syncCursor?.windowTokens ?? [],
                pendingNewUserTurn: true,
                preSendTokens:
                  plan.nextCursor?.windowTokens ?? mergedConv.syncCursor?.preSendTokens
              }
            : (plan.nextCursor ?? mergedConv.syncCursor)

          mergedConv = {
            ...mergedConv,
            environment: liveRow?.environment || mergedConv.environment,
            title: liveRow?.title || mergedConv.title,
            agent: liveRow?.agent || mergedConv.agent,
            workspace: liveRow?.workspace || mergedConv.workspace,
            updatedAt: newlyTranslated.length > 0 ? Date.now() : mergedConv.updatedAt,
            seenAssistantHashes: plan.legacySeenHashes,
            syncCursor: mergedCursor,
            syncedAssistantCount: baseMessages.filter((m) => m.role === 'assistant').length,
            lastAssistantSignature:
              newlyTranslated.length > 0
                ? hashAssistantText(newlyTranslated[newlyTranslated.length - 1].englishText)
                : mergedConv.lastAssistantSignature,
            messages: baseMessages
          }
        }

        // Only stop watching if remote is idle AND no concurrent user send just launched a new turn
        if (!isWorking && !concurrentSendHappened && activeWatchingSessions.has(sessionId)) {
          activeWatchingSessions.delete(sessionId)
          ensurePollingLoop()
        }

        if (mergedConv && (newlyTranslated.length > 0 || freshMap[sessionId])) {
          freshMap[sessionId] = mergedConv
          await saveConversationsUnlocked(freshMap)
        }

        return {
          aborted: false as const,
          syncedCount: newlyTranslated.length,
          conversation: mergedConv ?? null,
          summaries: buildSummaries(freshMap),
          allConversations: freshMap
        }
      })

      if (commitResult.aborted) {
        return { syncedCount: 0, sessionState, conversation: null }
      }

      const hadPriorRetryError = pollRetryState.has(sessionId)
      pollRetryState.delete(sessionId)

      postStateUpdatedSafe({
        conversations: commitResult.syncedCount > 0 ? commitResult.allConversations : undefined,
        updatedConversation:
          commitResult.syncedCount > 0 ? commitResult.conversation : undefined,
        conversationSummaries:
          commitResult.syncedCount > 0 ? commitResult.summaries : undefined,
        sessions: focusState.sessions,
        activeSessionIds: Array.from(activeWatchingSessions),
        focusedWorkspaceKey: focusState.focusedWorkspaceKey,
        focusedWorkspaceName: focusState.focusedWorkspaceName,
        focusedSessionId: focusState.focusedSessionId,
        syncError: hadPriorRetryError ? null : undefined
      })

      return stripUndefined({
        syncedCount: commitResult.syncedCount,
        sessionState,
        conversation: commitResult.conversation
          ? sliceConversationWindow(commitResult.conversation, {
              maxBytes: MAX_CONV_PAGE_BYTES
            })
          : null
      })
    } finally {
      syncingLocks.delete(sessionId)
    }
  }

  async function broadcastFocusAndNewTabs(): Promise<void> {
    if (disposed) return
    const focusState = await resolveSessionsAndFocus().catch(() => null)
    if (!focusState) return

    const focusKey = `${focusState.focusedWorkspaceKey ?? ''}::${focusState.focusedSessionId ?? ''}`
    const newlySpawned = focusState.newlyCreatedSessionId

    if (newlySpawned) {
      lastEventOrcaSessionId = newlySpawned
      activeWatchingSessions.add(newlySpawned)
      ensurePollingLoop()
      void syncOneSession(newlySpawned).catch((err) => {
        void handleBackgroundSyncFailure(newlySpawned, err)
      })
    }

    if (focusKey !== lastBroadcastFocusKey || newlySpawned) {
      lastBroadcastFocusKey = focusKey
      postStateUpdatedSafe({
        sessions: focusState.sessions,
        activeSessionIds: Array.from(activeWatchingSessions),
        focusedWorkspaceKey: focusState.focusedWorkspaceKey,
        focusedWorkspaceName: focusState.focusedWorkspaceName,
        focusedSessionId: focusState.focusedSessionId,
        autoSwitchSessionId: newlySpawned ?? focusState.focusedSessionId
      })
    }
  }

  // Register Commands (publisher-agnostic: resolves `<publisher>.bilingual-chat` or `local.bilingual-chat`)
  orca.commands.register('bilingual.openPanel', async () => {
    await cli.openPluginPanel(PLUGIN_ID, PANEL_ID)
    return '已打开双语 Agent 对话侧边栏'
  })

  orca.commands.register('bilingual.syncNow', async () => {
    const focusState = await resolveSessionsAndFocus()
    const targetId =
      focusState.focusedSessionId ??
      focusState.sessions.find((s) => s.kind === 'chat')?.orcaSessionId ??
      focusState.sessions[0]?.orcaSessionId
    if (!targetId) return '当前没有打开的 Agent 会话'
    const res = await syncOneSession(targetId)
    return `已同步当前会话（新增 ${res.syncedCount} 条译文）`
  })

  // Fail-closed cross-agent orchestration guard (`onError: "deny"` in orca-plugin.json)
  orca.hooks.on('agent.prompt.before', async (event, next) => {
    if (!event.prompt || !containsNonAsciiLanguage(event.prompt)) {
      return
    }
    const cfg = await getEffectiveConfig()
    if (!cfg.view.translateOrchestrationHook) {
      return
    }
    if (!cfg.apiKey) {
      const reason =
        '双语助手已拦截含源语言的跨 Agent 提示词：尚未配置 Qwen-MT API Key（请在双语面板“翻译设置”中配置密钥或关闭跨 Agent 拦截）。'
      orca.log(`[bilingual] agent.prompt.before denied: missing API key`)
      return { deny: reason }
    }

    try {
      const englishPrompt = await translateMarkdown(
        event.prompt,
        {
          baseUrl: cfg.view.baseUrl,
          apiKey: cfg.apiKey,
          model: cfg.view.model || 'qwen-mt-flash',
          sourceLang: 'auto',
          targetLang: 'English',
          timeoutMs: hookTimeoutMs
        },
        postFn
      )
      if (!englishPrompt || !englishPrompt.trim()) {
        return {
          deny: '双语助手已拦截含源语言的跨 Agent 提示词：翻译结果为空，拒绝放行源语言原文。'
        }
      }
      return next({ ...event, prompt: englishPrompt })
    } catch (err) {
      const cleanErr = sanitizeSensitiveText(err, 160)
      orca.log(`[bilingual] agent.prompt.before denied on error: ${cleanErr}`)
      return {
        deny: `双语助手已拦截含源语言的跨 Agent 提示词（翻译失败或超时，未放行源语言原文）：${cleanErr}`
      }
    }
  })

  // Listen to agent & workspace events
  orca.events.on('agent.status.changed', async (payload) => {
    const orcaSid = extractOrcaSessionIdFromPaneKey(payload.paneKey)
    if (orcaSid) {
      lastEventOrcaSessionId = orcaSid
      if (payload.state === 'working') {
        activeWatchingSessions.add(orcaSid)
        ensurePollingLoop()
      }
    }
    await broadcastFocusAndNewTabs()
    if (payload.state === 'waiting' || payload.state === 'done') {
      const targets = new Set<string>(activeWatchingSessions)
      if (orcaSid && activeWatchingSessions.has(orcaSid)) {
        targets.add(orcaSid)
      }
      for (const sid of targets) {
        await syncOneSession(sid).catch((err) => {
          void handleBackgroundSyncFailure(sid, err)
        })
      }
    }
  })

  orca.events.on('workspace.changed', async () => {
    lastEventOrcaSessionId = null
    await broadcastFocusAndNewTabs()
  })

  if (pollIntervalMs < 10000 && !isOfflineCheckProcess()) {
    focusPollTimer = setInterval(() => {
      void broadcastFocusAndNewTabs().catch(() => undefined)
    }, 3000)
    focusPollTimer.unref?.()
  }

  // Panel RPC Handlers
  orca.panels.handle('bilingual.getState', async (): Promise<FullStateSnapshot> => {
    const [focusState, fullConversations, cfg] = await Promise.all([
      resolveSessionsAndFocus(),
      withStorageLock(() => loadConversationsUnlocked()),
      getEffectiveConfig()
    ])
    lastBroadcastFocusKey = `${focusState.focusedWorkspaceKey ?? ''}::${focusState.focusedSessionId ?? ''}`

    const summaries = buildSummaries(fullConversations)
    const windowedConversations: Record<string, ConversationRecord> = {}
    let usedConvBytes = 2

    // Prioritize focused session first, then newest conversations within the 1 MiB request budget
    const orderedConvs = Object.values(fullConversations).sort((a, b) => {
      if (a.sessionId === focusState.focusedSessionId) return -1
      if (b.sessionId === focusState.focusedSessionId) return 1
      return b.updatedAt - a.updatedAt
    })

    const maxTotalConvBytes = 420 * 1024
    for (const conv of orderedConvs) {
      const isFocused = conv.sessionId === focusState.focusedSessionId
      const perConvBudget = isFocused ? 220 * 1024 : 64 * 1024
      const win = sliceConversationWindow(conv, {
        maxBytes: perConvBudget,
        maxMessages: isFocused ? 80 : 30
      })
      const itemBytes = utf8ByteLength(win) + conv.sessionId.length + 6
      if (usedConvBytes + itemBytes > maxTotalConvBytes && Object.keys(windowedConversations).length > 0) {
        break
      }
      windowedConversations[conv.sessionId] = win
      usedConvBytes += itemBytes
    }

    return stripUndefined({
      sessions: focusState.sessions,
      conversations: windowedConversations,
      conversationSummaries: summaries,
      activeSessionIds: Array.from(activeWatchingSessions),
      focusedWorkspaceKey: focusState.focusedWorkspaceKey,
      focusedWorkspaceName: focusState.focusedWorkspaceName,
      focusedSessionId: focusState.focusedSessionId,
      config: cfg.view
    })
  })

  orca.panels.handle('bilingual.getConversationPage', async (input) => {
    const fullMap = await withStorageLock(() => loadConversationsUnlocked())
    const fullConv = fullMap[input.sessionId]
    if (!fullConv) {
      return { conversation: null }
    }
    const maxBytes = Math.min(Math.max(input.maxBytes ?? MAX_CONV_PAGE_BYTES, 16 * 1024), MAX_CONV_PAGE_BYTES)
    return stripUndefined({
      conversation: sliceConversationWindow(fullConv, {
        beforeIndex: input.beforeIndex,
        maxBytes,
        maxMessages: 100
      })
    })
  })

  orca.panels.handle('bilingual.refreshSessions', async (input) => {
    const focusState = await resolveSessionsAndFocus()
    let syncedNewReplies = 0
    if (input?.syncSessionId && input.syncSessionId !== 'new') {
      const syncRes = await syncOneSession(input.syncSessionId).catch(() => null)
      syncedNewReplies = syncRes?.syncedCount ?? 0
    }
    postStateUpdatedSafe({
      sessions: focusState.sessions,
      activeSessionIds: Array.from(activeWatchingSessions),
      focusedWorkspaceKey: focusState.focusedWorkspaceKey,
      focusedWorkspaceName: focusState.focusedWorkspaceName,
      focusedSessionId: focusState.focusedSessionId
    })
    return {
      sessions: focusState.sessions,
      focusedWorkspaceKey: focusState.focusedWorkspaceKey,
      focusedWorkspaceName: focusState.focusedWorkspaceName,
      focusedSessionId: focusState.focusedSessionId,
      syncedNewReplies
    }
  })

  orca.panels.handle('bilingual.send', async ({ sessionId, environment, agent, sourceText }) => {
    const trimmedSource = sourceText.trim()
    if (!trimmedSource) {
      throw new Error('请输入要发送的内容。')
    }

    const cfg = await getEffectiveConfig()
    const englishCore = await translateMarkdown(
      trimmedSource,
      {
        baseUrl: cfg.view.baseUrl,
        apiKey: cfg.apiKey,
        model: cfg.view.model,
        sourceLang: cfg.view.sourceLang,
        targetLang: 'English'
      },
      postFn
    )

    if (!englishCore.trim()) {
      throw new Error('翻译结果为空，已拦截发送以保证模型不接收源语言。')
    }

    let targetSessionId = sessionId
    let targetEnv = environment
    let preSendTokens: string[] = []
    const preSendHashes = new Set<string>()

    if (sessionId === 'new') {
      const chosenAgent = agent || cfg.view.defaultAgent || 'claude'
      const launchRes = await cli.launchChat({
        agent: chosenAgent,
        englishPrompt: englishCore,
        environment
      })
      targetSessionId = launchRes.sessionId
      targetEnv = launchRes.environment
    } else {
      const priorRead = await cli.readSession(sessionId, 100, environment).catch(() => null)
      if (priorRead) {
        const completed = extractCompletedMessages(priorRead.entries, false)
        preSendTokens = completed.map((x) => x.token).slice(-MAX_WINDOW_TOKENS)
        for (const item of completed) {
          if (item.role === 'assistant') {
            preSendHashes.add(item.hash)
          }
        }
      }
      await cli.sendToChat({
        sessionId,
        englishPrompt: englishCore,
        environment
      })
    }

    const sendCompletedAt = Date.now()
    lastEventOrcaSessionId = targetSessionId
    knownSessionIds.add(targetSessionId)
    pollRetryState.delete(targetSessionId)

    const focusState = await resolveSessionsAndFocus()
    const liveRow = focusState.sessions.find((s) => s.orcaSessionId === targetSessionId)
    const userMessage: BilingualMessage = {
      id: generateId('usr'),
      role: 'user',
      sourceText: trimmedSource,
      englishText: englishCore,
      createdAt: sendCompletedAt
    }

    const { updatedConv, summaries, allConversations } = await withStorageLock(async () => {
      deletedSessionBaselines.delete(targetSessionId)
      const conversations = await loadConversationsUnlocked()
      const existing = conversations[targetSessionId]
      const mergedHashes = Array.from(
        new Set([...(existing?.seenAssistantHashes ?? []), ...preSendHashes])
      ).slice(-200)

      const baseWindowTokens =
        preSendTokens.length > 0
          ? preSendTokens
          : (existing?.syncCursor?.windowTokens ?? [])

      const nextCursor: SyncCursor =
        sessionId === 'new'
          ? { windowTokens: [] }
          : {
              windowTokens: baseWindowTokens,
              pendingNewUserTurn: true,
              preSendTokens: baseWindowTokens
            }

      const nextConv: ConversationRecord = existing
        ? {
            ...existing,
            environment: liveRow?.environment || targetEnv || existing.environment,
            title: liveRow?.title || existing.title,
            updatedAt: sendCompletedAt,
            seenAssistantHashes: mergedHashes,
            syncCursor: nextCursor,
            messages: [...existing.messages, userMessage]
          }
        : {
            sessionId: targetSessionId,
            environment: liveRow?.environment || targetEnv || 'local',
            title: liveRow?.title || englishCore.slice(0, 48),
            agent: liveRow?.agent || agent || cfg.view.defaultAgent,
            workspace: liveRow?.workspace || '~',
            kind: liveRow?.kind || 'chat',
            updatedAt: sendCompletedAt,
            seenAssistantHashes: mergedHashes,
            syncCursor: nextCursor,
            syncedAssistantCount: 0,
            lastAssistantSignature: '',
            messages: [userMessage]
          }

      conversations[targetSessionId] = nextConv
      await saveConversationsUnlocked(conversations)
      return {
        updatedConv: nextConv,
        summaries: buildSummaries(conversations),
        allConversations: conversations
      }
    })

    activeWatchingSessions.add(targetSessionId)
    ensurePollingLoop()

    const windowedUpdated = sliceConversationWindow(updatedConv, {
      maxBytes: MAX_CONV_PAGE_BYTES
    })

    postStateUpdatedSafe({
      conversations: allConversations,
      updatedConversation: updatedConv,
      conversationSummaries: summaries,
      sessions: focusState.sessions,
      activeSessionIds: Array.from(activeWatchingSessions),
      focusedWorkspaceKey: focusState.focusedWorkspaceKey,
      focusedWorkspaceName: focusState.focusedWorkspaceName,
      focusedSessionId: targetSessionId,
      syncError: null
    })

    return stripUndefined({
      sessionId: targetSessionId,
      message: userMessage,
      conversation: windowedUpdated,
      sessions: focusState.sessions
    })
  })

  orca.panels.handle('bilingual.syncSession', async ({ sessionId, environment }) => {
    pollRetryState.delete(sessionId)
    return await syncOneSession(sessionId, environment)
  })

  orca.panels.handle('bilingual.deleteHistory', async ({ sessionId }) => {
    const priorRead = await cli.readSession(sessionId, 100).catch(() => null)
    const baselineTokens = priorRead
      ? extractCompletedMessages(priorRead.entries, false)
          .map((x) => x.token)
          .slice(-MAX_WINDOW_TOKENS)
      : null

    const { summaries, allConversations } = await withStorageLock(async () => {
      sessionDeleteEpoch.set(sessionId, (sessionDeleteEpoch.get(sessionId) ?? 0) + 1)
      activeWatchingSessions.delete(sessionId)
      pollRetryState.delete(sessionId)
      ensurePollingLoop()

      const conversations = await loadConversationsUnlocked()
      const existingTokens = conversations[sessionId]?.syncCursor?.windowTokens
      const effectiveBaseline = baselineTokens ?? existingTokens
      if (effectiveBaseline && effectiveBaseline.length > 0) {
        deletedSessionBaselines.set(sessionId, effectiveBaseline)
      }

      delete conversations[sessionId]
      await saveConversationsUnlocked(conversations)
      return {
        summaries: buildSummaries(conversations),
        allConversations: conversations
      }
    })

    postStateUpdatedSafe({
      conversations: allConversations,
      deletedSessionId: sessionId,
      conversationSummaries: summaries,
      activeSessionIds: Array.from(activeWatchingSessions),
      syncError: null
    })
    return { ok: true as const }
  })

  orca.panels.handle('bilingual.saveConfig', async (input) => {
    let warning: string | undefined

    if (typeof input.baseUrl === 'string' && input.baseUrl.trim()) {
      await orca.settings.set('baseUrl', input.baseUrl.trim())
    }
    if (typeof input.model === 'string' && input.model.trim()) {
      await orca.settings.set('model', input.model.trim())
    }
    if (typeof input.sourceLang === 'string' && input.sourceLang.trim()) {
      await orca.settings.set('sourceLang', input.sourceLang.trim())
    }
    if (typeof input.defaultAgent === 'string' && input.defaultAgent.trim()) {
      await orca.settings.set('defaultAgent', input.defaultAgent.trim())
    }
    if (typeof input.csvKeyPath === 'string') {
      await orca.settings.set('csvKeyPath', input.csvKeyPath.trim())
    }
    if (typeof input.translateOrchestrationHook === 'boolean') {
      await orca.settings.set('translateOrchestrationHook', input.translateOrchestrationHook)
    }

    async function persistSecretOrFallback(newKey: string): Promise<void> {
      try {
        await orca.secrets.set(SECRET_API_KEY, newKey)
        inMemoryApiKey = null
        lastSecretWarning = undefined
      } catch (err) {
        inMemoryApiKey = newKey
        const clean = sanitizeSensitiveText(err, 140)
        warning = `系统加密密钥环当前不可用，API Key 已在本次运行内存中临时生效（重启 Orca 后需重新配置）：${clean}`
        lastSecretWarning = warning
        orca.log(`[bilingual] secrets.set unavailable, using in-memory fallback: ${clean}`)
      }
    }

    if (input.clearApiKey) {
      inMemoryApiKey = null
      lastSecretWarning = undefined
      try {
        await orca.secrets.delete(SECRET_API_KEY)
      } catch (err) {
        const clean = sanitizeSensitiveText(err, 140)
        warning = `清除系统密钥环记录时出现提示：${clean}`
      }
    } else if (input.importFromCsv) {
      const currentSettings = await orca.settings.get()
      const csvPath =
        typeof input.csvKeyPath === 'string'
          ? input.csvKeyPath.trim()
          : typeof currentSettings.csvKeyPath === 'string'
            ? currentSettings.csvKeyPath.trim()
            : ''
      if (!csvPath) {
        throw new Error('请先填写本地 API Key CSV 文件路径，再点击“从 CSV 导入密钥”。')
      }
      const csvContent = readCsv(csvPath)
      if (!csvContent) {
        throw new Error('无法读取指定的 CSV 文件，请检查文件路径是否存在且有读取权限。')
      }
      const parsed = parseBailianCsv(csvContent)
      if (!parsed.apiKey || !parsed.apiKey.trim()) {
        throw new Error('指定的 CSV 文件中未找到有效的 apiKey 字段。')
      }
      await persistSecretOrFallback(parsed.apiKey.trim())
      if (parsed.openAiCompatible && parsed.openAiCompatible.trim()) {
        await orca.settings.set('baseUrl', parsed.openAiCompatible.trim())
      }
    } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
      await persistSecretOrFallback(input.apiKey.trim())
    }

    const finalCfg = await getEffectiveConfig()
    postStateUpdatedSafe({ config: finalCfg.view })
    return stripUndefined({ config: finalCfg.view, warning })
  })

  orca.panels.handle('bilingual.testApi', async () => {
    const cfg = await getEffectiveConfig()
    const sampleInput = '请检查登录模块的状态同步逻辑，并使用英语与子智能体协作修复并发问题。'
    const start = Date.now()
    const sampleOutput = await translateMarkdown(
      sampleInput,
      {
        baseUrl: cfg.view.baseUrl,
        apiKey: cfg.apiKey,
        model: cfg.view.model,
        sourceLang: 'Chinese',
        targetLang: 'English'
      },
      postFn
    )
    return {
      ok: true,
      sampleInput,
      sampleOutput,
      latencyMs: Date.now() - start
    }
  })

  void getEffectiveConfig()
    .then(() => updateStatusBar())
    .catch(() => undefined)

  return () => {
    disposed = true
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    if (focusPollTimer) {
      clearInterval(focusPollTimer)
      focusPollTimer = null
    }
    activeWatchingSessions.clear()
    pollRetryState.clear()
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  if (activeCleanup) activeCleanup()
  activeCleanup = createWorkerRuntime(orca)
}

export function deactivate(): void {
  if (activeCleanup) {
    activeCleanup()
    activeCleanup = null
  }
}
