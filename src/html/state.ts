// Panel state and pure helpers for the HTML panel. No DOM and no Orca APIs here, so it runs in Node tests.
import type {
  BilingualMessage,
  BotHandoffPayload,
  ConversationRecord,
  ConversationSummary,
  SessionSummary,
  TranslatorConfigView
} from '../protocol'

export type TabId = 'chat' | 'history' | 'settings'

export type Banners = {
  error: string
  warning: string
  info: string
}

export type AppState = {
  loadingInitial: boolean
  tab: TabId
  sessions: SessionSummary[]
  conversations: Record<string, ConversationRecord>
  summaries: ConversationSummary[]
  activeSessionIds: string[]
  focusedWorkspaceKey: string | null
  focusedWorkspaceName: string | null
  config: TranslatorConfigView | null
  selectedSessionId: string
  autoFollow: boolean
  newAgent: string
  drafts: Record<string, string>
  sending: string[]
  backfilling: string[]
  loadingPage: string[]
  /** `${sessionId}:${messageId}` keys whose truncated text is being loaded. */
  hydrating: string[]
  syncing: boolean
  botHandoffs: Record<string, BotHandoffPayload>
  copying: string[]
  banners: Banners
  savingSettings: boolean
  testingApi: boolean
  settingsInputs: { apiKey: string; baseUrl: string; csvPath: string }
}

export function createInitialState(prefs?: Partial<Pick<AppState, 'tab' | 'autoFollow' | 'newAgent'>>): AppState {
  return {
    loadingInitial: true,
    tab: prefs?.tab ?? 'chat',
    sessions: [],
    conversations: {},
    summaries: [],
    activeSessionIds: [],
    focusedWorkspaceKey: null,
    focusedWorkspaceName: null,
    config: null,
    selectedSessionId: 'new',
    autoFollow: prefs?.autoFollow ?? true,
    newAgent: prefs?.newAgent ?? '',
    drafts: {},
    sending: [],
    backfilling: [],
    loadingPage: [],
    hydrating: [],
    syncing: false,
    botHandoffs: {},
    copying: [],
    banners: { error: '', warning: '', info: '' },
    savingSettings: false,
    testingApi: false,
    settingsInputs: { apiKey: '', baseUrl: '', csvPath: '' }
  }
}

/** Minimal observable store. Listeners run synchronously; the view batches its own renders. */
export type Store = {
  get(): AppState
  update(patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)): void
  subscribe(listener: (state: AppState, prev: AppState) => void): () => void
}

