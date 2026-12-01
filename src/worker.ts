// Worker entry (`main` in orca-plugin.json).
// Guarantees zero source-language leakage to the LLM (including fail-closed `agent.prompt.before`),
// serializes conversation storage mutations with delete-epoch fencing, tracks multi-turn & sliding-window
// assistant replies without dropping identical short replies, bounds polling retries with panel feedback,
// and windows/shards large histories so `panels.post` (256 KiB) and `plugin.request` (1 MiB) never overflow.
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  stripUndefined,
  type BilingualMessage,
  type BotHandoffPayload,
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
  copyTextToSystemClipboard,
  createNoopOrcaCliAdapter,
  createOrcaCliAdapter,
  isBotRequestTypeError,
  isBotWorkspacePath,
  isOfflineCheckProcess,
  PANEL_ID,
  PLUGIN_ID,
  resolveDefaultDraftCacheFilePath,
  type OrcaCliAdapter,
  type ReadChatEntry
} from './orca-cli'

const STORAGE_CONVERSATIONS_KEY = 'bilingualConversationsV1'
const STORAGE_OVERFLOW_PREFIX = 'bilingualConvOverflowV1:'
const STORAGE_INDEX_SHARD_PREFIX = 'bilingualConvIndexShardV2:'
const SECRET_API_KEY = 'dashscopeApiKey'
const STATUS_BAR_ID = 'bilingual-status'

export const DEFAULT_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
export const DEFAULT_CSV_PATH = ''

const MAX_WINDOW_TOKENS = 120
const MAX_POLL_RETRIES = 3
const POST_IDLE_GRACE_POLLS = 2
/**
 * A trailing assistant reply that stays byte-identical this long while the session still reads `working`
 * is treated as finished. Agents keep reporting `working` while background tasks (background shells,
 * sub-agents, monitors) run after the turn's final reply, which would otherwise block translation until
 * every background task exits.
 */
const STREAMING_TAIL_SETTLE_MS = 6000

// Strict IPC & storage byte budgets (Orca caps `storage.set` & `panels.post` at 262,144 B and `plugin.request` at 1,048,576 B)
const HOST_STORAGE_VALUE_HARD_LIMIT = 262_144
export const MAX_PANEL_POST_BYTES = 210 * 1024
const MAX_UPDATED_CONV_POST_BYTES = 96 * 1024
export const MAX_PANEL_REQUEST_BYTES = 750 * 1024
const MAX_CONV_PAGE_BYTES = 450 * 1024
const MAX_MESSAGE_CHUNK_BYTES = 560 * 1024
const MAX_STORAGE_SINGLE_VALUE_BYTES = 204 * 1024
const MAX_STORAGE_PART_TEXT_BYTES = 176 * 1024
const MAX_STORAGE_INLINE_CONV_BYTES = 36 * 1024
const MAX_STORAGE_ROOT_INLINE_BUDGET_BYTES = 160 * 1024

