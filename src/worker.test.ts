// Comprehensive unit & integration regression suite for `src/worker.ts`, `src/translator.ts`, and `src/orca-cli.ts`.
// Covers code-block preservation, sliding-window + identical multi-turn replies, concurrent send/sync/delete fencing,
// bounded polling retries, fail-closed `agent.prompt.before` hook, >1.2 MiB lossless history paging within 256 KiB / 1 MiB
// IPC caps, non-`local` install keys, explicit CSV import, keyring fallback/deletion, temp file cleanup, and log redaction.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  createWorkerRuntime,
  DEFAULT_BASE_URL,
  DEFAULT_CSV_PATH,
  findSuffixPrefixOverlap,
  takeMaxJsonUtf8Prefix
} from './worker'
import {
  parseBailianCsv,
  protectCodeBlocks,
  restoreCodeBlocks,
  sanitizeSensitiveText,
  translateMarkdown
} from './translator'
import {
  detectPluginKeyFromPath,
  isOfflineCheckProcess,
  selectInstalledPluginKey,
  writeSecureTempPromptFile,
  type OrcaCliAdapter,
  type ReadChatEntry
} from './orca-cli'
import type { BilingualMessage, ConversationRecord } from './protocol'

const HOST_POST_LIMIT_BYTES = 256 * 1024
const HOST_REQUEST_LIMIT_BYTES = 1024 * 1024

function byteLen(val: unknown): number {
  return Buffer.byteLength(JSON.stringify(val), 'utf8')
}

function makeFakeCli(overrides: Partial<OrcaCliAdapter> = {}): OrcaCliAdapter {
  return {
    async listSessions() {
      return []
    },
    async getActiveWorktreeInfo() {
      return null
    },
    async readSession(sessionId) {
      return {
        orcaSessionId: sessionId,
        kind: 'chat',
        agent: 'claude',
        state: 'waiting',
        entries: []
      }
    },
    async launchChat() {
      return { sessionId: 'chat-session-1', environment: 'local' }
    },
    async sendToChat() {},
    async openPluginPanel() {},
    ...overrides
  }
}

test('preserves fenced code blocks byte-for-byte across Qwen-MT translation', async () => {
  const input = '请修改以下函数：\n\n```ts\nconst greeting = "你好世界"\nreturn greeting\n```\n\n并补充测试。'
  const { maskedText, blocks } = protectCodeBlocks(input)
  assert.equal(blocks.length, 1)
  assert.ok(!maskedText.includes('你好世界'))
  assert.ok(maskedText.includes('[[CODE_BLOCK_0]]'))

  const translated = await translateMarkdown(
    input,
    {
      baseUrl: DEFAULT_BASE_URL,
      apiKey: 'sk-test-1234567890',
      model: 'qwen-mt-flash',
      sourceLang: 'Chinese',
      targetLang: 'English'
    },
    async (_url, _headers, body) => {
      const parsed = JSON.parse(body)
      assert.equal(parsed.model, 'qwen-mt-flash')
      assert.equal(parsed.translation_options.source_lang, 'Chinese')
      assert.equal(parsed.translation_options.target_lang, 'English')
      return {
        status: 200,
        text: JSON.stringify({
          choices: [
            {
              message: {
                content:
                  'Please modify the following function:\n\n[[CODE_BLOCK_0]]\n\nand add tests.'
              }
            }
          ]
        })
      }
    }
  )

  assert.ok(translated.includes('Please modify the following function:'))
  assert.ok(translated.includes('const greeting = "你好世界"'))
  assert.equal(restoreCodeBlocks('[[CODE_BLOCK_0]]', blocks), blocks[0])
})

test('parses Aliyun Bailian CSV credentials and redacts sensitive secrets from errors', async () => {
  const csv = [
    'id,100001',
    'apiKey,sk-ws-demo-secret-999999',
    'openAiCompatible,https://dashscope.aliyuncs.com/compatible-mode/v1',
    'workspaceId,llm-demo'
  ].join('\n')
  const parsed = parseBailianCsv(csv)
  assert.equal(parsed.apiKey, 'sk-ws-demo-secret-999999')
  assert.equal(parsed.openAiCompatible, 'https://dashscope.aliyuncs.com/compatible-mode/v1')

  const dirty =
    'Upstream failed with Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret and key sk-abcdef1234567890 apiKey="my_raw_secret_val"'
  const clean = sanitizeSensitiveText(dirty)
  assert.ok(!clean.includes('eyJhbGciOiJIUzI1NiJ9'))
  assert.ok(!clean.includes('sk-abcdef1234567890'))
  assert.ok(!clean.includes('my_raw_secret_val'))
  assert.ok(clean.includes('Bearer [REDACTED]'))
  assert.ok(clean.includes('sk-***'))

  await assert.rejects(
    () =>
      translateMarkdown(
        '测试脱敏',
        {
          baseUrl: DEFAULT_BASE_URL,
          apiKey: 'sk-topsecret999999',
          model: 'qwen-mt-flash',
          sourceLang: 'Chinese',
          targetLang: 'English'
        },
        async () => ({
          status: 401,
          text: JSON.stringify({
            error: {
              code: 'InvalidApiKey',
              message: 'Rejected key sk-topsecret999999 with Bearer tok_live_987654'
            }
          })
        })
      ),
    (err: unknown) => {
      const msg = String(err)
      assert.ok(msg.includes('401'))
      assert.ok(!msg.includes('sk-topsecret999999'))
      assert.ok(!msg.includes('tok_live_987654'))
      return true
    }
  )
})

