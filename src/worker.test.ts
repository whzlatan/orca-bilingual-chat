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
  findSuffixPrefixOverlap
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