export type WorkerDeps = {
  cli?: OrcaCliAdapter
  httpPostJson?: HttpPostJsonFn
  readCsvFile?: (filePath: string) => string | null
  copyToClipboard?: (text: string) => Promise<{ copied: boolean; error?: string }>
  fsExistsFn?: (targetPath: string) => boolean
  /** Optional override path for the temporary draft cache file (`null` keeps drafts in-memory only). */
  draftCacheFilePath?: string | null
  pollIntervalMs?: number
  /** How long an unchanged trailing reply must persist under `working` before it is translated (default 6000). */
  tailSettleMs?: number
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

/** Extracts UUID from `structured-agent-session-<uuid>[:<tabId>]` pane keys. */
function extractOrcaSessionIdFromPaneKey(paneKey?: string): string | null {
  if (!paneKey) return null
  const m = /(?:^|:)structured-agent-session-([0-9a-f]{8}-[0-9a-f-]{27})(?::|$)/i.exec(
    paneKey.trim()
  )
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

/**
 * Slices the longest prefix of `text` starting at `startOffset` whose `JSON.stringify(slice)` UTF-8 byte
 * length (quotes and escape sequences included) is `<= maxJsonUtf8Bytes`, without ever splitting a UTF-16 surrogate pair.
 */
export function takeMaxJsonUtf8Prefix(
  text: string,
  startOffset: number,
  maxJsonUtf8Bytes: number
): { slice: string; nextOffset: number } {
  if (startOffset >= text.length) {
    return { slice: '', nextOffset: text.length }
  }
  const remaining = text.slice(startOffset)
  if (Buffer.byteLength(JSON.stringify(remaining), 'utf8') <= maxJsonUtf8Bytes) {
    return { slice: remaining, nextOffset: text.length }
  }

  const isSurrogatePairAt = (idx: number): boolean => {
    if (idx < 0 || idx + 1 >= text.length) return false
    const hi = text.charCodeAt(idx)
    const lo = text.charCodeAt(idx + 1)
    return hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff
  }

  let bestEnd = startOffset + (isSurrogatePairAt(startOffset) ? 2 : 1)
  let lo = bestEnd - startOffset
  let hi = Math.min(text.length - startOffset, Math.max(lo, maxJsonUtf8Bytes))

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    let candEnd = startOffset + mid
    if (candEnd < text.length && isSurrogatePairAt(candEnd - 1)) {
      candEnd -= 1
    }
    if (candEnd <= startOffset) {
      lo = mid + 1
      continue
    }
    const bytes = Buffer.byteLength(JSON.stringify(text.slice(startOffset, candEnd)), 'utf8')
    if (bytes <= maxJsonUtf8Bytes) {
      if (candEnd > bestEnd) bestEnd = candEnd
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }

  return {
    slice: text.slice(startOffset, bestEnd),
    nextOffset: bestEnd
  }
}

function stripWireMessageFields(msg: BilingualMessage): BilingualMessage {
  return {
    id: msg.id,
    role: msg.role,
    sourceText: msg.sourceText,
    englishText: msg.englishText,
    createdAt: msg.createdAt
  }
}

function projectMessageForWire(msg: BilingualMessage, maxTextBytes: number): BilingualMessage {
  const clean = stripWireMessageFields(msg)
  // Panel renders `sourceText`; keep `englishText` compact on wire while storage retains 100% lossless text.
  const compactEnglish =
    clean.englishText.length > 512 ? `${clean.englishText.slice(0, 512)}…` : clean.englishText
  const withCompactEn: BilingualMessage = {
    ...clean,
    englishText: compactEnglish
  }
  if (utf8ByteLength(withCompactEn) <= maxTextBytes) {
    return withCompactEn
  }

  const fullSourceOnly: BilingualMessage = {
    ...clean,
    englishText: ''
  }
  if (utf8ByteLength(fullSourceOnly) <= maxTextBytes) {
    return fullSourceOnly
  }

  // Reserve envelope bytes for message metadata fields (`id`, `role`, `createdAt`, truncation counters)
  const sliceBudget = Math.max(512, maxTextBytes - 380)
  const { slice, nextOffset } = takeMaxJsonUtf8Prefix(clean.sourceText, 0, sliceBudget)
  const truncated = nextOffset < clean.sourceText.length
  return stripUndefined({
    id: clean.id,
    role: clean.role,
    sourceText: slice,
    englishText: '',
    createdAt: clean.createdAt,
    sourceTruncated: truncated ? true : undefined,
    loadedSourceChars: truncated ? nextOffset : undefined,
    totalSourceChars: truncated ? clean.sourceText.length : undefined
  })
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
  const perMessageCap = Math.max(4 * 1024, options.maxBytes - 3072)

  const selectedReversed: BilingualMessage[] = []
  let usedBytes = 1536 // conversation envelope overhead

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

type StoredMessagePart = {
  __partOf: string
  partIndex: number
  totalParts: number
  role: 'user' | 'assistant'
  createdAt: number
  sourcePart: string
  englishPart: string
}

type StoredPageEntry = BilingualMessage | StoredMessagePart

type ShardedConversationsIndexV2 = {
  __shardedIndexV2: true
  indexShardKeys: string[]
  inlineRecords: Record<string, ConversationRecord>
}

function isStoredMessagePart(item: unknown): item is StoredMessagePart {
  return Boolean(
    item &&
      typeof item === 'object' &&
      '__partOf' in item &&
      typeof (item as StoredMessagePart).__partOf === 'string'
  )
}

function splitStringForStorage(text: string, maxJsonBytes: number): string[] {
  if (!text) return []
  const slices: string[] = []
  let offset = 0
  while (offset < text.length) {
    const { slice, nextOffset } = takeMaxJsonUtf8Prefix(text, offset, maxJsonBytes)
    slices.push(slice)
    offset = nextOffset > offset ? nextOffset : offset + 1
  }
  return slices
}

function expandMessageToStorageEntries(
  rawMsg: BilingualMessage,
  maxPageBytes: number
): StoredPageEntry[] {
  const msg = stripWireMessageFields(rawMsg)
  if (utf8ByteLength(msg) + 4 <= maxPageBytes) {
    return [msg]
  }

  const srcSlices = splitStringForStorage(msg.sourceText, MAX_STORAGE_PART_TEXT_BYTES)
  const engSlices = splitStringForStorage(msg.englishText, MAX_STORAGE_PART_TEXT_BYTES)
  const rawPairs: { sourcePart: string; englishPart: string }[] = []

  for (const s of srcSlices) {
    rawPairs.push({ sourcePart: s, englishPart: '' })
  }
  for (const e of engSlices) {
    rawPairs.push({ sourcePart: '', englishPart: e })
  }
  if (rawPairs.length === 0) {
    rawPairs.push({ sourcePart: '', englishPart: '' })
  }

  const totalParts = rawPairs.length
  return rawPairs.map((pair, idx) => ({
    __partOf: msg.id,
    partIndex: idx,
    totalParts,
    role: msg.role,
    createdAt: msg.createdAt,
    sourcePart: pair.sourcePart,
    englishPart: pair.englishPart
  }))
}

function encodeMessagesToStoragePages(
  messages: readonly BilingualMessage[],
  maxPageBytes: number
): StoredPageEntry[][] {
  if (messages.length === 0) return []
  const flatEntries: StoredPageEntry[] = []
  for (const msg of messages) {
    flatEntries.push(...expandMessageToStorageEntries(msg, maxPageBytes))
  }

  const pages: StoredPageEntry[][] = []
  let current: StoredPageEntry[] = []
  let currentBytes = 2

  for (const entry of flatEntries) {
    const entryBytes = utf8ByteLength(entry) + 2
    if (current.length > 0 && currentBytes + entryBytes > maxPageBytes) {
      pages.push(current)
      current = [entry]
      currentBytes = entryBytes + 2
    } else {
      current.push(entry)
      currentBytes += entryBytes
    }
  }
  if (current.length > 0) pages.push(current)
  return pages
}

function decodeStorageEntriesToMessages(entries: readonly unknown[]): BilingualMessage[] {
  const messages: BilingualMessage[] = []
  let pendingId: string | null = null
  let pendingRole: 'user' | 'assistant' = 'assistant'
  let pendingCreatedAt = 0
  let pendingSource: string[] = []
  let pendingEnglish: string[] = []

  const flushPending = () => {
    if (pendingId !== null) {
      messages.push({
        id: pendingId,
        role: pendingRole,
        sourceText: pendingSource.join(''),
        englishText: pendingEnglish.join(''),
        createdAt: pendingCreatedAt
      })
      pendingId = null
      pendingSource = []
      pendingEnglish = []
    }
  }

  for (const raw of entries) {
    if (!raw || typeof raw !== 'object') continue
    if (isStoredMessagePart(raw)) {
      if (pendingId !== null && (pendingId !== raw.__partOf || raw.partIndex === 0)) {
        flushPending()
      }
      pendingId = raw.__partOf
      pendingRole = raw.role
      pendingCreatedAt = raw.createdAt
      if (raw.sourcePart) pendingSource.push(raw.sourcePart)
      if (raw.englishPart) pendingEnglish.push(raw.englishPart)
      if (raw.partIndex + 1 >= raw.totalParts) {
        flushPending()
      }
    } else if ('id' in raw && 'role' in raw && 'sourceText' in raw) {
      flushPending()
      messages.push(stripWireMessageFields(raw as BilingualMessage))
    }
  }
  flushPending()
  return messages
}

export function createWorkerRuntime(orca: OrcaWorkerApi, deps: WorkerDeps = {}) {
  const cli =
    deps.cli ??
    (isOfflineCheckProcess()
      ? createNoopOrcaCliAdapter()
      : createOrcaCliAdapter({
          modulePath: deps.modulePath,
          fsExistsFn: deps.fsExistsFn
        }))
  const postFn = deps.httpPostJson ?? defaultHttpPostJson
  const copyFn = deps.copyToClipboard ?? copyTextToSystemClipboard
  const fsExists = deps.fsExistsFn ?? fs.existsSync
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
  const tailSettleMs = deps.tailSettleMs ?? STREAMING_TAIL_SETTLE_MS
  const maxPollRetries = deps.maxPollRetries ?? MAX_POLL_RETRIES
  const hookTimeoutMs = deps.hookTimeoutMs ?? 1750
  const effectiveDraftCachePath: string | null =
    deps.draftCacheFilePath !== undefined
      ? deps.draftCacheFilePath
      : isOfflineCheckProcess() || deps.cli !== undefined
        ? null
        : resolveDefaultDraftCacheFilePath({ modulePath: deps.modulePath })

  let inMemoryApiKey: string | null = null
  let lastSecretWarning: string | undefined
  let lastNativeFocusedSessionId: string | null = null
  let lastBroadcastWorkspaceKey: string | null | undefined = undefined
  const knownSessionIds = new Set<string>()
  const activeWatchingSessions = new Set<string>()
  const idleGracePolls = new Map<string, number>()
  /** First time the current trailing assistant text (by hash) was seen while the session read `working`. */
  const workingTailObservations = new Map<string, { hash: string; firstSeenAt: number }>()
  /** Trailing reply translated early (settled under `working`); replaced in place if the agent later extends it. */
  const settledTailTranslations = new Map<string, { englishText: string; messageId: string }>()
  const prevUnreadBySession = new Map<string, boolean>()
  const lastSyncedRemoteStamp = new Map<string, string>()
  const retryExhaustedAtUpdatedAt = new Map<string, number>()
  const inFlightSyncs = new Map<
    string,
    {
      promise: Promise<{
        syncedCount: number
        sessionState: string
        skippedStreamingTail?: boolean
        conversation: ConversationRecord | null
      }>
      pendingMode: 'auto' | 'backfill' | null
      pendingEnv?: string
    }
  >()
  let draftCacheLoaded = false
  const draftCacheEntries = new Map<string, { text: string; updatedAt: number }>()
  const sessionDeleteEpoch = new Map<string, number>()
  const deletedSessionBaselines = new Map<string, string[]>()
  const runtimeBotSessionIds = new Map<string, string | undefined>()
  const runtimeBotWorkspaceIds = new Map<string, string | undefined>()
  const handoffWatchedSessions = new Set<string>()
  const handoffBaselineTokens = new Map<string, string[]>()
  const handoffFullEnglishCache = new Map<string, string>()
  const pollRetryState = new Map<
    string,
    { attempts: number; nextRetryAt: number; lastError: string }
  >()
  const pendingRetryChunkCache = new Map<string, Map<string, string>>()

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

  function ensureDraftCacheLoaded(): void {
    if (draftCacheLoaded) return
    draftCacheLoaded = true
    if (!effectiveDraftCachePath) return
    try {
      if (!fs.existsSync(effectiveDraftCachePath)) return
      const rawText = fs.readFileSync(effectiveDraftCachePath, 'utf8')
      if (!rawText.trim()) return
      const parsed = JSON.parse(rawText) as {
        drafts?: Record<string, { text?: unknown; updatedAt?: unknown } | string>
      }
      if (!parsed || typeof parsed !== 'object' || !parsed.drafts || typeof parsed.drafts !== 'object') {
        return
      }
      const now = Date.now()
      for (const [sid, entry] of Object.entries(parsed.drafts)) {
        if (!sid) continue
        if (typeof entry === 'string' && entry) {
          draftCacheEntries.set(sid, { text: entry, updatedAt: now })
        } else if (entry && typeof entry === 'object' && typeof entry.text === 'string' && entry.text) {
          draftCacheEntries.set(sid, {
            text: entry.text,
            updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : now
          })
        }
      }
    } catch (err) {
      orca.log(`[bilingual] draft cache load skipped: ${sanitizeSensitiveText(err, 120)}`)
    }
  }

  function persistDraftCacheToDisk(): void {
    if (!effectiveDraftCachePath) return
    const serializedObj: {
      version: 1
      updatedAt: number
      drafts: Record<string, { text: string; updatedAt: number }>
    } = {
      version: 1,
      updatedAt: Date.now(),
      drafts: {}
    }
    for (const [sid, item] of draftCacheEntries.entries()) {
      if (item.text) {
        serializedObj.drafts[sid] = item
      }
    }
    const payload = JSON.stringify(serializedObj)
    const dir = path.dirname(effectiveDraftCachePath)
    const tmpPath = `${effectiveDraftCachePath}.tmp.${process.pid}`
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
      try {
        fs.renameSync(tmpPath, effectiveDraftCachePath)
      } catch {
        fs.writeFileSync(effectiveDraftCachePath, payload, { encoding: 'utf8', mode: 0o600 })
        try {
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath)
        } catch {
          // Ignore temp cleanup race
        }
      }
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath)
      } catch {
        // Ignore temp cleanup race
      }
      orca.log(`[bilingual] draft cache write warning: ${sanitizeSensitiveText(err, 120)}`)
    }
  }

  function applyDraftCacheUpdates(updates: Record<string, string>): number {
    ensureDraftCacheLoaded()
    const now = Date.now()
    let changed = false
    for (const [sid, rawVal] of Object.entries(updates ?? {})) {
      if (!sid) continue
      const val = typeof rawVal === 'string' ? rawVal : ''
      if (!val) {
        if (draftCacheEntries.delete(sid)) {
          changed = true
        }
      } else {
        const prev = draftCacheEntries.get(sid)
        if (!prev || prev.text !== val) {
          changed = true
        }
        draftCacheEntries.set(sid, { text: val, updatedAt: now })
      }
    }

    const MAX_DRAFTS_COUNT = 80
    const MAX_DRAFTS_DISK_BYTES = 4 * 1024 * 1024
    if (draftCacheEntries.size > 0) {
      const sorted = Array.from(draftCacheEntries.entries()).sort(
        ([, a], [, b]) => b.updatedAt - a.updatedAt
      )
      draftCacheEntries.clear()
      let totalBytes = 64
      for (const [sid, item] of sorted) {
        const entryBytes = Buffer.byteLength(item.text, 'utf8') + sid.length + 48
        if (
          draftCacheEntries.size >= MAX_DRAFTS_COUNT ||
          (draftCacheEntries.size > 0 && totalBytes + entryBytes > MAX_DRAFTS_DISK_BYTES)
        ) {
          changed = true
          continue
        }
        draftCacheEntries.set(sid, item)
        totalBytes += entryBytes
      }
    }

    if (changed) {
      persistDraftCacheToDisk()
    }
    return draftCacheEntries.size
  }

  function snapshotDraftsForWire(focusedSessionId: string | null): Record<string, string> {
    ensureDraftCacheLoaded()
    if (draftCacheEntries.size === 0) return {}
    const ordered = Array.from(draftCacheEntries.entries()).sort(([sidA, a], [sidB, b]) => {
      if (sidA === focusedSessionId) return -1
      if (sidB === focusedSessionId) return 1
      return b.updatedAt - a.updatedAt
    })
    const out: Record<string, string> = {}
    let usedBytes = 2
    const MAX_WIRE_DRAFTS_BYTES = 140 * 1024
    for (const [sid, item] of ordered) {
      if (!item.text) continue
      const itemBytes = utf8ByteLength(item.text) + sid.length + 6
      if (Object.keys(out).length > 0 && usedBytes + itemBytes > MAX_WIRE_DRAFTS_BYTES) {
        continue
      }
      if (itemBytes <= MAX_WIRE_DRAFTS_BYTES) {
        out[sid] = item.text
        usedBytes += itemBytes
      }
    }
    return out
  }

  async function setStorageValueChecked(key: string, rawValue: unknown): Promise<void> {
    const cleanValue = stripUndefined(rawValue)
    const byteSize = utf8ByteLength(cleanValue)
    if (byteSize > HOST_STORAGE_VALUE_HARD_LIMIT) {
      throw new Error(
        `Internal storage shard ${key} (${byteSize} bytes) exceeded ${HOST_STORAGE_VALUE_HARD_LIMIT} bytes`
      )
    }
    await orca.storage.set(
      key,
      cleanValue as unknown as Parameters<typeof orca.storage.set>[1]
    )
  }

  /**
   * Reads `bilingualConversationsV1` (both v1 plain map and v2 sharded index) and seamlessly reassembles
   * overflow message pages and oversized message parts with 100% lossless fidelity.
   */
  async function loadConversationsUnlocked(): Promise<Record<string, ConversationRecord>> {
    const raw = await orca.storage.get(STORAGE_CONVERSATIONS_KEY)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {}
    }

    let inputMap: Record<string, ConversationRecord> = {}
    if ('__shardedIndexV2' in raw && (raw as unknown as ShardedConversationsIndexV2).__shardedIndexV2 === true) {
      const sharded = raw as unknown as ShardedConversationsIndexV2
      inputMap = { ...(sharded.inlineRecords ?? {}) }
      if (Array.isArray(sharded.indexShardKeys) && sharded.indexShardKeys.length > 0) {
        const shardValues = await Promise.all(
          sharded.indexShardKeys.map((k) => orca.storage.get(k).catch(() => null))
        )
        for (const shard of shardValues) {
          if (shard && typeof shard === 'object' && !Array.isArray(shard)) {
            Object.assign(inputMap, shard as unknown as Record<string, ConversationRecord>)
          }
        }
      }
    } else {
      inputMap = raw as unknown as Record<string, ConversationRecord>
    }

    const outMap: Record<string, ConversationRecord> = {}
    let anyLegacyCleaned = false

    for (const [sid, rawConv] of Object.entries(inputMap)) {
      if (!rawConv || typeof rawConv !== 'object') continue
      const combinedEntries: unknown[] = []

      if (Array.isArray(rawConv.overflowPageKeys) && rawConv.overflowPageKeys.length > 0) {
        const pageValues = await Promise.all(
          rawConv.overflowPageKeys.map((key) => orca.storage.get(key).catch(() => null))
        )
        for (const page of pageValues) {
          if (Array.isArray(page)) {
            combinedEntries.push(...page)
          }
        }
      }
      if (Array.isArray(rawConv.messages)) {
        combinedEntries.push(...rawConv.messages)
      }

      const fullMessages = decodeStorageEntriesToMessages(combinedEntries)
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
   * Saves all conversations losslessly while guaranteeing EVERY `orca.storage.set` value stays strictly
   * under 262,144 UTF-8 JSON bytes: oversized messages split into surrogate-safe `StoredMessagePart`s,
   * conversations spill into `bilingualConvOverflowV1:<sid>:<idx>`, and large session indexes shard into
   * `bilingualConvIndexShardV2:<idx>`.
   */
  async function saveConversationsUnlocked(
    map: Record<string, ConversationRecord>
  ): Promise<void> {
    const existingKeys = await orca.storage.keys().catch(() => [] as string[])
    const desiredManagedKeys = new Set<string>()
    const rootOut: Record<string, ConversationRecord> = {}

    const orderedEntries = Object.entries(map).sort(
      ([, a], [, b]) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
    )
    let usedInlineRootBytes = 64

    for (const [sid, conv] of orderedEntries) {
      const fullMessages = (conv.messages ?? []).map(stripWireMessageFields)
      const cleanBase: ConversationRecord = {
        ...conv,
        title: (conv.title || `Session ${sid.slice(0, 8)}`).slice(0, 512),
        seenAssistantHashes: conv.seenAssistantHashes
          ? conv.seenAssistantHashes.slice(-120)
          : undefined,
        syncCursor: conv.syncCursor
          ? {
              windowTokens: conv.syncCursor.windowTokens.slice(-MAX_WINDOW_TOKENS)
            }
          : undefined,
        messages: fullMessages,
        totalMessageCount: fullMessages.length,
        windowStartIndex: undefined,
        hasEarlierMessages: undefined,
        overflowPageKeys: undefined
      }

      const inlineBytes = utf8ByteLength(cleanBase) + sid.length + 6
      if (
        inlineBytes <= MAX_STORAGE_INLINE_CONV_BYTES &&
        usedInlineRootBytes + inlineBytes <= MAX_STORAGE_ROOT_INLINE_BUDGET_BYTES
      ) {
        rootOut[sid] = cleanBase
        usedInlineRootBytes += inlineBytes
      } else {
        const pages = encodeMessagesToStoragePages(fullMessages, MAX_STORAGE_SINGLE_VALUE_BYTES)
        const pageKeys: string[] = []
        for (let idx = 0; idx < pages.length; idx++) {
          const pageKey = `${STORAGE_OVERFLOW_PREFIX}${sid}:${idx}`
          pageKeys.push(pageKey)
          desiredManagedKeys.add(pageKey)
          await setStorageValueChecked(pageKey, pages[idx])
        }

        const headerRecord: ConversationRecord = {
          ...cleanBase,
          messages: [],
          totalMessageCount: fullMessages.length,
          overflowPageKeys: pageKeys.length > 0 ? pageKeys : undefined
        }
        rootOut[sid] = headerRecord
        usedInlineRootBytes += utf8ByteLength(headerRecord) + sid.length + 6
      }
    }

    const cleanRootOut = stripUndefined(rootOut)
    if (utf8ByteLength(cleanRootOut) <= MAX_STORAGE_SINGLE_VALUE_BYTES) {
      await setStorageValueChecked(STORAGE_CONVERSATIONS_KEY, cleanRootOut)
    } else {
      const inlineRecords: Record<string, ConversationRecord> = {}
      const shards: Record<string, ConversationRecord>[] = []
      let currentShard: Record<string, ConversationRecord> = {}
      let currentShardBytes = 2
      let inlineBytes = 128

      for (const [sid, rec] of Object.entries(cleanRootOut)) {
        const entryBytes = utf8ByteLength(rec) + sid.length + 6
        if (inlineBytes + entryBytes <= 120 * 1024 && shards.length === 0) {
          inlineRecords[sid] = rec
          inlineBytes += entryBytes
        } else {
          if (
            Object.keys(currentShard).length > 0 &&
            currentShardBytes + entryBytes > MAX_STORAGE_SINGLE_VALUE_BYTES
          ) {
            shards.push(currentShard)
            currentShard = {}
            currentShardBytes = 2
          }
          currentShard[sid] = rec
          currentShardBytes += entryBytes
        }
      }
      if (Object.keys(currentShard).length > 0) {
        shards.push(currentShard)
      }

      const indexShardKeys: string[] = []
      for (let idx = 0; idx < shards.length; idx++) {
        const shardKey = `${STORAGE_INDEX_SHARD_PREFIX}${idx}`
        indexShardKeys.push(shardKey)
        desiredManagedKeys.add(shardKey)
        await setStorageValueChecked(shardKey, shards[idx])
      }

      const rootEnvelope: ShardedConversationsIndexV2 = {
        __shardedIndexV2: true,
        indexShardKeys,
        inlineRecords
      }
      await setStorageValueChecked(STORAGE_CONVERSATIONS_KEY, rootEnvelope)
    }

    // Clean up obsolete overflow or index-shard keys ONLY after root index write succeeded
    for (const key of existingKeys) {
      const isManaged =
        key.startsWith(STORAGE_OVERFLOW_PREFIX) || key.startsWith(STORAGE_INDEX_SHARD_PREFIX)
      if (isManaged && !desiredManagedKeys.has(key)) {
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
      candidate.conversationSummaries = candidate.conversationSummaries.slice(0, 50)
    }
    if (utf8ByteLength(candidate) > MAX_PANEL_POST_BYTES && candidate.conversationSummaries) {
      delete candidate.conversationSummaries
    }
    if (utf8ByteLength(candidate) > MAX_PANEL_POST_BYTES && candidate.sessions) {
      candidate.sessions = candidate.sessions.slice(0, 80)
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

  function watchSessionContinuously(sid: string): void {
    if (!sid || sid === 'new' || disposed) return
    activeWatchingSessions.add(sid)
    idleGracePolls.set(sid, POST_IDLE_GRACE_POLLS)
    ensurePollingLoop()
  }

  async function resolveSessionsAndFocus(): Promise<{
    sessions: SessionSummary[]
    focusedWorkspaceKey: string | null
    focusedWorkspaceName: string | null
    focusedSessionId: string | null
    newlyCreatedSessionId: string | null
    nativeReadTransitionSid: string | null
  }> {
    const [rawSessions, hostCtx, hostAgentsRes, activeWt, hostWorkspacesRes] = await Promise.all([
      cli.listSessions().catch(() => [] as SessionSummary[]),
      orca.host.call('workspace.readContext').catch(() => null),
      orca.host.call('agents.list').catch(() => ({ agents: [] })),
      cli.getActiveWorktreeInfo().catch(() => null),
      orca.host.has('workspace.list')
        ? orca.host.call('workspace.list').catch(() => null)
        : Promise.resolve(null)
    ])

    const botWorkspaceNames = new Map<string, string>(
      Array.from(runtimeBotWorkspaceIds.entries()).map(([k, v]) => [k, v ?? ''])
    )
    for (const ws of hostWorkspacesRes?.workspaces ?? []) {
      if (
        (ws.kind === 'folder' || ws.id.startsWith('folder:')) &&
        isBotWorkspacePath(ws.path, {
          checkDiskMarkers: !ws.hostId || ws.hostId === 'local',
          fsExistsFn: fsExists
        })
      ) {
        botWorkspaceNames.set(ws.id, ws.name || '')
      }
    }
    for (const raw of rawSessions) {
      if (raw.isBot && raw.worktreeId?.startsWith('folder:')) {
        botWorkspaceNames.set(raw.worktreeId, raw.botName || raw.workspace || '')
      }
    }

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

      const wsBotLabel = s.worktreeId ? botWorkspaceNames.get(s.worktreeId) : undefined
      const isBot = Boolean(
        s.isBot ||
          runtimeBotSessionIds.has(s.orcaSessionId) ||
          wsBotLabel !== undefined
      )
      const resolvedBotName = isBot
        ? s.botName ||
          runtimeBotSessionIds.get(s.orcaSessionId) ||
          wsBotLabel ||
          s.workspace ||
          undefined
        : undefined

      return stripUndefined({
        ...s,
        isFocusedWorkspace: inFocused,
        isBot: isBot ? true : undefined,
        botName: resolvedBotName
      })
    })

    // Detect when user clicks back onto a completed background native tab in Orca (`unread: true -> false`),
    // while tracking `unread` across ALL workspaces (`allUnreadBySession`) so completions while in another workspace are never missed.
    let nativeReadTransitionSid: string | null = null
    const allUnreadSource = activeWt?.allUnreadBySession ?? activeWt?.unreadBySession
    if (allUnreadSource) {
      for (const [sid, isUnread] of Object.entries(allUnreadSource)) {
        const wasUnread = prevUnreadBySession.get(sid)
        const inActiveWorkspace =
          activeWtSessionIds.has(sid) ||
          Boolean(activeWt?.unreadBySession && Object.prototype.hasOwnProperty.call(activeWt.unreadBySession, sid))
        if (inActiveWorkspace && wasUnread === true && isUnread === false) {
          nativeReadTransitionSid = sid
          lastNativeFocusedSessionId = sid
        }
        prevUnreadBySession.set(sid, isUnread)
      }
    }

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

    sessions.sort((a, b) => {
      if (a.isFocusedWorkspace !== b.isFocusedWorkspace) {
        return a.isFocusedWorkspace ? -1 : 1
      }
      return b.updatedAt - a.updatedAt
    })

    const focusedWorkspaceSessions = sessions.filter((s) => s.isFocusedWorkspace)
    let focusedSessionId: string | null = null

    if (newlyCreatedSessionId) {
      focusedSessionId = newlyCreatedSessionId
    } else if (
      nativeReadTransitionSid &&
      focusedWorkspaceSessions.some((s) => s.orcaSessionId === nativeReadTransitionSid)
    ) {
      focusedSessionId = nativeReadTransitionSid
    } else if (
      lastNativeFocusedSessionId &&
      focusedWorkspaceSessions.some((s) => s.orcaSessionId === lastNativeFocusedSessionId)
    ) {
      focusedSessionId = lastNativeFocusedSessionId
    } else {
      // Unread native tabs completed in the background and cannot be the currently visible tab
      const visibleCandidates = focusedWorkspaceSessions.filter(
        (s) => activeWt?.unreadBySession?.[s.orcaSessionId] !== true
      )
      const pool = visibleCandidates.length > 0 ? visibleCandidates : focusedWorkspaceSessions
      const workingInFocus = pool.find((s) => s.state === 'working')
      const newestChatInFocus = pool.find((s) => s.kind === 'chat')
      focusedSessionId =
        workingInFocus?.orcaSessionId ||
        newestChatInFocus?.orcaSessionId ||
        pool[0]?.orcaSessionId ||
        null
    }

    return {
      sessions,
      focusedWorkspaceKey,
      focusedWorkspaceName,
      focusedSessionId,
      newlyCreatedSessionId,
      nativeReadTransitionSid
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
      idleGracePolls.delete(sid)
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

    // Bounded retries exhausted: stop watching until session updates or manual retry, and clear UI spinner
    activeWatchingSessions.delete(sid)
    idleGracePolls.delete(sid)
    pollRetryState.delete(sid)
    const focusState = await resolveSessionsAndFocus().catch(() => null)
    const liveRow = focusState?.sessions.find((s) => s.orcaSessionId === sid)
    retryExhaustedAtUpdatedAt.set(sid, liveRow?.updatedAt ?? Date.now())
    ensurePollingLoop()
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
          void syncOneSession(sid, undefined, { mode: 'auto', consumeGracePoll: true }).catch((err) => {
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

  type PlannedAssistantCandidate = CompletedEntryItem & {
    /** When backfilling an earlier turn ahead of an already-stored message, insert before this message ID. */
    insertBeforeMessageId?: string
  }

  /**
   * Aligns already-translated `assistant` messages in `existingMessages` against completed `assistant`
   * entries in `orca agent read --limit 100` via Longest Common Subsequence (breaking ties toward earlier
   * remote indices so newly appended identical replies in later turns remain unmatched and get translated).
   */
  function alignStoredWithRemoteAssistants(
    existingMessages: readonly BilingualMessage[],
    rawEntries: readonly ReadChatEntry[],
    completedItems: readonly CompletedEntryItem[]
  ): {
    remoteAssistants: CompletedEntryItem[]
    unmatchedCandidates: PlannedAssistantCandidate[]
    lastMatchedRIndex: number
  } {
    const remoteAssistants = completedItems.filter((item) => item.role === 'assistant')
    const storedAssistants = existingMessages
      .map((msg, msgIdx) => ({ msg, msgIdx }))
      .filter((x) => x.msg.role === 'assistant')
      .slice(-120)
      .map((x) => ({
        id: x.msg.id,
        msgIdx: x.msgIdx,
        hash: hashAssistantText(x.msg.englishText || x.msg.sourceText)
      }))

    const p = storedAssistants.length
    const m = remoteAssistants.length
    if (m === 0) {
      return { remoteAssistants: [], unmatchedCandidates: [], lastMatchedRIndex: -1 }
    }
    if (p === 0) {
      return {
        remoteAssistants,
        unmatchedCandidates: remoteAssistants.map((item) => ({ ...item })),
        lastMatchedRIndex: -1
      }
    }

    const dp: number[][] = Array.from({ length: p + 1 }, () => new Array<number>(m + 1).fill(0))
    for (let i = p - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (storedAssistants[i].hash === remoteAssistants[j].hash) {
          dp[i][j] = 1 + dp[i + 1][j + 1]
        } else {
          dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1])
        }
      }
    }

    const matchedRemoteToStored = new Map<number, { id: string; msgIdx: number }>()
    let i = 0
    let j = 0
    while (i < p && j < m) {
      if (
        storedAssistants[i].hash === remoteAssistants[j].hash &&
        1 + dp[i + 1][j + 1] === dp[i][j]
      ) {
        matchedRemoteToStored.set(j, storedAssistants[i])
        i += 1
        j += 1
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        i += 1
      } else {
        j += 1
      }
    }

    let lastMatchedRIndex = -1
    const matchedRIndices = Array.from(matchedRemoteToStored.keys()).sort((a, b) => a - b)
    if (matchedRIndices.length > 0) {
      lastMatchedRIndex = matchedRIndices[matchedRIndices.length - 1]
    }

    const unmatchedCandidates: PlannedAssistantCandidate[] = []
    for (let rIdx = 0; rIdx < m; rIdx++) {
      if (matchedRemoteToStored.has(rIdx)) continue
      const cand = remoteAssistants[rIdx]
      const nextMatchedRIdx = matchedRIndices.find((k) => k > rIdx)
      let insertBeforeMessageId: string | undefined
      if (nextMatchedRIdx !== undefined) {
        const anchorStored = matchedRemoteToStored.get(nextMatchedRIdx)!
        const nextRemote = remoteAssistants[nextMatchedRIdx]
        let hasUserBetween = false
        for (let eIdx = cand.entryIndex + 1; eIdx < nextRemote.entryIndex; eIdx++) {
          if (rawEntries[eIdx]?.kind === 'message' && rawEntries[eIdx]?.role === 'user') {
            hasUserBetween = true
            break
          }
        }
        let targetMsgIdx = anchorStored.msgIdx
        if (hasUserBetween) {
          while (targetMsgIdx > 0 && existingMessages[targetMsgIdx - 1]?.role === 'user') {
            targetMsgIdx -= 1
          }
        }
        insertBeforeMessageId = existingMessages[targetMsgIdx]?.id ?? anchorStored.id
      }
      unmatchedCandidates.push(
        insertBeforeMessageId ? { ...cand, insertBeforeMessageId } : { ...cand }
      )
    }

    return {
      remoteAssistants,
      unmatchedCandidates,
      lastMatchedRIndex
    }
  }

  /**
   * Computes which completed assistant replies in `readData.entries` have not yet been translated,
   * using stateless sequence-overlap + stored-message alignment (zero `pendingNewUserTurn` deadlock),
   * self-healing stuck sessions, and supporting both `'auto'` sync and explicit `'backfill'` ("对比补译").
   */
  function selectUnseenCandidates(params: {
    sessionId: string
    entries: readonly ReadChatEntry[]
    isWorking: boolean
    existingConv: ConversationRecord | undefined
    mode?: 'auto' | 'backfill'
  }): {
    candidates: PlannedAssistantCandidate[]
    nextCursor: SyncCursor | null
    legacySeenHashes: string[]
  } {
    const { sessionId, entries, isWorking, existingConv, mode = 'auto' } = params
    const completedItems = extractCompletedMessages(entries, isWorking)
    const currTokens = completedItems.map((item) => item.token)

    // Explicit "对比补译" (`mode === 'backfill'`): idempotently compare all completed assistant replies in
    // `--limit 100` against `existingConv.messages` and backfill every untranslated reply in chronological order.
    if (mode === 'backfill') {
      const alignment = alignStoredWithRemoteAssistants(
        existingConv?.messages ?? [],
        entries,
        completedItems
      )
      return {
        candidates: alignment.unmatchedCandidates,
        nextCursor:
          currTokens.length > 0
            ? { windowTokens: currTokens.slice(-MAX_WINDOW_TOKENS) }
            : (existingConv?.syncCursor
                ? { windowTokens: existingConv.syncCursor.windowTokens.slice(-MAX_WINDOW_TOKENS) }
                : null),
        legacySeenHashes: existingConv?.seenAssistantHashes ?? []
      }
    }

    let lastUserItemIdx = -1
    for (let i = completedItems.length - 1; i >= 0; i--) {
      if (completedItems[i].role === 'user') {
        lastUserItemIdx = i
        break
      }
    }

    // 1. First-time auto-sync of a session that has no stored conversation (or after explicit history delete / pending Bot handoff)
    if (!existingConv) {
      const deletedBaseline = deletedSessionBaselines.get(sessionId)
      const handoffBaseline = handoffBaselineTokens.get(sessionId)
      const activeBaseline = deletedBaseline ?? handoffBaseline
      if (activeBaseline) {
        if (currTokens.length === 0) {
          return { candidates: [], nextCursor: null, legacySeenHashes: [] }
        }
        const overlap = findWindowOverlapWithWorkingTail(activeBaseline, currTokens)
        const after = completedItems
          .slice(overlap)
          .filter((item) => item.role === 'assistant')
        return {
          candidates: after,
          nextCursor: after.length > 0 ? { windowTokens: currTokens.slice(-MAX_WINDOW_TOKENS) } : null,
          legacySeenHashes: []
        }
      }

      // Translate ALL completed assistant replies in the latest turn (not just `.slice(-1)`), while keeping older pre-plugin turns in baseline
      const latestTurnAssistants = completedItems.filter(
        (item, idx) => item.role === 'assistant' && idx > lastUserItemIdx
      )
      return {
        candidates: latestTurnAssistants,
        nextCursor: { windowTokens: currTokens.slice(-MAX_WINDOW_TOKENS) },
        legacySeenHashes: completedItems
          .filter((x, idx) => x.role === 'assistant' && idx <= lastUserItemIdx)
          .map((x) => x.hash)
      }
    }

    // 2. Stateless cursor overlap + self-healing stored-history reconciliation (replaces `pendingNewUserTurn`)
    if (existingConv.syncCursor) {
      const cursor = existingConv.syncCursor
      const effectiveWindow =
        cursor.windowTokens.length > 0 ? cursor.windowTokens : (cursor.preSendTokens ?? [])

      if (currTokens.length === 0) {
        return {
          candidates: [],
          nextCursor: { windowTokens: effectiveWindow.slice(-MAX_WINDOW_TOKENS) },
          legacySeenHashes: existingConv.seenAssistantHashes ?? []
        }
      }

      const overlap = findWindowOverlapWithWorkingTail(effectiveWindow, currTokens)
      const alignment = alignStoredWithRemoteAssistants(
        existingConv.messages,
        entries,
        completedItems
      )
      const selectedEntryIndices = new Set<number>()
      if (overlap > 0 || alignment.lastMatchedRIndex < 0) {
        for (let idx = overlap; idx < completedItems.length; idx++) {
          if (completedItems[idx].role === 'assistant') {
            selectedEntryIndices.add(completedItems[idx].entryIndex)
          }
        }
      }

      // Self-heal any session (including legacy `pendingNewUserTurn: true` deadlocks or prematurely advanced cursors)
      // by checking completed assistant replies that appear AFTER the last translated assistant in `existingConv.messages`.
      if (alignment.lastMatchedRIndex >= 0) {
        for (
          let rIdx = alignment.lastMatchedRIndex + 1;
          rIdx < alignment.remoteAssistants.length;
          rIdx++
        ) {
          selectedEntryIndices.add(alignment.remoteAssistants[rIdx].entryIndex)
        }
      }

      const candidates = alignment.remoteAssistants.filter((item) =>
        selectedEntryIndices.has(item.entryIndex)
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

  async function runSingleSyncPass(
    sessionId: string,
    environment: string | undefined,
    mode: 'auto' | 'backfill',
    epochAtStart: number,
    consumeGracePoll: boolean
  ): Promise<{
    syncedCount: number
    sessionState: string
    skippedStreamingTail?: boolean
    conversation: ConversationRecord | null
  }> {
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
    const isTerminalAlreadyDone =
      (liveRow?.kind === 'terminal' || readData.kind === 'terminal') &&
      liveRow?.state === 'done'
    const isWorking =
      sessionState === 'working' || (!isTerminalAlreadyDone && readData.state === 'working')

    const lastRawEntry = readData.entries[readData.entries.length - 1]
    const lastRawText = (lastRawEntry?.text ?? '').trim()
    const hasWorkingAssistantTail = Boolean(
      isWorking &&
        lastRawEntry &&
        lastRawEntry.kind === 'message' &&
        lastRawEntry.role === 'assistant' &&
        lastRawText
    )

    // The session can stay `working` long after its final reply (background shells / sub-agents still
    // running). Treat a trailing reply that has not changed for `tailSettleMs` as complete.
    let tailSettled = false
    if (hasWorkingAssistantTail) {
      const tailHash = hashAssistantText(lastRawText)
      const seen = workingTailObservations.get(sessionId)
      if (seen && seen.hash === tailHash) {
        tailSettled = readCompletedAt - seen.firstSeenAt >= tailSettleMs
      } else {
        workingTailObservations.set(sessionId, { hash: tailHash, firstSeenAt: readCompletedAt })
      }
    } else {
      workingTailObservations.delete(sessionId)
    }
    const skippedStreamingTail = hasWorkingAssistantTail && !tailSettled
    const isTailStillOpen = isWorking && !tailSettled

    const plan = selectUnseenCandidates({
      sessionId,
      entries: readData.entries,
      isWorking: isTailStillOpen,
      existingConv: initialConv,
      mode
    })

    // If an early-settled tail was later extended by the agent, replace that translation instead of appending.
    const settledTail = settledTailTranslations.get(sessionId)
    const replacementTargets = new Map<number, string>()
    if (settledTail) {
      for (const candidate of plan.candidates) {
        if (
          candidate.text !== settledTail.englishText &&
          candidate.text.startsWith(settledTail.englishText)
        ) {
          replacementTargets.set(candidate.entryIndex, settledTail.messageId)
        }
      }
    }
    const lastRawEntryIndex = readData.entries.length - 1

    let sessionChunkCache = pendingRetryChunkCache.get(sessionId)
    if (!sessionChunkCache) {
      sessionChunkCache = new Map<string, string>()
      pendingRetryChunkCache.set(sessionId, sessionChunkCache)
    }
    const cachedPostFn: HttpPostJsonFn = async (url, headers, body, timeoutMs) => {
      const cacheKey = createHash('sha1').update(`${url}\0${body}`).digest('hex')
      const cached = sessionChunkCache!.get(cacheKey)
      if (cached !== undefined) {
        return { status: 200, text: cached }
      }
      const res = await postFn(url, headers, body, timeoutMs)
      if (res.status >= 200 && res.status < 300 && sessionChunkCache!.size < 256) {
        sessionChunkCache!.set(cacheKey, res.text)
      }
      return res
    }

    const newlyTranslated: {
      message: BilingualMessage
      insertBeforeMessageId?: string
      replacesMessageId?: string
      isSettledWorkingTail?: boolean
    }[] = []
    for (let idx = 0; idx < plan.candidates.length; idx++) {
      const candidate = plan.candidates[idx]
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
            cachedPostFn
          )

      newlyTranslated.push({
        message: {
          id: generateId('asst'),
          role: 'assistant',
          sourceText: translatedReply,
          englishText: candidate.text,
          createdAt: readCompletedAt + idx
        },
        insertBeforeMessageId: candidate.insertBeforeMessageId,
        replacesMessageId: replacementTargets.get(candidate.entryIndex),
        isSettledWorkingTail: tailSettled && candidate.entryIndex === lastRawEntryIndex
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

      if (mode === 'backfill') {
        deletedSessionBaselines.delete(sessionId)
      }

      const freshMap = await loadConversationsUnlocked()
      const latestConv = freshMap[sessionId]
      const concurrentUserSendAdded = Boolean(
        latestConv?.messages.some((m) => m.role === 'user' && !initialMsgIds.has(m.id))
      )

      let mergedConv: ConversationRecord | undefined = latestConv
      let needsPersist = false

      if (!mergedConv) {
        if (newlyTranslated.length > 0) {
          deletedSessionBaselines.delete(sessionId)
          const addedMsgs = newlyTranslated.map((x) => x.message)
          mergedConv = {
            sessionId,
            environment: targetEnv || 'local',
            title: liveRow?.title || `Session ${sessionId.slice(0, 8)}`,
            agent: liveRow?.agent || readData.agent || cfg.view.defaultAgent,
            workspace: liveRow?.workspace || '~',
            kind: liveRow?.kind || readData.kind || 'chat',
            updatedAt: Date.now(),
            seenAssistantHashes: plan.legacySeenHashes,
            syncCursor: plan.nextCursor
              ? { windowTokens: plan.nextCursor.windowTokens.slice(-MAX_WINDOW_TOKENS) }
              : undefined,
            syncedAssistantCount: addedMsgs.length,
            lastAssistantSignature:
              addedMsgs.length > 0
                ? hashAssistantText(addedMsgs[addedMsgs.length - 1].englishText)
                : '',
            messages: addedMsgs
          }
          needsPersist = true
        }
      } else {
        const baseMessages = [...mergedConv.messages]
        if (newlyTranslated.length > 0) {
          for (const item of newlyTranslated) {
            if (item.replacesMessageId) {
              const targetIdx = baseMessages.findIndex((m) => m.id === item.replacesMessageId)
              const isLastAssistant =
                targetIdx >= 0 &&
                !baseMessages.slice(targetIdx + 1).some((m) => m.role === 'assistant')
              if (isLastAssistant) {
                baseMessages[targetIdx] = {
                  ...item.message,
                  id: baseMessages[targetIdx].id,
                  createdAt: baseMessages[targetIdx].createdAt
                }
                item.message = baseMessages[targetIdx]
                continue
              }
            }
            if (item.insertBeforeMessageId) {
              const anchorIdx = baseMessages.findIndex((m) => m.id === item.insertBeforeMessageId)
              if (anchorIdx >= 0) {
                baseMessages.splice(anchorIdx, 0, item.message)
                continue
              }
            }
            // Insert tail replies before any concurrent user message appended AFTER this sync began
            const firstConcurrentUserIdx = baseMessages.findIndex(
              (m) => m.role === 'user' && !initialMsgIds.has(m.id)
            )
            if (firstConcurrentUserIdx >= 0) {
              baseMessages.splice(firstConcurrentUserIdx, 0, item.message)
            } else {
              baseMessages.push(item.message)
            }
          }
          needsPersist = true
        }

        // Keep whichever `windowTokens` is further ahead if a concurrent `bilingual.send` updated it,
        // and strip any legacy `pendingNewUserTurn` / `preSendTokens` fields cleanly.
        const plannedTokens = plan.nextCursor?.windowTokens ?? []
        const latestTokens = mergedConv.syncCursor?.windowTokens ?? []
        let nextWindowTokens = plannedTokens.length > 0 ? plannedTokens : latestTokens
        if (
          plannedTokens.length > 0 &&
          latestTokens.length > plannedTokens.length &&
          findSuffixPrefixOverlap(plannedTokens, latestTokens) === plannedTokens.length
        ) {
          nextWindowTokens = latestTokens
        }
        const mergedCursor: SyncCursor | undefined =
          nextWindowTokens.length > 0 || mergedConv.syncCursor
            ? { windowTokens: nextWindowTokens.slice(-MAX_WINDOW_TOKENS) }
            : undefined

        const hadLegacyDeadlockFields = Boolean(
          mergedConv.syncCursor?.pendingNewUserTurn !== undefined ||
            mergedConv.syncCursor?.preSendTokens !== undefined
        )
        const cursorChanged =
          hadLegacyDeadlockFields ||
          JSON.stringify(mergedCursor?.windowTokens ?? null) !==
            JSON.stringify(mergedConv.syncCursor?.windowTokens ?? null)
        if (cursorChanged) {
          needsPersist = true
        }

        const tailTranslated = newlyTranslated[newlyTranslated.length - 1]?.message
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
          lastAssistantSignature: tailTranslated
            ? hashAssistantText(tailTranslated.englishText)
            : mergedConv.lastAssistantSignature,
          messages: baseMessages
        }
      }

      // Keep watching while remote is working OR while post-idle grace ticks remain (catches delayed transcript flushes after `done`)
      if (activeWatchingSessions.has(sessionId)) {
        if (isWorking || concurrentUserSendAdded) {
          idleGracePolls.set(sessionId, POST_IDLE_GRACE_POLLS)
        } else if (newlyTranslated.length > 0) {
          activeWatchingSessions.delete(sessionId)
          idleGracePolls.delete(sessionId)
          ensurePollingLoop()
        } else if (consumeGracePoll) {
          const remaining = (idleGracePolls.get(sessionId) ?? POST_IDLE_GRACE_POLLS) - 1
          if (remaining > 0) {
            idleGracePolls.set(sessionId, remaining)
          } else {
            activeWatchingSessions.delete(sessionId)
            idleGracePolls.delete(sessionId)
            ensurePollingLoop()
          }
        }
      }

      if (newlyTranslated.length > 0) {
        handoffBaselineTokens.delete(sessionId)
        handoffWatchedSessions.delete(sessionId)
      }

      if (mergedConv && needsPersist) {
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

    if (newlyTranslated.length > 0) {
      const tail = newlyTranslated[newlyTranslated.length - 1]
      if (tail.isSettledWorkingTail) {
        settledTailTranslations.set(sessionId, {
          englishText: tail.message.englishText,
          messageId: tail.message.id
        })
      } else {
        settledTailTranslations.delete(sessionId)
      }
    }

    const hadPriorRetryError = pollRetryState.has(sessionId)
    pollRetryState.delete(sessionId)
    pendingRetryChunkCache.delete(sessionId)
    if (liveRow) {
      lastSyncedRemoteStamp.set(sessionId, `${sessionState}:${liveRow.updatedAt}`)
    }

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
      skippedStreamingTail: skippedStreamingTail ? true : undefined,
      conversation: commitResult.conversation
        ? sliceConversationWindow(commitResult.conversation, {
            maxBytes: MAX_CONV_PAGE_BYTES
          })
        : null
    })
  }

  async function syncOneSession(
    sessionId: string,
    environment?: string,
    options?: { mode?: 'auto' | 'backfill'; consumeGracePoll?: boolean }
  ): Promise<{
    syncedCount: number
    sessionState: string
    skippedStreamingTail?: boolean
    conversation: ConversationRecord | null
  }> {
    const requestedMode = options?.mode ?? 'auto'
    const consumeGracePoll = Boolean(options?.consumeGracePoll)
    const existingSync = inFlightSyncs.get(sessionId)
    if (existingSync) {
      if (requestedMode === 'backfill' || existingSync.pendingMode === null) {
        existingSync.pendingMode = requestedMode
      }
      if (environment) {
        existingSync.pendingEnv = environment
      }
      return await existingSync.promise
    }

    const epochAtStart = sessionDeleteEpoch.get(sessionId) ?? 0
    const syncEntry: {
      promise: Promise<{
        syncedCount: number
        sessionState: string
        skippedStreamingTail?: boolean
        conversation: ConversationRecord | null
      }>
      pendingMode: 'auto' | 'backfill' | null
      pendingEnv?: string
    } = {
      promise: Promise.resolve({ syncedCount: 0, sessionState: 'waiting', conversation: null }),
      pendingMode: null,
      pendingEnv: environment
    }

    syncEntry.promise = (async () => {
      try {
        let totalSynced = 0
        let curMode: 'auto' | 'backfill' = requestedMode
        let curEnv = environment
        let latestOut = await runSingleSyncPass(
          sessionId,
          curEnv,
          curMode,
          epochAtStart,
          consumeGracePoll
        )
        totalSynced += latestOut.syncedCount

        let extraRuns = 0
        while (
          syncEntry.pendingMode !== null &&
          extraRuns < 2 &&
          !disposed &&
          (sessionDeleteEpoch.get(sessionId) ?? 0) === epochAtStart
        ) {
          curMode = syncEntry.pendingMode
          curEnv = syncEntry.pendingEnv ?? curEnv
          syncEntry.pendingMode = null
          extraRuns += 1
          latestOut = await runSingleSyncPass(sessionId, curEnv, curMode, epochAtStart, false)
          totalSynced += latestOut.syncedCount
        }

        return stripUndefined({
          ...latestOut,
          syncedCount: totalSynced
        })
      } finally {
        inFlightSyncs.delete(sessionId)
      }
    })()

    inFlightSyncs.set(sessionId, syncEntry)
    return await syncEntry.promise
  }

  /**
   * Continuously monitors all active/open sessions across tabs and workspaces so switching sessions
   * never interrupts background listening or misses replies completed in background tabs.
   */
  async function monitorOpenSessionsInBackground(
    sessions: readonly SessionSummary[]
  ): Promise<void> {
    if (disposed || sessions.length === 0) return
    const storedMap = await withStorageLock(() => loadConversationsUnlocked()).catch(() => ({} as Record<string, ConversationRecord>))

    for (const s of sessions) {
      const sid = s.orcaSessionId
      const exhaustedAt = retryExhaustedAtUpdatedAt.get(sid)
      if (exhaustedAt !== undefined) {
        if (s.state === 'working' || s.updatedAt > exhaustedAt) {
          retryExhaustedAtUpdatedAt.delete(sid)
        } else {
          continue
        }
      }

      const conv = storedMap[sid]
      const isTracked = Boolean(conv) || handoffWatchedSessions.has(sid)
      if (s.state === 'working' && (isTracked || s.isFocusedWorkspace)) {
        watchSessionContinuously(sid)
        continue
      }

      if (isTracked) {
        const stamp = `${s.state}:${s.updatedAt}`
        const prevStamp = lastSyncedRemoteStamp.get(sid)
        const hasLegacyDeadlockCursor = Boolean(
          conv?.syncCursor?.pendingNewUserTurn || conv?.syncCursor?.preSendTokens
        )
        if (hasLegacyDeadlockCursor || prevStamp !== stamp) {
          void syncOneSession(sid, s.environment).catch((err) => {
            void handleBackgroundSyncFailure(sid, err)
          })
        }
      }
    }
  }

  async function broadcastFocusAndNewTabs(): Promise<void> {
    if (disposed) return
    const focusState = await resolveSessionsAndFocus().catch(() => null)
    if (!focusState) return

    void monitorOpenSessionsInBackground(focusState.sessions)

    const wsChanged =
      lastBroadcastWorkspaceKey !== undefined &&
      focusState.focusedWorkspaceKey !== lastBroadcastWorkspaceKey
    lastBroadcastWorkspaceKey = focusState.focusedWorkspaceKey

    const focusKey = `${focusState.focusedWorkspaceKey ?? ''}::${focusState.focusedSessionId ?? ''}`
    const newlySpawned = focusState.newlyCreatedSessionId
    const nativeReadSid = focusState.nativeReadTransitionSid

    const autoSwitchTarget =
      newlySpawned ?? nativeReadSid ?? (wsChanged ? focusState.focusedSessionId : undefined)

    if (newlySpawned) {
      lastNativeFocusedSessionId = newlySpawned
      watchSessionContinuously(newlySpawned)
    }

    if (autoSwitchTarget && autoSwitchTarget !== 'new') {
      retryExhaustedAtUpdatedAt.delete(autoSwitchTarget)
      void syncOneSession(autoSwitchTarget).catch((err) => {
        void handleBackgroundSyncFailure(autoSwitchTarget, err)
      })
    }

    if (focusKey !== lastBroadcastFocusKey || Boolean(autoSwitchTarget)) {
      lastBroadcastFocusKey = focusKey
      postStateUpdatedSafe({
        sessions: focusState.sessions,
        activeSessionIds: Array.from(activeWatchingSessions),
        focusedWorkspaceKey: focusState.focusedWorkspaceKey,
        focusedWorkspaceName: focusState.focusedWorkspaceName,
        focusedSessionId: focusState.focusedSessionId,
        autoSwitchSessionId: autoSwitchTarget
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

  // Listen to agent & workspace events without stealing focus to background-completing tabs
  orca.events.on('agent.status.changed', async (payload) => {
    const orcaSid = extractOrcaSessionIdFromPaneKey(payload.paneKey)
    if (orcaSid && payload.state === 'working') {
      retryExhaustedAtUpdatedAt.delete(orcaSid)
      watchSessionContinuously(orcaSid)
    }
    await broadcastFocusAndNewTabs()
    if (payload.state === 'waiting' || payload.state === 'done') {
      const targets = new Set<string>(activeWatchingSessions)
      if (orcaSid) {
        const storedMap = await withStorageLock(() => loadConversationsUnlocked()).catch(() => ({}))
        if (
          activeWatchingSessions.has(orcaSid) ||
          handoffWatchedSessions.has(orcaSid) ||
          Boolean(storedMap[orcaSid])
        ) {
          targets.add(orcaSid)
        }
      }
      for (const sid of targets) {
        await syncOneSession(sid).catch((err) => {
          void handleBackgroundSyncFailure(sid, err)
        })
      }
    }
  })

  orca.events.on('workspace.changed', async () => {
    lastNativeFocusedSessionId = null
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
    lastBroadcastWorkspaceKey = focusState.focusedWorkspaceKey
    lastBroadcastFocusKey = `${focusState.focusedWorkspaceKey ?? ''}::${focusState.focusedSessionId ?? ''}`
    void monitorOpenSessionsInBackground(focusState.sessions)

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

    const cachedDrafts = snapshotDraftsForWire(focusState.focusedSessionId)
    return stripUndefined({
      sessions: focusState.sessions,
      conversations: windowedConversations,
      conversationSummaries: summaries,
      drafts: Object.keys(cachedDrafts).length > 0 ? cachedDrafts : undefined,
      activeSessionIds: Array.from(activeWatchingSessions),
      focusedWorkspaceKey: focusState.focusedWorkspaceKey,
      focusedWorkspaceName: focusState.focusedWorkspaceName,
      focusedSessionId: focusState.focusedSessionId,
      config: cfg.view
    })
  })

  orca.panels.handle('bilingual.saveDrafts', async (input) => {
    const savedCount = applyDraftCacheUpdates(input?.updates ?? {})
    return { ok: true as const, savedCount }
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

  async function loadSingleConversationUnlocked(
    targetSessionId: string
  ): Promise<ConversationRecord | null> {
    const raw = await orca.storage.get(STORAGE_CONVERSATIONS_KEY)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return null
    }

    let rawConv: ConversationRecord | undefined
    if (
      '__shardedIndexV2' in raw &&
      (raw as unknown as ShardedConversationsIndexV2).__shardedIndexV2 === true
    ) {
      const sharded = raw as unknown as ShardedConversationsIndexV2
      if (
        sharded.inlineRecords &&
        Object.prototype.hasOwnProperty.call(sharded.inlineRecords, targetSessionId)
      ) {
        rawConv = sharded.inlineRecords[targetSessionId]
      } else if (Array.isArray(sharded.indexShardKeys)) {
        for (const shardKey of sharded.indexShardKeys) {
          const shard = await orca.storage.get(shardKey).catch(() => null)
          if (
            shard &&
            typeof shard === 'object' &&
            !Array.isArray(shard) &&
            Object.prototype.hasOwnProperty.call(shard, targetSessionId)
          ) {
            rawConv = (shard as unknown as Record<string, ConversationRecord>)[targetSessionId]
            break
          }
        }
      }
    } else if (Object.prototype.hasOwnProperty.call(raw, targetSessionId)) {
      rawConv = (raw as unknown as Record<string, ConversationRecord>)[targetSessionId]
    }

    if (!rawConv || typeof rawConv !== 'object') {
      return null
    }

    const combinedEntries: unknown[] = []
    if (Array.isArray(rawConv.overflowPageKeys) && rawConv.overflowPageKeys.length > 0) {
      const pageValues = await Promise.all(
        rawConv.overflowPageKeys.map((key) => orca.storage.get(key).catch(() => null))
      )
      for (const page of pageValues) {
        if (Array.isArray(page)) {
          combinedEntries.push(...page)
        }
      }
    }
    if (Array.isArray(rawConv.messages)) {
      combinedEntries.push(...rawConv.messages)
    }

    const fullMessages = decodeStorageEntriesToMessages(combinedEntries)
    return {
      ...rawConv,
      messages: fullMessages,
      totalMessageCount: fullMessages.length,
      windowStartIndex: 0,
      hasEarlierMessages: false
    }
  }

  orca.panels.handle('bilingual.getMessageChunk', async (input) => {
    const fullConv = await withStorageLock(() => loadSingleConversationUnlocked(input.sessionId))
    const msg = fullConv?.messages.find((m) => m.id === input.messageId)
    if (!msg) {
      return {
        found: false,
        chunk: '',
        nextOffsetChars: 0,
        totalChars: 0,
        done: true
      }
    }
    const fullText = input.field === 'englishText' ? msg.englishText : msg.sourceText
    const startOffset = Math.min(Math.max(0, Math.floor(input.offsetChars ?? 0)), fullText.length)
    const maxBytes = Math.min(
      Math.max(input.maxBytes ?? MAX_MESSAGE_CHUNK_BYTES, 16 * 1024),
      MAX_MESSAGE_CHUNK_BYTES
    )
    const { slice, nextOffset } = takeMaxJsonUtf8Prefix(fullText, startOffset, maxBytes)
    return {
      found: true,
      chunk: slice,
      nextOffsetChars: nextOffset,
      totalChars: fullText.length,
      done: nextOffset >= fullText.length
    }
  })

  orca.panels.handle('bilingual.refreshSessions', async (input) => {
    const focusState = await resolveSessionsAndFocus()
    const autoSwitchSessionId =
      focusState.newlyCreatedSessionId ?? focusState.nativeReadTransitionSid ?? undefined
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
      focusedSessionId: focusState.focusedSessionId,
      autoSwitchSessionId
    })
    return stripUndefined({
      sessions: focusState.sessions,
      focusedWorkspaceKey: focusState.focusedWorkspaceKey,
      focusedWorkspaceName: focusState.focusedWorkspaceName,
      focusedSessionId: focusState.focusedSessionId,
      autoSwitchSessionId,
      syncedNewReplies
    })
  })

  orca.panels.handle('bilingual.copyText', async ({ sessionId, text }) => {
    const lossless =
      sessionId && handoffFullEnglishCache.has(sessionId)
        ? handoffFullEnglishCache.get(sessionId)!
        : text
    return stripUndefined(await copyFn(lossless))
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

    const buildBotHandoffResult = async (
      reason: 'proactive_bot_session' | 'host_bot_request_type',
      focusSnapshot: Awaited<ReturnType<typeof resolveSessionsAndFocus>>
    ) => {
      if (handoffFullEnglishCache.size >= 40 && !handoffFullEnglishCache.has(sessionId)) {
        const oldestKey = handoffFullEnglishCache.keys().next().value
        if (oldestKey) handoffFullEnglishCache.delete(oldestKey)
      }
      handoffFullEnglishCache.set(sessionId, englishCore)
      handoffWatchedSessions.add(sessionId)
      pollRetryState.delete(sessionId)
      retryExhaustedAtUpdatedAt.delete(sessionId)

      const liveRow = focusSnapshot.sessions.find((s) => s.orcaSessionId === sessionId)
      if (liveRow) {
        lastSyncedRemoteStamp.set(sessionId, `${liveRow.state}:${liveRow.updatedAt}`)
      }

      const existingConv = await withStorageLock(async () => {
        const map = await loadConversationsUnlocked()
        const cur = map[sessionId]
        if (!cur) {
          handoffBaselineTokens.set(sessionId, preSendTokens)
        }
        return cur ?? null
      })

      const copyRes = await copyFn(englishCore)
      const { slice: wireEnglish, nextOffset } = takeMaxJsonUtf8Prefix(
        englishCore,
        0,
        200 * 1024
      )
      const englishTruncated = nextOffset < englishCore.length
      const { slice: wireSource } = takeMaxJsonUtf8Prefix(trimmedSource, 0, 96 * 1024)

      const botHandoff: BotHandoffPayload = stripUndefined({
        sessionId,
        botName: liveRow?.botName || runtimeBotSessionIds.get(sessionId) || liveRow?.workspace || undefined,
        sourceText: wireSource,
        englishText: wireEnglish,
        englishTruncated: englishTruncated ? true : undefined,
        copied: copyRes.copied,
        copyError: copyRes.copied ? undefined : copyRes.error,
        reason,
        createdAt: Date.now()
      })

      const windowedExisting = existingConv
        ? sliceConversationWindow(existingConv, { maxBytes: 320 * 1024 })
        : null

      postStateUpdatedSafe({
        sessions: focusSnapshot.sessions,
        activeSessionIds: Array.from(activeWatchingSessions),
        focusedWorkspaceKey: focusSnapshot.focusedWorkspaceKey,
        focusedWorkspaceName: focusSnapshot.focusedWorkspaceName,
        syncError: null
      })

      return stripUndefined({
        mode: 'bot_handoff' as const,
        sessionId,
        conversation: windowedExisting,
        sessions: focusSnapshot.sessions,
        botHandoff
      })
    }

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
      const [preFocusState, priorRead] = await Promise.all([
        resolveSessionsAndFocus(),
        cli.readSession(sessionId, 100, environment).catch(() => null)
      ])
      if (priorRead) {
        const completed = extractCompletedMessages(
          priorRead.entries,
          priorRead.state === 'working'
        )
        preSendTokens = completed.map((x) => x.token).slice(-MAX_WINDOW_TOKENS)
        for (const item of completed) {
          if (item.role === 'assistant') {
            preSendHashes.add(item.hash)
          }
        }
      }

      const preLiveRow = preFocusState.sessions.find((s) => s.orcaSessionId === sessionId)
      const proactivelyKnownBot = Boolean(
        preLiveRow?.isBot ||
          runtimeBotSessionIds.has(sessionId) ||
          (preLiveRow?.worktreeId && runtimeBotWorkspaceIds.has(preLiveRow.worktreeId))
      )

      if (proactivelyKnownBot) {
        return await buildBotHandoffResult('proactive_bot_session', preFocusState)
      }

      try {
        await cli.sendToChat({
          sessionId,
          englishPrompt: englishCore,
          environment
        })
      } catch (sendErr) {
        if (isBotRequestTypeError(sendErr)) {
          const inferredBotName = preLiveRow?.botName || preLiveRow?.workspace || undefined
          runtimeBotSessionIds.set(sessionId, inferredBotName)
          if (preLiveRow?.worktreeId?.startsWith('folder:')) {
            runtimeBotWorkspaceIds.set(preLiveRow.worktreeId, inferredBotName)
          }
          const patchedSessions = preFocusState.sessions.map((s) => {
            if (
              s.orcaSessionId === sessionId ||
              (preLiveRow?.worktreeId?.startsWith('folder:') && s.worktreeId === preLiveRow.worktreeId)
            ) {
              return stripUndefined({
                ...s,
                isBot: true,
                botName: s.botName || inferredBotName || s.workspace || undefined
              })
            }
            return s
          })
          return await buildBotHandoffResult('host_bot_request_type', {
            ...preFocusState,
            sessions: patchedSessions
          })
        }
        throw sendErr
      }
    }

    const sendCompletedAt = Date.now()
    lastNativeFocusedSessionId = targetSessionId
    knownSessionIds.add(targetSessionId)
    pollRetryState.delete(targetSessionId)
    retryExhaustedAtUpdatedAt.delete(targetSessionId)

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
              windowTokens: baseWindowTokens.slice(-MAX_WINDOW_TOKENS)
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

    applyDraftCacheUpdates(
      sessionId === targetSessionId
        ? { [sessionId]: '' }
        : { [sessionId]: '', [targetSessionId]: '' }
    )
    watchSessionContinuously(targetSessionId)

    const windowedUpdated = sliceConversationWindow(updatedConv, {
      maxBytes: 380 * 1024
    })
    const wireUserMessage = projectMessageForWire(userMessage, 128 * 1024)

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
      message: wireUserMessage,
      conversation: windowedUpdated,
      sessions: focusState.sessions
    })
  })

  orca.panels.handle('bilingual.syncSession', async ({ sessionId, environment, mode }) => {
    pollRetryState.delete(sessionId)
    retryExhaustedAtUpdatedAt.delete(sessionId)
    return await syncOneSession(sessionId, environment, { mode })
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
      idleGracePolls.delete(sessionId)
      handoffWatchedSessions.delete(sessionId)
      handoffBaselineTokens.delete(sessionId)
      handoffFullEnglishCache.delete(sessionId)
      pollRetryState.delete(sessionId)
      pendingRetryChunkCache.delete(sessionId)
      retryExhaustedAtUpdatedAt.delete(sessionId)
      lastSyncedRemoteStamp.delete(sessionId)
      workingTailObservations.delete(sessionId)
      settledTailTranslations.delete(sessionId)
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
    pendingRetryChunkCache.clear()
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
    inFlightSyncs.clear()
    draftCacheEntries.clear()
    draftCacheLoaded = false
    activeWatchingSessions.clear()
    idleGracePolls.clear()
    handoffWatchedSessions.clear()
    handoffBaselineTokens.clear()
    handoffFullEnglishCache.clear()
    runtimeBotSessionIds.clear()
    runtimeBotWorkspaceIds.clear()
    pollRetryState.clear()
    pendingRetryChunkCache.clear()
    retryExhaustedAtUpdatedAt.clear()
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