test('handles sliding `--limit 100` windows AND translates identical replies in subsequent turns', async () => {
  assert.equal(findSuffixPrefixOverlap(['u:1', 'a:x', 'u:2', 'a:x'], ['a:x', 'u:2', 'a:x']), 3)

  const sentPrompts: string[] = []
  let remoteEntries: ReadChatEntry[] = []
  let remoteState = 'waiting'

  const fakeCli = makeFakeCli({
    async listSessions() {
      return [
        {
          orcaSessionId: 'chat-session-1',
          environment: 'local',
          kind: 'chat',
          agent: 'claude',
          state: remoteState,
          workspace: 'demo',
          worktreeId: 'wt-demo',
          title: 'English Agent Session',
          updatedAt: 1795767000000,
          isFocusedWorkspace: true
        }
      ]
    },
    async getActiveWorktreeInfo() {
      return {
        environment: 'local',
        worktreeId: 'wt-demo',
        displayName: 'demo',
        selector: 'id:wt-demo',
        activeSessionIds: ['chat-session-1']
      }
    },
    async readSession(sessionId) {
      return {
        orcaSessionId: sessionId,
        kind: 'chat',
        agent: 'claude',
        state: remoteState,
        entries: remoteEntries
      }
    },
    async launchChat({ englishPrompt }) {
      sentPrompts.push(englishPrompt)
      remoteState = 'working'
      return { sessionId: 'chat-session-1', environment: 'local' }
    },
    async sendToChat({ englishPrompt }) {
      sentPrompts.push(englishPrompt)
      remoteState = 'working'
    }
  })

  let shouldFailApi = false
  const fakeHttp = async (_url: string, _headers: Record<string, string>, body: string) => {
    if (shouldFailApi) {
      return { status: 503, text: 'Service unavailable' }
    }
    const req = JSON.parse(body)
    const target = req.translation_options.target_lang
    const srcContent: string = req.messages[0].content
    const out =
      target === 'English' ? `[EN] ${srcContent}` : `【中文译文】${srcContent}`
    return {
      status: 200,
      text: JSON.stringify({ choices: [{ message: { content: out } }] })
    }
  }

  const host = mockHost({
    secrets: { dashscopeApiKey: 'sk-ws-unit-test-key-9999' }
  })

  let cleanup: (() => void) | null = null
  const worker = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        cleanup = createWorkerRuntime(orca, {
          cli: fakeCli,
          httpPostJson: fakeHttp,
          pollIntervalMs: 60000
        })
      },
      deactivate() {
        if (cleanup) cleanup()
      }
    },
    { host }
  )

  // Turn 1: send Chinese -> agent replies with 2 assistant messages ending in `"All synthetic checks passed."`
  await worker.request('bilingual.send', {
    sessionId: 'new',
    agent: 'claude',
    sourceText: '执行第一轮检查'
  })
  remoteEntries = [
    { kind: 'message', role: 'user', text: sentPrompts[0] },
    { kind: 'message', role: 'assistant', text: 'Checking files first.' },
    { kind: 'tool', name: 'read_file', state: 'completed' },
    { kind: 'message', role: 'assistant', text: 'All synthetic checks passed.' }
  ]
  remoteState = 'waiting'
  const sync1 = await worker.request('bilingual.syncSession', { sessionId: 'chat-session-1' })
  assert.equal(sync1.syncedCount, 2)
  assert.equal(sync1.conversation?.messages.length, 3)

  // Turn 2: immediate poll BEFORE new user message lands in `entries` must NOT repeat Turn 1!
  await worker.request('bilingual.send', {
    sessionId: 'chat-session-1',
    sourceText: '继续检查第二项'
  })
  const preArrivalSync = await worker.request('bilingual.syncSession', {
    sessionId: 'chat-session-1'
  })
  assert.equal(preArrivalSync.syncedCount, 0, 'Must not repeat Turn 1 before mail arrives')

  // Simulate sliding `--limit` window dropping older entries while Turn 2 tools run
  remoteState = 'working'
  remoteEntries = [
    { kind: 'message', role: 'assistant', text: 'All synthetic checks passed.' },
    { kind: 'message', role: 'user', text: sentPrompts[1] },
    { kind: 'tool', name: 'run_command', state: 'running' }
  ]
  const midTurnSync = await worker.request('bilingual.syncSession', { sessionId: 'chat-session-1' })
  assert.equal(midTurnSync.syncedCount, 0, 'Must NEVER repeat Turn 1 reply mid-turn!')

  remoteState = 'waiting'
  remoteEntries.push({ kind: 'message', role: 'assistant', text: 'Turn 2 fresh English answer.' })
  const sync2 = await worker.request('bilingual.syncSession', { sessionId: 'chat-session-1' })
  assert.equal(sync2.syncedCount, 1)
  assert.equal(sync2.conversation?.messages.length, 5)

  // Turn 3: agent responds with the EXACT SAME text `"All synthetic checks passed."` as Turn 1!
  await worker.request('bilingual.send', {
    sessionId: 'chat-session-1',
    sourceText: '请再跑一次回归确认'
  })
  remoteState = 'waiting'
  remoteEntries.push(
    { kind: 'message', role: 'user', text: sentPrompts[2] },
    { kind: 'message', role: 'assistant', text: 'All synthetic checks passed.' }
  )
  const sync3 = await worker.request('bilingual.syncSession', { sessionId: 'chat-session-1' })
  assert.equal(sync3.syncedCount, 1, 'Identical reply in Turn 3 MUST be translated!')
  assert.equal(sync3.conversation?.messages.length, 7)

  // Reload state to ensure storage normalization never drops Turn 3's identical reply
  const reloadedSnap = await worker.request('bilingual.getState')
  assert.equal(reloadedSnap.conversations['chat-session-1']?.messages.length, 7)

  // API failure blocks send with zero source-language leakage
  const sentBeforeFail = sentPrompts.length
  shouldFailApi = true
  await assert.rejects(() =>
    worker.request('bilingual.send', {
      sessionId: 'chat-session-1',
      sourceText: '绝不能发给模型的中文'
    })
  )
  assert.equal(sentPrompts.length, sentBeforeFail, 'Zero messages sent when Qwen-MT fails')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('serializes concurrent sync/send/deleteHistory without lost updates or post-delete resurrection', async () => {
  const sentPrompts: string[] = []
  let remoteEntries: ReadChatEntry[] = [
    { kind: 'message', role: 'user', text: 'Initial English prompt' },
    { kind: 'message', role: 'assistant', text: 'Slow reply to translate.' }
  ]

  let releaseSlowReplyTranslation: (() => void) | null = null
  const slowTranslationStarted = new Promise<void>((resolve) => {
    releaseSlowReplyTranslation = resolve
  })
  let holdNextAssistantTranslation = false
  let resumeHeldTranslation: (() => void) | null = null

  const fakeCli = makeFakeCli({
    async listSessions() {
      return [
        {
          orcaSessionId: 'race-sess',
          environment: 'local',
          kind: 'chat',
          agent: 'claude',
          state: 'waiting',
          workspace: 'demo',
          worktreeId: 'wt-demo',
          title: 'Race Session',
          updatedAt: Date.now(),
          isFocusedWorkspace: true
        }
      ]
    },
    async readSession(sessionId) {
      return {
        orcaSessionId: sessionId,
        kind: 'chat',
        agent: 'claude',
        state: 'waiting',
        entries: remoteEntries
      }
    },
    async sendToChat({ englishPrompt }) {
      sentPrompts.push(englishPrompt)
    }
  })

  const fakeHttp = async (_url: string, _headers: Record<string, string>, body: string) => {
    const req = JSON.parse(body)
    const target = req.translation_options.target_lang
    const srcContent: string = req.messages[0].content
    if (target !== 'English' && holdNextAssistantTranslation) {
      holdNextAssistantTranslation = false
      releaseSlowReplyTranslation?.()
      await new Promise<void>((resolve) => {
        resumeHeldTranslation = resolve
      })
    }
    return {
      status: 200,
      text: JSON.stringify({
        choices: [
          { message: { content: target === 'English' ? `EN:${srcContent}` : `ZH:${srcContent}` } }
        ]
      })
    }
  }

  const host = mockHost({
    secrets: { dashscopeApiKey: 'sk-race-test-key-123456' }
  })

  let cleanup: (() => void) | null = null
  const worker = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        cleanup = createWorkerRuntime(orca, {
          cli: fakeCli,
          httpPostJson: fakeHttp,
          pollIntervalMs: 60000
        })
      },
      deactivate() {
        if (cleanup) cleanup()
      }
    },
    { host }
  )

  // Case A: Slow `syncSession` overlaps with concurrent `bilingual.send` -> NEITHER message may be lost!
  holdNextAssistantTranslation = true
  const inFlightSync = worker.request('bilingual.syncSession', { sessionId: 'race-sess' })
  await slowTranslationStarted

  const concurrentSend = await worker.request('bilingual.send', {
    sessionId: 'race-sess',
    sourceText: '并发发送的新一轮追问'
  })
  assert.equal(concurrentSend.conversation.messages.length, 1)
  resumeHeldTranslation?.()
  const finishedSync = await inFlightSync
  assert.equal(finishedSync.syncedCount, 1)

  const snapAfterRace = await worker.request('bilingual.getState')
  const raceMessages = snapAfterRace.conversations['race-sess']?.messages ?? []
  assert.equal(raceMessages.length, 2, 'Both assistant reply and concurrent user send must survive!')
  assert.equal(raceMessages[0].role, 'assistant')
  assert.equal(raceMessages[1].role, 'user')
  assert.equal(raceMessages[1].sourceText, '并发发送的新一轮追问')

  // Case B: Slow `syncSession` overlaps with `bilingual.deleteHistory` -> MUST NOT write back after delete!
  let notifySecondSlowStarted: (() => void) | null = null
  const secondSlowStarted = new Promise<void>((resolve) => {
    notifySecondSlowStarted = resolve
  })
  releaseSlowReplyTranslation = notifySecondSlowStarted
  holdNextAssistantTranslation = true
  remoteEntries = [
    ...remoteEntries,
    { kind: 'message', role: 'user', text: sentPrompts[0] },
    { kind: 'message', role: 'assistant', text: 'Reply that arrives right before delete.' }
  ]

  const inFlightBeforeDelete = worker.request('bilingual.syncSession', { sessionId: 'race-sess' })
  await secondSlowStarted

  await worker.request('bilingual.deleteHistory', { sessionId: 'race-sess' })
  resumeHeldTranslation?.()
  const abortedSync = await inFlightBeforeDelete
  assert.equal(abortedSync.syncedCount, 0, 'Sync started before deleteHistory must abort write-back')
  assert.equal(abortedSync.conversation, null)

  const snapAfterDelete = await worker.request('bilingual.getState')
  assert.equal(
    snapAfterDelete.conversations['race-sess'],
    undefined,
    'Deleted history must never resurrect from stale in-flight sync!'
  )

  await worker.deactivate()
})