export function createStore(initial: AppState): Store {
  let state = initial
  const listeners = new Set<(state: AppState, prev: AppState) => void>()
  return {
    get: () => state,
    update(patch) {
      const prev = state
      const delta = typeof patch === 'function' ? patch(state) : patch
      state = { ...state, ...delta }
      for (const l of Array.from(listeners)) l(state, prev)
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
}

export const addId = (list: readonly string[], id: string): string[] =>
  list.includes(id) ? [...list] : [...list, id]
export const removeId = (list: readonly string[], id: string): string[] => list.filter((x) => x !== id)

export function estimateUtf8Bytes(s: string): number {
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

/** Keeps the most-loaded copy of a message whose text the panel already completed on demand. */
export function mergeMessagePreservingHydrated(
  existingById: Map<string, BilingualMessage>,
  incoming: BilingualMessage
): BilingualMessage {
  if (!incoming.sourceTruncated) return incoming
  const prev = existingById.get(incoming.id)
  if (!prev) return incoming
  const prevLoaded = prev.sourceTruncated ? (prev.loadedSourceChars ?? prev.sourceText.length) : prev.sourceText.length
  const incLoaded = incoming.loadedSourceChars ?? incoming.sourceText.length
  if (!prev.sourceTruncated || prevLoaded > incLoaded) return prev
  return incoming
}

/** Merges a worker window into what the panel holds, keeping earlier pages the user already loaded. */
export function mergeUpdatedWindow(
  existing: ConversationRecord | undefined,
  incoming: ConversationRecord
): ConversationRecord {
  if (!existing || existing.messages.length === 0) return incoming
  const existingById = new Map(existing.messages.map((m) => [m.id, m] as const))
  const merged = incoming.messages.map((m) => mergeMessagePreservingHydrated(existingById, m))
  const existingStart = existing.windowStartIndex ?? 0
  const incomingStart = incoming.windowStartIndex ?? 0
  if (existingStart < incomingStart) {
    const prefix = existing.messages.slice(0, incomingStart - existingStart)
    return {
      ...incoming,
      messages: [...prefix, ...merged],
      windowStartIndex: existingStart,
      hasEarlierMessages: existingStart > 0
    }
  }
  return { ...incoming, messages: merged }
}

/** Prepends an earlier page returned by `bilingual.getConversationPage`. */
export function prependEarlierPage(current: ConversationRecord, page: ConversationRecord): ConversationRecord {
  const known = new Set(current.messages.map((m) => m.id))
  const older = page.messages.filter((m) => !known.has(m.id))
  const messages = [...older, ...current.messages]
  const nextStart = page.windowStartIndex ?? 0
  return {
    ...current,
    messages,
    totalMessageCount: page.totalMessageCount ?? current.totalMessageCount ?? messages.length,
    windowStartIndex: nextStart,
    hasEarlierMessages: nextStart > 0
  }
}

export function summaryFromConversation(conv: ConversationRecord): ConversationSummary {
  const last = conv.messages[conv.messages.length - 1]
  return {
    sessionId: conv.sessionId,
    environment: conv.environment,
    title: conv.title,
    agent: conv.agent,
    workspace: conv.workspace,
    kind: conv.kind,
    updatedAt: conv.updatedAt,
    messageCount: conv.totalMessageCount ?? conv.messages.length,
    lastMessageRole: last?.role,
    lastMessagePreview: last ? last.sourceText.replace(/\s+/g, ' ').slice(0, 96) : undefined
  }
}

export function upsertSummary(list: readonly ConversationSummary[], conv: ConversationRecord): ConversationSummary[] {
  const next = summaryFromConversation(conv)
  return [next, ...list.filter((s) => s.sessionId !== conv.sessionId)].sort((a, b) => b.updatedAt - a.updatedAt)
}

export function sessionOptionLabel(s: SessionSummary): string {
  const star = s.isFocusedWorkspace ? '★ ' : ''
  const bot = s.isBot ? '🤖 Bot · ' : ''
  const env = s.environment !== 'local' ? `@${s.environment}` : ''
  const working = s.state === 'working' ? '⏳' : ''
  const title = s.title.length > 26 ? `${s.title.slice(0, 26)}…` : s.title
  return `${star}[${bot}${s.agent}${env} · ${s.workspace}] ${working}${title}`
}

export function buildSessionOptions(state: AppState): { value: string; label: string }[] {
  const options = [
    { value: 'new', label: '➕ 新建纯英文原生 Chat 会话' },
    ...state.sessions.map((s) => ({ value: s.orcaSessionId, label: sessionOptionLabel(s) }))
  ]
  const sid = state.selectedSessionId
  if (sid !== 'new' && !options.some((o) => o.value === sid)) {
    const conv = state.conversations[sid]
    const summary = state.summaries.find((s) => s.sessionId === sid)
    if (conv || summary) {
      const agent = conv?.agent || summary?.agent || 'agent'
      const title = (conv?.title || summary?.title || sid).slice(0, 26)
      options.push({ value: sid, label: `[历史/${agent}] ${title}` })
    }
  }
  return options
}

export function isModelWorking(state: AppState, sid = state.selectedSessionId): boolean {
  if (sid === 'new') return false
  const live = state.sessions.find((s) => s.orcaSessionId === sid)
  return state.activeSessionIds.includes(sid) || live?.state === 'working'
}

/** History tab rows: stored summaries refreshed with any conversation windows the panel holds. */
export function historyList(state: AppState): ConversationSummary[] {
  const byId = new Map(state.summaries.map((s) => [s.sessionId, s] as const))
  for (const conv of Object.values(state.conversations)) {
    const existing = byId.get(conv.sessionId)
    const fresh = summaryFromConversation(conv)
    byId.set(conv.sessionId, {
      ...fresh,
      updatedAt: Math.max(conv.updatedAt, existing?.updatedAt ?? 0),
      messageCount: conv.totalMessageCount ?? existing?.messageCount ?? conv.messages.length,
      lastMessageRole: fresh.lastMessageRole ?? existing?.lastMessageRole,
      lastMessagePreview: fresh.lastMessagePreview ?? existing?.lastMessagePreview
    })
  }
  return Array.from(byId.values()).sort((a, b) => b.updatedAt - a.updatedAt)
}

/** Splits dirty drafts into `bilingual.saveDrafts` batches that stay under the request size cap. */
export function batchDraftUpdates(
  entries: readonly [string, string][],
  maxBytes = 512 * 1024
): Record<string, string>[] {
  const batches: Record<string, string>[] = []
  let current: Record<string, string> = {}
  let used = 16
  for (const [sid, text] of entries) {
    const size = sid.length + estimateUtf8Bytes(text) + 12
    if (Object.keys(current).length > 0 && used + size > maxBytes) {
      batches.push(current)
      current = {}
      used = 16
    }
    current[sid] = text
    used += size
  }
  if (Object.keys(current).length > 0) batches.push(current)
  return batches
}

export function hostErrorCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return undefined
}

export function isRateLimited(err: unknown): boolean {
  if (hostErrorCode(err) === 'rate_limited') return true
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return /\brate_limited\b|请求过多|too many requests/i.test(msg)
}

export function isUnknownMethod(err: unknown): boolean {
  if (hostErrorCode(err) === 'unknown_method') return true
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return /\bunknown_method\b/i.test(msg)
}

export function retryDelayMs(err: unknown, attempt: number): number {
  const hinted =
    err && typeof err === 'object' && typeof (err as { retryAfterMs?: unknown }).retryAfterMs === 'number'
      ? (err as { retryAfterMs: number }).retryAfterMs
      : 350 * Math.pow(2, attempt)
  return Math.min(Math.max(Math.ceil(hinted), 20), 10_000)
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Compact relative time in Chinese ("刚刚", "5 分钟前", "3 小时前", then a date). */
export function formatRelativeTime(at: number, now = Date.now()): string {
  const diff = Math.max(0, now - at)
  if (diff < 45_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)} 小时前`
  const d = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
