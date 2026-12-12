// Tests for the HTML panel's DOM-free logic: state helpers and the controller against a fake bridge.
import { assert, test } from 'orca/testing'
import type { ConversationRecord, FullStateSnapshot, SessionSummary } from '../protocol'
import {
  CLOUD_QWEN_MT_BASE_URL,
  createController,
  LOCAL_HY_MT_BASE_URL,
  LOCAL_HY_MT_MODEL,
  type Bridge,
  type StateUpdatedPayload
} from './controller'
import {
  batchDraftUpdates,
  buildSessionOptions,
  createInitialState,
  createStore,
  formatRelativeTime,
  mergeUpdatedWindow,
  prependEarlierPage
} from './state'

const flush = () => new Promise((r) => setTimeout(r, 0))
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

function session(id: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    orcaSessionId: id,
    environment: 'local',
    kind: 'chat',
    agent: 'claude',
    state: 'done',
    workspace: 'ws',
    worktreeId: 'wt',
    title: `Session ${id}`,
    updatedAt: 1795000000000,
    isFocusedWorkspace: true,
    ...extra
  }
}

function conv(id: string, texts: string[], extra: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    sessionId: id,
    environment: 'local',
    title: `Session ${id}`,
    agent: 'claude',
    workspace: 'ws',
    kind: 'chat',
    updatedAt: 1795000000000,
    syncedAssistantCount: 0,
    lastAssistantSignature: '',
    messages: texts.map((t, i) => ({
      id: `${id}_${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      sourceText: t,
      englishText: `EN ${t}`,
      createdAt: 1795000000000 + i
    })),
    ...extra
  }
}

const CONFIG: FullStateSnapshot['config'] = {
  baseUrl: 'https://example.invalid/v1',
  model: 'qwen-mt-flash',
  sourceLang: 'Chinese',
  defaultAgent: 'codex',
  csvKeyPath: '',
  translateOrchestrationHook: true,
  hasApiKey: true,
  maskedApiKey: 'sk-...1234',
  keySource: 'keyring'
}

type Call = { name: string; input: unknown }

function fakeBridge(handlers: Record<string, (input: any) => unknown>) {
  const calls: Call[] = []
  let stateHandler: ((p: StateUpdatedPayload) => void) | null = null
  const bridge: Bridge = {
    async request(name, input) {
      calls.push({ name, input })
      const fn = handlers[name]
      if (!fn) throw Object.assign(new Error(`unknown_method ${name}`), { code: 'unknown_method' })
      return (await fn(input)) as never
    },
    onStateUpdated(h) {
      stateHandler = h
      return () => (stateHandler = null)
    },
    onWorkspaceChanged() {
      return () => undefined
    },
    savePrefs() {}
  }
  return { bridge, calls, post: (p: StateUpdatedPayload) => stateHandler?.(p) }
}

test('state helpers: window merge keeps loaded pages and hydrated text, drafts batch under the size cap', () => {
  const existing = conv('a', ['q1', 'a1', 'q2', 'a2'], { windowStartIndex: 0 })
  existing.messages[3] = { ...existing.messages[3], sourceText: 'full a2 text' }
  const incoming = conv('a', ['q2', 'a2 prefix', 'q3'], { windowStartIndex: 2 })
  incoming.messages = [
    { ...existing.messages[2] },
    { ...existing.messages[3], sourceText: 'full a2', sourceTruncated: true, loadedSourceChars: 7, totalSourceChars: 12 },
    { id: 'a_4', role: 'user', sourceText: 'q3', englishText: 'q3', createdAt: 5 }
  ]
  const merged = mergeUpdatedWindow(existing, incoming)
  assert.deepEqual(merged.messages.map((m) => m.id), ['a_0', 'a_1', 'a_2', 'a_3', 'a_4'], 'Earlier loaded page is kept')
  assert.equal(merged.messages[3].sourceText, 'full a2 text', 'Hydrated full text is not replaced by a truncated window')
  assert.equal(merged.windowStartIndex, 0)

  const page = prependEarlierPage(conv('b', ['x'], { windowStartIndex: 3 }), conv('b', ['old1', 'old2'], { windowStartIndex: 0 }))
  assert.equal(page.messages.length, 2, 'Duplicate ids are not prepended twice')
  assert.equal(page.hasEarlierMessages, false)

  const big = 'x'.repeat(300 * 1024)
  const batches = batchDraftUpdates([['s1', big], ['s2', big], ['s3', 'small']])
  assert.equal(batches.length, 2)
  assert.deepEqual(Object.keys(batches[0]), ['s1'])

  const st = createInitialState()
  st.selectedSessionId = 'archived'
  st.summaries = [{ sessionId: 'archived', title: 'Old chat', agent: 'codex', workspace: 'w', kind: 'chat', updatedAt: 1, messageCount: 3 }]
  assert.ok(buildSessionOptions(st).some((o) => o.value === 'archived' && o.label.includes('历史/codex')))
  assert.equal(formatRelativeTime(1000, 1000 + 10_000), '刚刚')
  assert.equal(formatRelativeTime(0, 5 * 60_000), '5 分钟前')
})

test('loads initial state, selects the focused session, merges drafts, and auto-syncs it', async () => {
  const fb = fakeBridge({
    'bilingual.getState': () => ({
      sessions: [session('s1'), session('s2', { isFocusedWorkspace: false })],
      conversations: { s1: conv('s1', ['问题', '回答']) },
      activeSessionIds: [],
      focusedWorkspaceKey: 'wt',
      focusedWorkspaceName: 'ws',
      focusedSessionId: 's1',
      drafts: { s2: '保存的草稿' },
      config: CONFIG
    }),
    'bilingual.syncSession': () => ({ syncedCount: 1, sessionState: 'done', conversation: conv('s1', ['问题', '回答', '追问', '新回答']) })
  })
  const store = createStore(createInitialState())
  const ctrl = createController(store, fb.bridge)
  await ctrl.loadInitialState()
  await flush()
  const st = store.get()
  assert.equal(st.loadingInitial, false)
  assert.equal(st.selectedSessionId, 's1')
  assert.equal(st.newAgent, 'codex', 'New-chat agent defaults to the configured agent')
  assert.equal(st.drafts.s2, '保存的草稿')
  assert.equal(st.conversations.s1.messages.length, 4, 'Auto-sync result is merged')
  assert.ok(fb.calls.some((c) => c.name === 'bilingual.syncSession'))
})

test('worker posts merge conversations and follow the focused tab only when auto-follow is on', async () => {
  const fb = fakeBridge({
    'bilingual.getConversationPage': () => ({ conversation: null }),
    'bilingual.syncSession': () => ({ syncedCount: 0, sessionState: 'done', conversation: null })
  })
  const store = createStore(createInitialState({ autoFollow: true }))
  const ctrl = createController(store, fb.bridge)
  ctrl.start()
  store.update({ loadingInitial: false, selectedSessionId: 's1' })

  fb.post({ updatedConversation: conv('s1', ['q', 'a']), activeSessionIds: ['s1'] })
  assert.equal(store.get().conversations.s1.messages.length, 2)
  assert.equal(store.get().summaries[0]?.sessionId, 's1', 'Summary is upserted')
  assert.deepEqual(store.get().activeSessionIds, ['s1'])

  fb.post({ autoSwitchSessionId: 's2' })
  assert.equal(store.get().selectedSessionId, 's2', 'Auto-follow switches to the activated tab')

  ctrl.setAutoFollow(false)
  fb.post({ autoSwitchSessionId: 's3' })
  assert.equal(store.get().selectedSessionId, 's2', 'No switching when auto-follow is off')

  fb.post({ syncError: { sessionId: 's2', message: '回译失败', retrying: false, attempts: 3 } })
  assert.equal(store.get().banners.error, '回译失败')
  fb.post({ syncError: null })
  assert.equal(store.get().banners.error, '')
  ctrl.dispose()
})

test('send clears only the sent draft and switches to the new chat; a Bot handoff keeps the draft', async () => {
  let botMode = false
  const fb = fakeBridge({
    'bilingual.send': (input) => {
      if (botMode) {
        return {
          mode: 'bot_handoff',
          sessionId: input.sessionId,
          conversation: null,
          sessions: [session('bot1', { isBot: true })],
          botHandoff: { sessionId: input.sessionId, sourceText: input.sourceText, englishText: 'EN text', copied: true, reason: 'proactive_bot_session', createdAt: 1 }
        }
      }
      return {
        sessionId: 'created-1',
        message: conv('created-1', [input.sourceText]).messages[0],
        conversation: conv('created-1', [input.sourceText]),
        sessions: [session('created-1')]
      }
    },
    'bilingual.saveDrafts': () => ({ ok: true, savedCount: 1 })
  })
  const store = createStore(createInitialState())
  const ctrl = createController(store, fb.bridge, { draftDebounceMs: 5 })
  store.update({ loadingInitial: false, selectedSessionId: 'new' })
  ctrl.setDraft('new', '新建会话的问题')
  ctrl.setDraft('other', '别的会话草稿')
  await ctrl.send()
  let st = store.get()
  assert.equal(st.selectedSessionId, 'created-1')
  assert.equal(st.drafts.new, undefined, 'Sent draft cleared')
  assert.equal(st.drafts.other, '别的会话草稿', 'Other drafts untouched')
  assert.equal(st.conversations['created-1'].messages[0].sourceText, '新建会话的问题')
  const sendCall = fb.calls.find((c) => c.name === 'bilingual.send')
  assert.equal((sendCall?.input as { agent?: string }).agent, undefined, 'No agent chosen: the worker uses its default')

  botMode = true
  store.update({ selectedSessionId: 'bot1' })
  ctrl.setDraft('bot1', '给 Bot 的话')
  await ctrl.send()
  st = store.get()
  assert.equal(st.drafts.bot1, '给 Bot 的话', 'Bot handoff keeps the draft')
  assert.equal(st.botHandoffs.bot1?.englishText, 'EN text')
  assert.ok(st.banners.info.includes('复制到剪贴板'))
  ctrl.dismissHandoff('bot1')
  assert.equal(store.get().botHandoffs.bot1, undefined)
  ctrl.dispose()
})

test('drafts are debounced into one save with the latest text, and rate-limited saves retry', async () => {
  let attempts = 0
  const saved: Record<string, string>[] = []
  const fb = fakeBridge({
    'bilingual.saveDrafts': (input) => {
      attempts++
      if (attempts === 1) throw Object.assign(new Error('rate_limited'), { code: 'rate_limited', retryAfterMs: 20 })
      saved.push(input.updates)
      return { ok: true, savedCount: 1 }
    }
  })
  const store = createStore(createInitialState())
  const ctrl = createController(store, fb.bridge, { draftDebounceMs: 10 })
  for (const text of ['你', '你好', '你好世界']) ctrl.setDraft('s1', text)
  await wait(120)
  assert.equal(saved.length, 1, 'One save after typing stops (first attempt was rate limited and retried)')
  assert.deepEqual(saved[0], { s1: '你好世界' })
  ctrl.dispose()
})

test('loads earlier pages, completes truncated messages, and resets selection when history is deleted', async () => {
  const full = '开头'.repeat(10) + '结尾'
  const fb = fakeBridge({
    'bilingual.getConversationPage': (input) => {
      assert.equal(input.beforeIndex, 2)
      return { conversation: { ...conv('old', ['最早的问题', '最早的回答'], { windowStartIndex: 0 }), sessionId: 's1' } }
    },
    'bilingual.getMessageChunk': (input) => ({
      found: true,
      chunk: full.slice(input.offsetChars),
      nextOffsetChars: full.length,
      totalChars: full.length,
      done: true
    }),
    'bilingual.deleteHistory': () => ({ ok: true })
  })
  const store = createStore(createInitialState())
  const ctrl = createController(store, fb.bridge)
  const c = conv('s1', ['q', full.slice(0, 5)], { windowStartIndex: 2, hasEarlierMessages: true, totalMessageCount: 4 })
  c.messages[1] = { ...c.messages[1], sourceTruncated: true, loadedSourceChars: 5, totalSourceChars: full.length }
  store.update({ loadingInitial: false, selectedSessionId: 's1', conversations: { s1: c } })

  await ctrl.loadEarlier('s1')
  let msgs = store.get().conversations.s1.messages
  assert.deepEqual(msgs.map((m) => m.sourceText.slice(0, 5)), ['最早的问题', '最早的回答', 'q', full.slice(0, 5)])
  assert.equal(store.get().conversations.s1.hasEarlierMessages, false)

  await ctrl.hydrateMessage('s1', c.messages[1].id)
  msgs = store.get().conversations.s1.messages
  assert.equal(msgs[3].sourceText, full, 'Truncated message completed')
  assert.equal(msgs[3].sourceTruncated, undefined)

  await ctrl.deleteHistory('s1')
  assert.equal(store.get().selectedSessionId, 'new')
  assert.equal(store.get().conversations.s1, undefined)
})

test('picking the local model moves the Base URL to the local server, and a cloud model moves it back', async () => {
  const saved: Record<string, unknown>[] = []
  let config = { ...CONFIG, baseUrl: CLOUD_QWEN_MT_BASE_URL }
  const fb = fakeBridge({
    'bilingual.saveConfig': (input: Record<string, unknown>) => {
      saved.push(input)
      const baseUrl = (input.baseUrl as string) ?? config.baseUrl
      const local = baseUrl === LOCAL_HY_MT_BASE_URL
      config = { ...config, ...input, baseUrl, apiKeyRequired: !local } as typeof config
      return { config }
    }
  })
  const store = createStore(createInitialState())
  store.update({ config })
  const ctrl = createController(store, fb.bridge)

  await ctrl.selectModel(LOCAL_HY_MT_MODEL)
  assert.deepEqual(saved[0], { model: LOCAL_HY_MT_MODEL, baseUrl: LOCAL_HY_MT_BASE_URL })
  assert.equal(store.get().settingsInputs.baseUrl, LOCAL_HY_MT_BASE_URL, 'The Base URL field follows the model')
  assert.equal(store.get().config?.apiKeyRequired, false)

  await ctrl.selectModel('qwen-mt-plus')
  assert.deepEqual(saved[1], { model: 'qwen-mt-plus', baseUrl: CLOUD_QWEN_MT_BASE_URL })
  assert.equal(store.get().settingsInputs.baseUrl, CLOUD_QWEN_MT_BASE_URL)

  await ctrl.selectModel('qwen-mt-flash')
  assert.deepEqual(saved[2], { model: 'qwen-mt-flash' }, 'Cloud-to-cloud keeps a custom Base URL')
})