test('performs bounded polling retries on timeout/503 and posts error + cleared activeSessionIds to panel', async () => {
  let remoteEntries: ReadChatEntry[] = []
  let remoteState = 'working'
  let failReplyTranslation = true

  const fakeCli = makeFakeCli({
    async listSessions() {
      return [
        {
          orcaSessionId: 'poll-sess',
          environment: 'local',
          kind: 'chat',
          agent: 'codex',
          state: remoteState,
          workspace: 'demo',
          worktreeId: 'wt-demo',
          title: 'Polling Session',
          updatedAt: Date.now(),
          isFocusedWorkspace: true
        }
      ]
    },
    async readSession(sessionId) {
      return {
        orcaSessionId: sessionId,
        kind: 'chat',
        agent: 'codex',
        state: remoteState,
        entries: remoteEntries
      }
    },
    async launchChat() {
      return { sessionId: 'poll-sess', environment: 'local' }
    }
  })

  const fakeHttp = async (_url: string, _headers: Record<string, string>, body: string) => {
    const req = JSON.parse(body)
    if (req.translation_options.target_lang !== 'English' && failReplyTranslation) {
      throw new Error('Qwen-MT request timed out after 25000ms')
    }
    return {
      status: 200,
      text: JSON.stringify({
        choices: [{ message: { content: `Translated: ${req.messages[0].content}` } }]
      })
    }
  }

  const host = mockHost({
    secrets: { dashscopeApiKey: 'sk-poll-retry-key-123456' }
  })

  let cleanup: (() => void) | null = null
  const worker = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        cleanup = createWorkerRuntime(orca, {
          cli: fakeCli,
          httpPostJson: fakeHttp,
          pollIntervalMs: 35,
          maxPollRetries: 3
        })
      },
      deactivate() {
        if (cleanup) cleanup()
      }
    },
    { host }
  )

  await worker.request('bilingual.send', {
    sessionId: 'new',
    agent: 'codex',
    sourceText: '测试轮询超时重试'
  })

  remoteState = 'waiting'
  remoteEntries = [
    { kind: 'message', role: 'user', text: 'Translated: 测试轮询超时重试' },
    { kind: 'message', role: 'assistant', text: 'English reply waiting for back-translation.' }
  ]

  // Wait long enough for 3 bounded retry attempts (35ms + 70ms + 140ms)
  await new Promise((r) => setTimeout(r, 380))

  const errorPosts = worker.posts
    .filter((p) => p.event === 'bilingual.stateUpdated')
    .map((p) => p.payload as { activeSessionIds?: string[]; syncError?: { retrying: boolean; attempts: number; message: string } | null })
    .filter((p) => Boolean(p?.syncError))

  assert.ok(errorPosts.some((p) => p.syncError?.retrying === true), 'Should post intermediate retry notice')
  const terminalPost = errorPosts[errorPosts.length - 1]
  assert.equal(terminalPost.syncError?.retrying, false, 'Should stop retrying after bounded max attempts')
  assert.equal(terminalPost.syncError?.attempts, 3)
  assert.deepEqual(
    terminalPost.activeSessionIds,
    [],
    'Must clear session from activeSessionIds so UI spinner unblocks!'
  )

  // Manual sync after service recovers succeeds and clears error
  failReplyTranslation = false
  const manualRes = await worker.request('bilingual.syncSession', { sessionId: 'poll-sess' })
  assert.equal(manualRes.syncedCount, 1)

  await worker.deactivate()
})

test('enforces fail-closed `agent.prompt.before` hook when translation fails, times out, or lacks API key', async () => {
  let httpMode: 'ok' | 'fail503' | 'timeout' = 'ok'
  let httpCallCount = 0

  const fakeHttp = async (_url: string, _headers: Record<string, string>, body: string, timeoutMs: number) => {
    httpCallCount++
    if (httpMode === 'fail503') {
      return { status: 503, text: 'Service Unavailable' }
    }
    if (httpMode === 'timeout') {
      throw new Error(`Qwen-MT request timed out after ${timeoutMs}ms`)
    }
    const req = JSON.parse(body)
    return {
      status: 200,
      text: JSON.stringify({
        choices: [{ message: { content: `English dispatch: ${req.messages[0].content.length} chars` } }]
      })
    }
  }

  // 1. Missing API key -> MUST deny non-ASCII prompt, pass pure-English prompt
  const noKeyHost = mockHost()
  let cleanup1: (() => void) | null = null
  const workerNoKey = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        cleanup1 = createWorkerRuntime(orca, {
          cli: makeFakeCli(),
          httpPostJson: fakeHttp,
          pollIntervalMs: 60000
        })
      },
      deactivate() {
        if (cleanup1) cleanup1()
      }
    },
    { host: noKeyHost }
  )

  const enPass = await workerNoKey.hooks.fire('agent.prompt.before', {
    agent: 'codex',
    terminalId: 'term-1',
    prompt: 'Run unit tests and report results in English.',
    inputKind: 'orchestration'
  })
  assert.equal(enPass.kind, 'continue')
  assert.equal(httpCallCount, 0)

  const noKeyDecision = await workerNoKey.hooks.fire('agent.prompt.before', {
    agent: 'codex',
    terminalId: 'term-1',
    prompt: '请派发子任务检查数据库迁移脚本',
    inputKind: 'orchestration'
  })
  assert.equal(noKeyDecision.kind, 'deny', 'Must deny Chinese orchestration prompt when API key is missing')
  await workerNoKey.deactivate()

  // 2. Configured API key -> translates on success, denies on 503 or timeout
  const withKeyHost = mockHost({
    secrets: { dashscopeApiKey: 'sk-hook-guard-123456' }
  })
  let cleanup2: (() => void) | null = null
  const workerWithKey = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        cleanup2 = createWorkerRuntime(orca, {
          cli: makeFakeCli(),
          httpPostJson: fakeHttp,
          pollIntervalMs: 60000,
          hookTimeoutMs: 50
        })
      },
      deactivate() {
        if (cleanup2) cleanup2()
      }
    },
    { host: withKeyHost }
  )

  httpMode = 'ok'
  const okDecision = await workerWithKey.hooks.fire('agent.prompt.before', {
    agent: 'codex',
    terminalId: 'term-1',
    prompt: '请将这段跨智能体任务翻译为纯英文',
    inputKind: 'orchestration'
  })
  assert.equal(okDecision.kind, 'continue')
  if (okDecision.kind === 'continue') {
    assert.match(okDecision.event.prompt, /^English dispatch:/)
  }

  httpMode = 'fail503'
  const failDecision = await workerWithKey.hooks.fire('agent.prompt.before', {
    agent: 'codex',
    terminalId: 'term-1',
    prompt: '翻译服务挂掉时绝不能放行这段中文',
    inputKind: 'orchestration'
  })
  assert.equal(failDecision.kind, 'deny', 'Must deny on HTTP 503 rather than leaking Chinese!')

  httpMode = 'timeout'
  const timeoutDecision = await workerWithKey.hooks.fire('agent.prompt.before', {
    agent: 'codex',
    terminalId: 'term-1',
    prompt: '翻译超时时绝不能放行这段中文',
    inputKind: 'orchestration'
  })
  assert.equal(timeoutDecision.kind, 'deny', 'Must deny on timeout rather than leaking Chinese!')

  await workerWithKey.deactivate()
})

test('preserves >1.2 MiB history losslessly while keeping all posts <256 KiB and requests <1 MiB', async () => {
  // Seed legacy `bilingualConversationsV1` with 60 large messages (~900 KiB) + giant single message (300 KiB)
  const legacyMessages: BilingualMessage[] = []
  for (let i = 0; i < 60; i++) {
    const chunk = `第 ${i + 1} 轮历史记录：${'详细架构分析与回归验证结果 '.repeat(450)}`
    const enChunk = `Turn ${i + 1} history: ${'Detailed architecture analysis and regression check '.repeat(180)}`
    legacyMessages.push({
      id: `legacy_${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      sourceText: chunk,
      englishText: enChunk,
      createdAt: 1795700000000 + i * 1000
    })
  }
  // Add a single 310 KiB message (> 256 KiB `panels.post` cap)
  legacyMessages.push({
    id: 'legacy_giant_60',
    role: 'assistant',
    sourceText: `超长单条报告开头\n${'长篇分析段落内容 '.repeat(13500)}\n超长单条报告结尾`,
    englishText: `Giant report\n${'Long English paragraph '.repeat(8000)}`,
    createdAt: 1795700090000
  })

  const initialConv: ConversationRecord = {
    sessionId: 'huge-sess-1',
    environment: 'local',
    title: 'Large History Architecture Session',
    agent: 'claude',
    workspace: 'monorepo',
    kind: 'chat',
    updatedAt: 1795700090000,
    syncedAssistantCount: 31,
    lastAssistantSignature: 'sig_giant',
    messages: legacyMessages
  }

  const host = mockHost({
    secrets: { dashscopeApiKey: 'sk-huge-history-key-123456' },
    storage: {
      bilingualConversationsV1: {
        'huge-sess-1': initialConv as unknown as Record<string, never>
      }
    }
  })

  const fakeCli = makeFakeCli({
    async listSessions() {
      return [
        {
          orcaSessionId: 'huge-sess-1',
          environment: 'local',
          kind: 'chat',
          agent: 'claude',
          state: 'waiting',
          workspace: 'monorepo',
          worktreeId: 'wt-mono',
          title: 'Large History Architecture Session',
          updatedAt: 1795700100000,
          isFocusedWorkspace: true
        }
      ]
    },
    async readSession(sessionId) {
      return {
        orcaSessionId: sessionId,
        kind: 'chat',
        agent: 'claude',
        state: 'waiting',
        entries: []
      }
    }
  })

  const fakeHttp = async (_url: string, _headers: Record<string, string>, body: string) => {
    const req = JSON.parse(body)
    return {
      status: 200,
      text: JSON.stringify({
        choices: [{ message: { content: `EN: ${req.messages[0].content}` } }]
      })
    }
  }

  let cleanup: (() => void) | null = null
  const worker = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        cleanup = createWorkerRuntime(orca, {
          cli: fakeCli,
          httpPostJson: fakeHttp,
          pollIntervalMs: 60000
        })
      },
      deactivate() {
        if (cleanup) cleanup()
      }
    },
    { host }
  )

  // 1. `getState` must stay well under 1 MiB while reporting all 61 existing messages in summary
  const snap = await worker.request('bilingual.getState')
  assert.ok(
    byteLen(snap) < HOST_REQUEST_LIMIT_BYTES,
    `getState size ${byteLen(snap)} exceeded 1 MiB!`
  )
  assert.equal(snap.conversationSummaries?.[0]?.messageCount, 61)
  assert.equal(snap.conversations['huge-sess-1']?.totalMessageCount, 61)
  assert.equal(snap.conversations['huge-sess-1']?.hasEarlierMessages, true)

  // 2. Append a new message (`bilingual.send`) -> triggers overflow page sharding + `panels.post`
  const sendRes = await worker.request('bilingual.send', {
    sessionId: 'huge-sess-1',
    sourceText: '在超长历史会话中继续追加第 62 条消息'
  })
  assert.ok(byteLen(sendRes) < HOST_REQUEST_LIMIT_BYTES)
  assert.equal(sendRes.conversation.totalMessageCount, 62)

  for (const post of worker.posts) {
    const size = byteLen(post.payload)
    assert.ok(
      size < HOST_POST_LIMIT_BYTES,
      `panels.post(${post.event}) payload ${size} bytes exceeded 256 KiB cap!`
    )
  }

  // Verify storage sharded into overflow keys and retained all 62 messages losslessly!
  const storedKeys = Object.keys(host.data().storage)
  assert.ok(
    storedKeys.some((k) => k.startsWith('bilingualConvOverflowV1:huge-sess-1:')),
    'Expected oversized conversation to spill older chunks into overflow storage keys'
  )

  // Page backwards from end to start via `bilingual.getConversationPage` and verify 100% lossless recovery!
  const collectedIds: string[] = []
  let cursorBefore: number | undefined = undefined
  let safetyCounter = 0
  while (safetyCounter++ < 20) {
    const page = await worker.request('bilingual.getConversationPage', {
      sessionId: 'huge-sess-1',
      beforeIndex: cursorBefore
    })
    assert.ok(byteLen(page) < HOST_REQUEST_LIMIT_BYTES)
    assert.ok(page.conversation)
    collectedIds.unshift(...page.conversation.messages.map((m) => m.id))
    if (!page.conversation.hasEarlierMessages || !page.conversation.windowStartIndex) {
      break
    }
    cursorBefore = page.conversation.windowStartIndex
  }
  assert.equal(collectedIds.length, 62, 'Paging backwards must recover all 62 messages with zero loss!')
  assert.equal(collectedIds[0], 'legacy_0')
  assert.equal(collectedIds[60], 'legacy_giant_60')

  // Deleting history cleans up all overflow keys as well
  await worker.request('bilingual.deleteHistory', { sessionId: 'huge-sess-1' })
  const keysAfterDelete = Object.keys(host.data().storage)
  assert.ok(
    !keysAfterDelete.some((k) => k.startsWith('bilingualConvOverflowV1:huge-sess-1:')),
    'Overflow keys must be cleaned up when history is deleted'
  )

  await worker.deactivate()
})

test('resolves non-local formal install pluginKey, enforces explicit CSV import, keyring fallback/delete, and 0600 temp cleanup', async () => {
  // 1. Formal `<publisher>.bilingual-chat` vs `local.bilingual-chat` detection
  const posixInstalledPath =
    '/Users/alice/.config/orca/plugins/acme.bilingual-chat/src/worker.ts'
  const winInstalledPath =
    'C:\\Users\\alice\\AppData\\Roaming\\orca\\plugins\\team-org.bilingual-chat\\src\\worker.ts'
  assert.equal(detectPluginKeyFromPath(posixInstalledPath), 'acme.bilingual-chat')
  assert.equal(detectPluginKeyFromPath(winInstalledPath), 'team-org.bilingual-chat')
  assert.equal(detectPluginKeyFromPath('C:\\Users\\alice\\orca-bilingual-chat\\src\\worker.ts'), null)

  assert.equal(
    selectInstalledPluginKey(
      [
        { pluginKey: 'local.bilingual-chat', status: 'running', isDev: true, panels: [{ id: 'bilingual-chat' }] },
        { pluginKey: 'acme.bilingual-chat', status: 'running', isDev: false, panels: [{ id: 'bilingual-chat' }] }
      ],
      'bilingual-chat',
      'bilingual-chat',
      { modulePath: posixInstalledPath }
    ),
    'acme.bilingual-chat'
  )
  assert.equal(
    selectInstalledPluginKey(
      [
        { pluginKey: 'acme.bilingual-chat', status: 'running', isDev: false, panels: [{ id: 'bilingual-chat' }] }
      ],
      'bilingual-chat',
      'bilingual-chat',
      { modulePath: '/opt/custom/bilingual-chat/src/worker.ts' }
    ),
    'acme.bilingual-chat'
  )

  // 2. Secure temp file helper (`0700` dir, `0600` file, deterministic cleanup)
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'bilingual-unit-base-'))
  try {
    const temp = writeSecureTempPromptFile('Pure English prompt payload', tmpBase)
    assert.ok(fs.existsSync(temp.dirPath))
    assert.ok(fs.existsSync(temp.filePath))
    assert.equal(fs.readFileSync(temp.filePath, 'utf8'), 'Pure English prompt payload')
    if (process.platform !== 'win32') {
      const fileMode = fs.statSync(temp.filePath).mode & 0o777
      const dirMode = fs.statSync(temp.dirPath).mode & 0o777
      assert.equal(fileMode, 0o600)
      assert.equal(dirMode, 0o700)
    }
    temp.cleanup()
    assert.ok(!fs.existsSync(temp.filePath))
    assert.ok(!fs.existsSync(temp.dirPath))
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true })
  }

  // 3. Offline check detection
  assert.equal(isOfflineCheckProcess(['node', 'orca', 'plugin', 'check', '.'], [], {}), true)
  assert.equal(isOfflineCheckProcess(['node', 'worker.js'], ['--test'], {}), true)
  assert.equal(isOfflineCheckProcess(['node', 'plugin-worker-host.js'], [], {}), false)

  // 4. Default universal endpoint, zero implicit CSV read at startup, explicit CSV import, keyring fallback & clearApiKey
  let csvReads = 0
  let openedPanelTarget = ''
  let keyringBroken = true

  const host = mockHost({
    settings: {
      // Even if a CSV path is saved in settings, startup MUST NOT implicitly read it!
      csvKeyPath: '/fake/path/credentials.csv'
    },
    results: {
      'secrets.protection': () => ({ status: keyringBroken ? 'unavailable' : 'os-keyring' }),
      'secrets.set': () => {
        if (keyringBroken) {
          throw hostError('unavailable', 'OS keyring is unavailable on this Linux session')
        }
        return { ok: true }
      }
    }
  })

  const fakeCli = makeFakeCli({
    async openPluginPanel(pluginKeyOrId, panelId) {
      const resolved = selectInstalledPluginKey(
        [{ pluginKey: 'publisherx.bilingual-chat', status: 'running', isDev: false, panels: [{ id: panelId }] }],
        pluginKeyOrId,
        panelId,
        { modulePath: '/home/dev/.config/orca/plugins/publisherx.bilingual-chat/src/worker.ts' }
      )
      openedPanelTarget = `${resolved}:${panelId}`
    }
  })

  let cleanup: (() => void) | null = null
  const worker = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        cleanup = createWorkerRuntime(orca, {
          cli: fakeCli,
          readCsvFile: () => {
            csvReads++
            return 'apiKey,sk-imported-csv-key-888888\nopenAiCompatible,https://custom-ws.aliyuncs.com/compatible-mode/v1\n'
          },
          pollIntervalMs: 60000
        })
      },
      deactivate() {
        if (cleanup) cleanup()
      }
    },
    { host }
  )

  const initialSnap = await worker.request('bilingual.getState')
  assert.equal(DEFAULT_CSV_PATH, '')
  assert.equal(initialSnap.config.baseUrl, 'https://dashscope.aliyuncs.com/compatible-mode/v1')
  assert.equal(initialSnap.config.hasApiKey, false)
  assert.equal(csvReads, 0, 'Startup must NEVER read CSV implicitly!')

  // Open panel command resolves formal `<publisher>.bilingual-chat`
  await worker.command('bilingual.openPanel')
  assert.equal(openedPanelTarget, 'publisherx.bilingual-chat:bilingual-chat')

  // Explicit CSV import while keyring is unavailable -> falls back to memory with clear warning!
  const importRes = await worker.request('bilingual.saveConfig', {
    importFromCsv: true,
    csvKeyPath: '/fake/path/credentials.csv'
  })
  assert.equal(csvReads, 1)
  assert.equal(importRes.config.hasApiKey, true)
  assert.equal(importRes.config.keySource, 'memory')
  assert.equal(importRes.config.baseUrl, 'https://custom-ws.aliyuncs.com/compatible-mode/v1')
  assert.ok(importRes.warning && importRes.warning.includes('系统加密密钥环当前不可用'))

  // Clear API key wipes memory + calls secrets.delete
  const clearedRes = await worker.request('bilingual.saveConfig', {
    clearApiKey: true
  })
  assert.equal(clearedRes.config.hasApiKey, false)
  assert.equal(clearedRes.config.keySource, 'none')
  assert.ok(host.callsOf('secrets.delete').length >= 1)

  await worker.deactivate()
})

test('auto-translates background-completed structured-agent-session Tab A on delayed flush and native switch-back without stealing focus from Tab B', async () => {
  const sidA = '11111111-1111-4111-8111-111111111111'
  const sidB = '22222222-2222-4222-8222-222222222222'
  const paneKeyA = `structured-agent-session-${sidA}:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`

  let activeWorkspaceId = 'wt-shared'
  let stateA = 'waiting'
  let stateB = 'waiting'
  let unreadA = false
  let updatedAtA = 1795800010000
  let updatedAtB = 1795800020000
  let entriesA: ReadChatEntry[] = []
  const entriesB: ReadChatEntry[] = []
  const backTranslationCounts: Record<string, number> = {}

  const makeCli = (): OrcaCliAdapter =>
    makeFakeCli({
      async listSessions() {
        return [
          {
            orcaSessionId: sidA,
            environment: 'local',
            kind: 'chat',
            agent: 'claude',
            state: stateA,
            workspace: 'shared-ws',
            worktreeId: 'wt-shared',
            title: 'Tab Alpha',
            updatedAt: updatedAtA,
            isFocusedWorkspace: activeWorkspaceId === 'wt-shared'
          },
          {
            orcaSessionId: sidB,
            environment: 'local',
            kind: 'chat',
            agent: 'codex',
            state: stateB,
            workspace: 'shared-ws',
            worktreeId: 'wt-shared',
            title: 'Tab Beta',
            updatedAt: updatedAtB,
            isFocusedWorkspace: activeWorkspaceId === 'wt-shared'
          }
        ]
      },
      async getActiveWorktreeInfo() {
        if (activeWorkspaceId !== 'wt-shared') {
          return {
            environment: 'local',
            worktreeId: activeWorkspaceId,
            displayName: 'other-ws',
            activeSessionIds: []
          }
        }
        const ordered =
          updatedAtA >= updatedAtB ? [sidA, sidB] : [sidB, sidA]
        return {
          environment: 'local',
          worktreeId: 'wt-shared',
          displayName: 'shared-ws',
          activeSessionIds: ordered,
          unreadBySession: {
            [sidA]: unreadA,
            [sidB]: false
          }
        }
      },
      async readSession(sessionId) {
        if (sessionId === sidA) {
          return {
            orcaSessionId: sidA,
            kind: 'chat',
            agent: 'claude',
            state: stateA,
            entries: entriesA
          }
        }
        return {
          orcaSessionId: sidB,
          kind: 'chat',
          agent: 'codex',
          state: stateB,
          entries: entriesB
        }
      },
      async sendToChat({ sessionId, englishPrompt }) {
        if (sessionId === sidA) {
          stateA = 'working'
          entriesA = [{ kind: 'message', role: 'user', text: englishPrompt }]
        }
      }
    })

  const fakeHttp = async (_url: string, _headers: Record<string, string>, body: string) => {
    const req = JSON.parse(body)
    const src: string = req.messages[0].content
    if (req.translation_options.target_lang !== 'English') {
      backTranslationCounts[src] = (backTranslationCounts[src] ?? 0) + 1
      return {
        status: 200,
        text: JSON.stringify({ choices: [{ message: { content: `【译】${src}` } }] })
      }
    }
    return {
      status: 200,
      text: JSON.stringify({ choices: [{ message: { content: `EN: ${src}` } }] })
    }
  }

  const host = mockHost({
    secrets: { dashscopeApiKey: 'sk-bg-tab-switch-test-123456' }
  })

  let cleanup1: (() => void) | null = null
  const worker1 = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        cleanup1 = createWorkerRuntime(orca, {
          cli: makeCli(),
          httpPostJson: fakeHttp,
          pollIntervalMs: 40
        })
      },
      deactivate() {
        if (cleanup1) cleanup1()
      }
    },
    { host }
  )

  // Prime baseline sessions so sidA & sidB are both known (not newly spawned)
  await worker1.request('bilingual.getState')

  // 1. User sends Turn 1 to Tab A -> Tab A is now `working`
  await worker1.request('bilingual.send', {
    sessionId: sidA,
    sourceText: '在标签 A 启动后台长任务'
  })

  // 2. User switches to another workspace (`wt-other`), then back into `wt-shared` viewing Tab B;
  //    switching workspaces/tabs MUST NOT interrupt continuous background watching of Tab A!
  activeWorkspaceId = 'wt-other'
  await worker1.emit('workspace.changed', {
    context: { workspaceId: 'wt-other', branch: 'main', displayName: 'other-ws', terminals: [] }
  })
  activeWorkspaceId = 'wt-shared'
  updatedAtB = 1795800050000
  await worker1.emit('workspace.changed', {
    context: { workspaceId: 'wt-shared', branch: 'main', displayName: 'shared-ws', terminals: [] }
  })

  // Now while user is actively viewing Tab B in `wt-shared`, Tab A finishes in the background
  // (`stateA = 'done'`, `unreadA = true`, even with a newer `updatedAtA` than Tab B!)
  stateA = 'done'
  unreadA = true
  updatedAtA = 1795800060000
  const postsBeforeDone = worker1.posts.length
  await worker1.emit('agent.status.changed', {
    workspaceId: 'wt-shared',
    paneKey: paneKeyA,
    state: 'done',
    receivedAt: Date.now()
  })

  // Background completion of Tab A MUST NOT emit `autoSwitchSessionId: sidA` to steal focus from Tab B!
  const focusStealPosts = worker1.posts
    .slice(postsBeforeDone)
    .map((p) => p.payload as { autoSwitchSessionId?: string | null })
    .filter((p) => p?.autoSwitchSessionId === sidA)
  assert.equal(
    focusStealPosts.length,
    0,
    'Background completion of Tab A must NEVER emit autoSwitchSessionId to steal focus from Tab B!'
  )

  // Flush Tab A's final assistant reply 20ms after `done` -> continuous post-idle grace poll catches and translates it in background!
  await new Promise((r) => setTimeout(r, 20))
  entriesA = [
    ...entriesA,
    { kind: 'message', role: 'assistant', text: 'Turn 1 background answer from Tab A.' }
  ]
  await new Promise((r) => setTimeout(r, 95))

  const snap1 = await worker1.request('bilingual.getState')
  assert.equal(snap1.conversations[sidA]?.messages.length, 2, 'Delayed flush after done must auto-translate!')
  assert.equal(snap1.conversations[sidB], undefined, 'Must never bleed Tab A reply into Tab B!')
  assert.equal(backTranslationCounts['Turn 1 background answer from Tab A.'], 1)

  // Clicking back onto native Tab A in Orca clears its unread badge (`unreadA: true -> false`) and emits `autoSwitchSessionId: sidA`!
  unreadA = false
  const postsBeforeReadClick = worker1.posts.length
  await worker1.emit('agent.status.changed', {
    workspaceId: 'wt-shared',
    paneKey: paneKeyA,
    state: 'done',
    receivedAt: Date.now()
  })
  const nativeClickPosts = worker1.posts
    .slice(postsBeforeReadClick)
    .map((p) => p.payload as { autoSwitchSessionId?: string | null })
    .filter((p) => p?.autoSwitchSessionId === sidA)
  assert.ok(
    nativeClickPosts.length >= 1,
    'Clicking back onto unread native Tab A (`unread: true -> false`) should emit autoSwitchSessionId: sidA'
  )
  await worker1.deactivate()

  // 3. Simulate missed event / worker restart while Tab A completed Turn 2 in background in Workspace 1,
  //    and verify switching workspace back to Tab A automatically translates Turn 2 exactly once!
  activeWorkspaceId = 'wt-other'
  entriesA = [
    ...entriesA,
    { kind: 'message', role: 'user', text: 'EN: Follow-up prompt in Tab A' },
    { kind: 'message', role: 'assistant', text: 'Turn 2 completed while worker was away.' }
  ]
  updatedAtA = 1795800090000

  let cleanup2: (() => void) | null = null
  const worker2 = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        cleanup2 = createWorkerRuntime(orca, {
          cli: makeCli(),
          httpPostJson: fakeHttp,
          pollIntervalMs: 60000
        })
      },
      deactivate() {
        if (cleanup2) cleanup2()
      }
    },
    { host }
  )

  await worker2.request('bilingual.getState')
  // Switch native workspace back to `wt-shared` where `sidA` is the focused session!
  activeWorkspaceId = 'wt-shared'
  await worker2.emit('workspace.changed', {
    context: {
      workspaceId: 'wt-shared',
      branch: 'main',
      displayName: 'shared-ws',
      terminals: []
    }
  })

  // Allow fire-and-forget focus-restore sync to settle
  await new Promise((r) => setTimeout(r, 40))
  const snap2 = await worker2.request('bilingual.getState')
  assert.equal(
    snap2.conversations[sidA]?.messages.length,
    3,
    'Switching workspace back to Tab A must auto-translate missed background reply without manual sync!'
  )
  assert.equal(
    snap2.conversations[sidA]?.messages[2].sourceText,
    '【译】Turn 2 completed while worker was away.'
  )
  assert.equal(backTranslationCounts['Turn 2 completed while worker was away.'], 1)

  // Switch away and back again -> must NOT re-translate (`count` stays 1)!
  activeWorkspaceId = 'wt-other'
  await worker2.emit('workspace.changed', { context: null })
  activeWorkspaceId = 'wt-shared'
  await worker2.emit('workspace.changed', {
    context: { workspaceId: 'wt-shared', branch: 'main', displayName: 'shared-ws', terminals: [] }
  })
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(backTranslationCounts['Turn 2 completed while worker was away.'], 1)
  assert.equal(snap2.conversations[sidB], undefined)

  await worker2.deactivate()
})

test('handles near-256KiB boundaries, >256KiB single messages, multi-session cumulative >256KiB storage, restart hydration, and zero redundant HTTP retries', async () => {
  const HOST_STORAGE_VALUE_LIMIT = 262_144
  const HOST_STORAGE_TOTAL_LIMIT = 5_242_880
  const HOST_STORAGE_KEY_LIMIT = 1024

  // 0. Exact critical boundary test (`262,143` / `262,144` / `262,145` UTF-8 JSON bytes) with 3-byte CJK, 4-byte emoji, and JSON escapes
  const boundarySeed = '边界“转义”\n🧪🚀\\段'.repeat(18_000)
  for (const cap of [262_143, 262_144, 262_145, 176 * 1024]) {
    let pos = 0
    const pieces: string[] = []
    while (pos < boundarySeed.length) {
      const { slice, nextOffset } = takeMaxJsonUtf8Prefix(boundarySeed, pos, cap)
      const jsonBytes = Buffer.byteLength(JSON.stringify(slice), 'utf8')
      assert.ok(jsonBytes <= cap, `Slice JSON bytes ${jsonBytes} exceeded cap ${cap}`)
      // Verify zero lone UTF-16 surrogates
      assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(slice), false)
      pieces.push(slice)
      pos = nextOffset
    }
    assert.equal(pieces.join(''), boundarySeed, 'Boundary slicing must reassemble byte-for-byte!')
  }

  // Strict stand-in host enforcing Orca's exact `app.asar` storage.set UTF-8 JSON byte, key, and total limits
  const backingStore: Record<string, unknown> = {
    // Seed legacy v0.1.0 inline record + v1 overflow record to verify seamless mixed-format compatibility
    bilingualConversationsV1: {
      'legacy-v010': {
        sessionId: 'legacy-v010',
        environment: 'local',
        title: 'Legacy v0.1.0 Session',
        agent: 'claude',
        workspace: 'audit-ws',
        kind: 'chat',
        updatedAt: 1795890000000,
        syncedAssistantCount: 1,
        lastAssistantSignature: 'sig_v010',
        messages: [
          {
            id: 'v010_m1',
            role: 'assistant',
            sourceText: '旧版 v0.1.0 内联历史记录内容',
            englishText: 'Legacy v0.1.0 inline message',
            createdAt: 1795890000000
          }
        ]
      },
      'legacy-v1-overflow': {
        sessionId: 'legacy-v1-overflow',
        environment: 'local',
        title: 'Legacy v1 Overflow Session',
        agent: 'codex',
        workspace: 'audit-ws',
        kind: 'chat',
        updatedAt: 1795895000000,
        syncCursor: { windowTokens: ['a:12345'] },
        syncedAssistantCount: 2,
        lastAssistantSignature: 'sig_v1',
        overflowPageKeys: ['bilingualConvOverflowV1:legacy-v1-overflow:0'],
        messages: [
          {
            id: 'v1_tail',
            role: 'assistant',
            sourceText: '旧版分片尾部消息',
            englishText: 'Legacy overflow tail',
            createdAt: 1795895000000
          }
        ]
      }
    },
    'bilingualConvOverflowV1:legacy-v1-overflow:0': [
      {
        id: 'v1_older_0',
        role: 'user',
        sourceText: '旧版分片早期问题',
        englishText: 'Legacy overflow head',
        createdAt: 1795894000000
      }
    ]
  }

  // Also seed 32 session headers with full `syncCursor` & `seenAssistantHashes` so root index sharding (`__shardedIndexV2`) is exercised
  const seededRoot = backingStore.bilingualConversationsV1 as Record<string, unknown>
  for (let sIdx = 0; sIdx < 32; sIdx++) {
    const histSid = `archived-idx-session-${sIdx}`
    seededRoot[histSid] = {
      sessionId: histSid,
      environment: 'local',
      title: `Archived Session #${sIdx} — 多会话持久化索引压力测试`,
      agent: 'claude',
      workspace: 'audit-ws',
      kind: 'chat',
      updatedAt: 1795800000000 + sIdx * 1000,
      seenAssistantHashes: Array.from({ length: 120 }, (_, h) => `hash_${sIdx}_${h}_abcdef1234`),
      syncCursor: {
        windowTokens: Array.from({ length: 120 }, (_, t) => `a:tok_${sIdx}_${t}_9876543210`),
        preSendTokens: Array.from({ length: 120 }, (_, t) => `u:pre_${sIdx}_${t}_9876543210`)
      },
      syncedAssistantCount: 1,
      lastAssistantSignature: `sig_${sIdx}`,
      messages: [
        {
          id: `arch_msg_${sIdx}`,
          role: 'assistant',
          sourceText: `归档会话 ${sIdx} 的摘要记录`,
          englishText: `Archived summary ${sIdx}`,
          createdAt: 1795800000000 + sIdx * 1000
        }
      ]
    }
  }

  let maxObservedSingleSetBytes = 0
  const makeStrictStorageHost = () =>
    mockHost({
      secrets: { dashscopeApiKey: 'sk-strict-storage-limit-123456' },
      results: {
        'storage.get': (params: { key: string }) => ({
          value: Object.prototype.hasOwnProperty.call(backingStore, params.key)
            ? backingStore[params.key]
            : null
        }),
        'storage.keys': () => ({ keys: Object.keys(backingStore) }),
        'storage.delete': (params: { key: string }) => {
          delete backingStore[params.key]
          return { ok: true }
        },
        'storage.set': (params: { key: string; value: unknown }) => {
          const rawJson = JSON.stringify(params.value)
          if (rawJson === undefined) {
            throw hostError('action_failed', 'value is not JSON-serializable')
          }
          const valBytes = Buffer.byteLength(rawJson, 'utf8')
          if (valBytes > maxObservedSingleSetBytes) {
            maxObservedSingleSetBytes = valBytes
          }
          if (valBytes > HOST_STORAGE_VALUE_LIMIT) {
            throw hostError('action_failed', `value exceeds ${HOST_STORAGE_VALUE_LIMIT} bytes`)
          }
          if (
            !Object.prototype.hasOwnProperty.call(backingStore, params.key) &&
            Object.keys(backingStore).length >= HOST_STORAGE_KEY_LIMIT
          ) {
            throw hostError(
              'action_failed',
              `storage exceeds the ${HOST_STORAGE_KEY_LIMIT}-key limit`
            )
          }
          const candidateAll = { ...backingStore, [params.key]: params.value }
          const prettyTotal = JSON.stringify(candidateAll, null, 2)
          if (Buffer.byteLength(prettyTotal, 'utf8') > HOST_STORAGE_TOTAL_LIMIT) {
            throw hostError('action_failed', `storage exceeds ${HOST_STORAGE_TOTAL_LIMIT} bytes`)
          }
          backingStore[params.key] = JSON.parse(rawJson)
          return { ok: true }
        }
      }
    })

  const sid1 = '33333333-3333-4333-8333-333333333333'
  const sid2 = '44444444-4444-4444-8444-444444444444'

  // Single message where BOTH English (>275 KiB) AND translated UTF-8 Chinese (>420 KiB) exceed 262,144 bytes!
  const giantEnglishReply =
    `# Giant Architecture Audit Start\n` +
    Array.from(
      { length: 3400 },
      (_, i) => `Section ${i + 1}: "quoted_field_${i}" -> verify >256KiB English & UTF-8 Chinese sharding.\n`
    ).join('') +
    `# Giant Architecture Audit Tail Marker [END_EN]\n`
  assert.ok(
    Buffer.byteLength(JSON.stringify(giantEnglishReply), 'utf8') > HOST_STORAGE_VALUE_LIMIT,
    'English reply itself must exceed 262,144 bytes'
  )

  const mediumEnglishReplySession2 =
    `# Session 2 Medium Report\n` +
    Array.from(
      { length: 1400 },
      (_, i) => `Item ${i + 1}: "medium_session_${i}" -> cumulative multi-session storage check.\n`
    ).join('')

  let state1 = 'working'
  const state2 = 'done'
  const entries1: ReadChatEntry[] = [
    { kind: 'message', role: 'user', text: 'EN: Run full audit' },
    { kind: 'message', role: 'assistant', text: giantEnglishReply }
  ]
  const entries2: ReadChatEntry[] = [
    { kind: 'message', role: 'user', text: 'EN: Check session 2' },
    { kind: 'message', role: 'assistant', text: mediumEnglishReplySession2 }
  ]

  // Inject a transient HTTP 503 ONCE on the final chunk of `giantEnglishReply` to verify retry recovery + zero redundant chunk calls!
  let injectedFinalChunk503Once = false
  const chunkHttpCallCounts = new Map<string, number>()

  const fakeCli = makeFakeCli({
    async listSessions() {
      return [
        {
          orcaSessionId: sid1,
          environment: 'local',
          kind: 'chat',
          agent: 'claude',
          state: state1,
          workspace: 'audit-ws',
          worktreeId: 'wt-audit',
          title: 'Audit Session 1',
          updatedAt: 1795900010000,
          isFocusedWorkspace: true
        },
        {
          orcaSessionId: sid2,
          environment: 'local',
          kind: 'chat',
          agent: 'codex',
          state: state2,
          workspace: 'audit-ws',
          worktreeId: 'wt-audit',
          title: 'Audit Session 2',
          updatedAt: 1795900005000,
          isFocusedWorkspace: true
        }
      ]
    },
    async readSession(sessionId) {
      if (sessionId === sid1) {
        return {
          orcaSessionId: sid1,
          kind: 'chat',
          agent: 'claude',
          state: state1,
          entries: entries1
        }
      }
      return {
        orcaSessionId: sid2,
        kind: 'chat',
        agent: 'codex',
        state: state2,
        entries: entries2
      }
    }
  })

  const fakeHttp = async (_url: string, _headers: Record<string, string>, body: string) => {
    const req = JSON.parse(body)
    const src: string = req.messages[0].content
    if (req.translation_options.target_lang !== 'English') {
      chunkHttpCallCounts.set(src, (chunkHttpCallCounts.get(src) ?? 0) + 1)
      if (!injectedFinalChunk503Once && src.includes('[END_EN]')) {
        injectedFinalChunk503Once = true
        return {
          status: 503,
          text: JSON.stringify({ error: { message: 'Temporary upstream overload' } })
        }
      }
      const cn = src
        .replace(
          /Section (\d+): "([^"]+)" -> verify >256KiB English & UTF-8 Chinese sharding\./g,
          '第 $1 节：“多字节字段_$2” —— 验证超大原文与译文 UTF-8 三字节中文、四字节表情 🧪🚀 分片落盘。'
        )
        .replace(
          /Item (\d+): "([^"]+)" -> cumulative multi-session storage check\./g,
          '条目 $1：“跨会话累积检查_$2” —— 验证多会话总大小超过 256KiB 时无损分片。'
        )
        .replace('[END_EN]', '【超长报告完整尾部标记_END_ZH】')
      return {
        status: 200,
        text: JSON.stringify({ choices: [{ message: { content: cn } }] })
      }
    }
    return {
      status: 200,
      text: JSON.stringify({ choices: [{ message: { content: `EN: ${src}` } }] })
    }
  }

  const host1 = makeStrictStorageHost()
  let cleanup1: (() => void) | null = null
  const worker1 = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        cleanup1 = createWorkerRuntime(orca, {
          cli: fakeCli,
          httpPostJson: fakeHttp,
          pollIntervalMs: 35,
          maxPollRetries: 3
        })
      },
      deactivate() {
        if (cleanup1) cleanup1()
      }
    },
    { host: host1 }
  )

  // 1. Start watching Session 1 while working, then finish -> Attempt 1 hits transient 503 on final chunk, Attempt 2 recovers!
  await worker1.emit('agent.status.changed', {
    workspaceId: 'wt-audit',
    paneKey: `structured-agent-session-${sid1}:tab-1`,
    state: 'working',
    receivedAt: Date.now()
  })
  state1 = 'done'
  await new Promise((r) => setTimeout(r, 200))

  // Every earlier chunk MUST have been called over HTTP AT MOST ONCE (0 redundant network retries!), and only the final failed chunk retried once (2 total)
  for (const [chunkSrc, count] of chunkHttpCallCounts.entries()) {
    if (chunkSrc.includes('[END_EN]')) {
      assert.equal(count, 2, 'Failed final chunk should be tried twice (initial 503 + 1 retry)')
    } else {
      assert.equal(count, 1, 'Already-translated chunks must NEVER be re-sent over HTTP during retry!')
    }
  }

  // Sync Session 2 as well so cumulative multi-session data exceeds >600 KiB across sessions + 32 archived headers
  const sync2Res = await worker1.request('bilingual.syncSession', { sessionId: sid2 })
  assert.equal(sync2Res.syncedCount, 1)
  assert.ok(byteLen(sync2Res) < HOST_REQUEST_LIMIT_BYTES)

  // Verify NO `value exceeds 262144 bytes` error ever occurred, and every storage.set stayed strictly <= 262,144 B
  const valueExceedsErrors = worker1.posts
    .map((p) => (p.payload as { syncError?: { message: string } | null })?.syncError?.message)
    .filter((m): m is string => Boolean(m && m.includes('262144')))
  assert.deepEqual(valueExceedsErrors, [])
  assert.ok(
    maxObservedSingleSetBytes > 0 && maxObservedSingleSetBytes <= HOST_STORAGE_VALUE_LIMIT,
    `Every storage.set value (${maxObservedSingleSetBytes} B) must stay <= ${HOST_STORAGE_VALUE_LIMIT} B`
  )

  // Verify all `panels.post` payloads stayed strictly < 256 KiB
  for (const post of worker1.posts) {
    assert.ok(
      byteLen(post.payload) < HOST_POST_LIMIT_BYTES,
      `panels.post(${post.event}) exceeded 256 KiB`
    )
  }

  // Verify `bilingual.getMessageChunk` streams the >420 KiB giant message in full with < 1 MiB responses
  const stateSnap1 = await worker1.request('bilingual.getState')
  assert.ok(byteLen(stateSnap1) < HOST_REQUEST_LIMIT_BYTES)
  const wireMsg1 = stateSnap1.conversations[sid1]?.messages[0]
  assert.ok(wireMsg1, 'Session 1 message must be present in getState')

  let assembledSource = wireMsg1.sourceText
  let cursorOffset = wireMsg1.loadedSourceChars ?? wireMsg1.sourceText.length
  let isDone = !wireMsg1.sourceTruncated
  let chunkCalls = 0
  while (!isDone && chunkCalls++ < 10) {
    const chunkRes = await worker1.request('bilingual.getMessageChunk', {
      sessionId: sid1,
      messageId: wireMsg1.id,
      offsetChars: cursorOffset
    })
    assert.ok(byteLen(chunkRes) < HOST_REQUEST_LIMIT_BYTES)
    assert.equal(chunkRes.found, true)
    assembledSource += chunkRes.chunk
    cursorOffset = chunkRes.nextOffsetChars
    isDone = chunkRes.done
  }
  assert.equal(isDone, true)
  assert.ok(
    assembledSource.includes('【超长报告完整尾部标记_END_ZH】'),
    'Streaming getMessageChunk must recover the exact tail of >420KiB message!'
  )

  // Also verify lossless English retrieval via `field: 'englishText'`
  let assembledEnglish = ''
  let engOffset = 0
  let engDone = false
  while (!engDone) {
    const engChunk = await worker1.request('bilingual.getMessageChunk', {
      sessionId: sid1,
      messageId: wireMsg1.id,
      field: 'englishText',
      offsetChars: engOffset
    })
    assembledEnglish += engChunk.chunk
    engOffset = engChunk.nextOffsetChars
    engDone = engChunk.done
  }
  assert.equal(assembledEnglish, giantEnglishReply.trim(), 'Stored English text must be 100% lossless!')

  await worker1.deactivate()

  // 2. Restart worker on the SAME `backingStore` -> verify legacy v0.1.0, legacy v1 overflow, 32 sharded index sessions, and new >650KiB multi-part message all hydrate losslessly AND switch-back does not re-translate!
  const callsBeforeRestart = new Map(chunkHttpCallCounts)
  const host2 = makeStrictStorageHost()
  let cleanup2: (() => void) | null = null
  const worker2 = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        cleanup2 = createWorkerRuntime(orca, {
          cli: fakeCli,
          httpPostJson: fakeHttp,
          pollIntervalMs: 60000
        })
      },
      deactivate() {
        if (cleanup2) cleanup2()
      }
    },
    { host: host2 }
  )

  const stateSnap2 = await worker2.request('bilingual.getState')
  assert.ok(byteLen(stateSnap2) < HOST_REQUEST_LIMIT_BYTES)
  assert.equal(
    stateSnap2.conversationSummaries?.some((s) => s.sessionId === 'legacy-v010'),
    true,
    'Legacy v0.1.0 record must survive sharded upgrade & restart!'
  )
  const v1Page = await worker2.request('bilingual.getConversationPage', {
    sessionId: 'legacy-v1-overflow'
  })
  assert.equal(v1Page.conversation?.messages.length, 2, 'Legacy v1 overflow pages must reassemble losslessly!')
  assert.equal(v1Page.conversation?.messages[0].id, 'v1_older_0')
  assert.equal(v1Page.conversation?.messages[1].id, 'v1_tail')

  // Switching/re-syncing `sid1` after restart must NOT re-translate (`syncedCount === 0`, HTTP counts unchanged)!
  const resync1 = await worker2.request('bilingual.syncSession', { sessionId: sid1 })
  assert.equal(resync1.syncedCount, 0)
  assert.deepEqual(chunkHttpCallCounts, callsBeforeRestart)

  await worker2.deactivate()
})

