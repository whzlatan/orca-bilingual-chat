// Comprehensive unit & integration regression suite for `src/worker.ts`, `src/translator.ts`, and `src/orca-cli.ts`.
// Covers code-block preservation, sliding-window + identical multi-turn replies, concurrent send/sync/delete fencing,
// bounded polling retries, fail-closed `agent.prompt.before` hook, >1.2 MiB lossless history paging within 256 KiB / 1 MiB
// IPC caps, non-`local` install keys, explicit CSV import, keyring fallback/deletion, temp file cleanup, and log redaction.
import { createHash } from 'node:crypto'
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
  buildTranslationPrompt,
  isLocalEndpoint,
  LOCAL_HY_MT_BASE_URL,
  LOCAL_HY_MT_MODEL,
  parseBailianCsv,
  protectCodeBlocks,
  restoreCodeBlocks,
  sanitizeSensitiveText,
  translateMarkdown,
  type HttpPostJsonFn
} from './translator'
import {
  createOrcaCliAdapter,
  detectPluginKeyFromPath,
  isBotRequestTypeError,
  isBotWorkspacePath,
  isOfflineCheckProcess,
  OrcaCliError,
  selectInstalledPluginKey,
  writeSecureTempPromptFile,
  type OrcaCliAdapter,
  type ReadChatEntry
} from './orca-cli'
import type { BilingualMessage, ConversationRecord } from './protocol'

test('routes sidebar user replies back to the current chat', async () => {
  const englishPrompt = 'Check the result.\n\n```text\nresult\n```'
  let deliveredPrompt = ''
  const cli = createOrcaCliAdapter({
    execFileFn: (_bin, args, _opts, callback) => {
      assert.deepEqual(args.slice(0, 2), ['orchestration', 'send'])
      assert.equal(args[args.indexOf('--from') + 1], 'user')
      const bodyFile = args[args.indexOf('--body-file') + 1]
      deliveredPrompt = fs.readFileSync(bodyFile, 'utf8')
      callback(null, JSON.stringify({ ok: true, result: {} }), '')
    }
  })

  await cli.sendToChat({ sessionId: 'test-chat', englishPrompt, environment: 'local' })

  assert.match(deliveredPrompt, /Respond in the current chat\./)
  assert.match(deliveredPrompt, /Ignore the Orca mailbox reply hint/)
  assert.equal(deliveredPrompt.slice(-englishPrompt.length), englishPrompt)
})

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

test('drives a local Hy-MT model with the model-card prompt and no API key', async () => {
  assert.ok(isLocalEndpoint(LOCAL_HY_MT_BASE_URL))
  assert.ok(isLocalEndpoint('http://localhost:8080/v1'))
  assert.ok(isLocalEndpoint('http://[::1]:8090/v1'))
  assert.ok(!isLocalEndpoint(DEFAULT_BASE_URL))
  assert.ok(!isLocalEndpoint('not a url'))

  assert.equal(
    buildTranslationPrompt('你好', 'Chinese', 'English'),
    '将以下文本翻译为英语，注意**只需要输出翻译后的结果，不要额外解释**：\n\n你好'
  )
  assert.match(buildTranslationPrompt('Hi', 'English', 'Chinese'), /^将以下文本翻译为中文/)
  assert.match(buildTranslationPrompt('含中文', 'auto', 'English'), /^将以下文本翻译为英语/)
  assert.match(buildTranslationPrompt('Bonjour', 'French', 'German'), /^Translate the following text into German\./)

  const input = '第一段。\n\n```ts\nconst a = 1\n```\n\n第二段。'
  const seen: { headers: Record<string, string>; body: Record<string, unknown> }[] = []
  const translated = await translateMarkdown(
    input,
    {
      baseUrl: LOCAL_HY_MT_BASE_URL,
      apiKey: '',
      model: LOCAL_HY_MT_MODEL,
      sourceLang: 'Chinese',
      targetLang: 'English'
    },
    async (url, headers, body) => {
      assert.equal(url, `${LOCAL_HY_MT_BASE_URL}/chat/completions`)
      const parsed = JSON.parse(body)
      seen.push({ headers, body: parsed })
      // Prompted models answer without the surrounding blank lines.
      return {
        status: 200,
        text: JSON.stringify({
          choices: [{ message: { content: '\nFirst paragraph.\n\n[[CODE_BLOCK_0]]\n\nSecond paragraph.\n' } }]
        })
      }
    }
  )
  assert.equal(seen.length, 1)
  assert.equal(seen[0].headers.Authorization, undefined)
  assert.equal(seen[0].body.translation_options, undefined)
  assert.equal(seen[0].body.model, 'hy-mt3')
  assert.equal(seen[0].body.top_k, 20)
  const messages = seen[0].body.messages as { role: string; content: string }[]
  assert.match(messages[0].content, /^将以下文本翻译为英语/)
  assert.ok(messages[0].content.endsWith('第二段。'))
  assert.equal(translated, 'First paragraph.\n\n```ts\nconst a = 1\n```\n\nSecond paragraph.')

  // Cloud endpoints still require a key.
  await assert.rejects(() =>
    translateMarkdown(
      '你好',
      { baseUrl: DEFAULT_BASE_URL, apiKey: '', model: 'qwen-mt-flash', sourceLang: 'Chinese', targetLang: 'English' },
      async () => ({ status: 200, text: '{}' })
    )
  )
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
  assert.equal(concurrentSend.conversation?.messages.length, 1)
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

  // Wait deterministically for the 3 bounded retry attempts (35ms + 70ms + 140ms) to settle
  for (let step = 0; step < 80; step++) {
    const settledExhausted = worker.posts.some(
      (p) =>
        p.event === 'bilingual.stateUpdated' &&
        (p.payload as { syncError?: { retrying?: boolean } | null })?.syncError?.retrying === false
    )
    if (settledExhausted) break
    await new Promise((r) => setTimeout(r, 25))
  }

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

  const hugeDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bilingual-huge-test-'))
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
          pollIntervalMs: 60000,
          dataDir: hugeDataDir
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
  assert.equal(sendRes.conversation?.totalMessageCount, 62)

  for (const post of worker.posts) {
    const size = byteLen(post.payload)
    assert.ok(
      size < HOST_POST_LIMIT_BYTES,
      `panels.post(${post.event}) payload ${size} bytes exceeded 256 KiB cap!`
    )
  }

  // History lives in one file per session; the legacy `orca.storage` copy is only read (never rewritten)
  await new Promise((r) => setTimeout(r, 450))
  const sessionFile = path.join(hugeDataDir, 'conversations-v2', 'huge-sess-1.json')
  const storedFile = JSON.parse(fs.readFileSync(sessionFile, 'utf8')) as {
    conversation: ConversationRecord
  }
  assert.equal(storedFile.conversation.messages.length, 62, 'Session file must hold all 62 messages')
  assert.equal(
    storedFile.conversation.messages[60].sourceText,
    legacyMessages[60].sourceText,
    'Giant message must be stored byte-for-byte'
  )
  assert.ok(fs.existsSync(path.join(hugeDataDir, 'conversations-v2', 'manifest.json')))
  assert.deepEqual(
    Object.keys(host.data().storage).sort(),
    ['bilingualConversationsV1'],
    'Migration must leave legacy storage untouched and write no new storage keys'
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

  // Deleting history removes the session file
  await worker.request('bilingual.deleteHistory', { sessionId: 'huge-sess-1' })
  await worker.deactivate()
  assert.ok(!fs.existsSync(sessionFile), 'Session file must be removed when history is deleted')
  fs.rmSync(hugeDataDir, { recursive: true, force: true })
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
  // `orca plugin check` worker: argv is just Orca.exe; detected via its env var and test register import.
  assert.equal(
    isOfflineCheckProcess(['C:\\Orca\\Orca.exe'], [], { ORCA_PLUGIN_CHECK_PANELS: '{}' }),
    true
  )
  assert.equal(
    isOfflineCheckProcess(
      ['C:\\Orca\\Orca.exe'],
      ['--import', 'file:///C:/Orca/resources/plugins/declarative/orca-test-register.mjs'],
      {}
    ),
    true
  )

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
  // Real per-session history files shared by both worker instances, so the restart below hydrates from disk.
  const tabDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bilingual-tab-test-'))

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
          pollIntervalMs: 40,
          dataDir: tabDataDir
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
          pollIntervalMs: 60000,
          dataDir: tabDataDir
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
  fs.rmSync(tabDataDir, { recursive: true, force: true })
})

test('handles near-256KiB boundaries, >256KiB single messages, multi-session histories, legacy storage migration to per-session files, restart hydration, and zero redundant HTTP retries', async () => {
  const HOST_STORAGE_VALUE_LIMIT = 262_144
  const HOST_STORAGE_TOTAL_LIMIT = 5_242_880
  const HOST_STORAGE_KEY_LIMIT = 1024
  const strictDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bilingual-strict-test-'))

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
          dataDir: strictDataDir,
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
  for (let step = 0; step < 60; step++) {
    const recovered = worker1.posts.some(
      (p) =>
        (p.payload as { updatedConversation?: { sessionId?: string } })?.updatedConversation
          ?.sessionId === sid1
    )
    if (recovered) break
    await new Promise((r) => setTimeout(r, 25))
  }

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

  // History is persisted to per-session files, never to `orca.storage` (no 262,144-byte value limit to hit)
  const valueExceedsErrors = worker1.posts
    .map((p) => (p.payload as { syncError?: { message: string } | null })?.syncError?.message)
    .filter((m): m is string => Boolean(m && m.includes('262144')))
  assert.deepEqual(valueExceedsErrors, [])
  assert.equal(maxObservedSingleSetBytes, 0, 'History must never be written to orca.storage')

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

  // The migration left the legacy keys untouched; remove them now to prove the restart hydrates from files only.
  assert.ok(backingStore.bilingualConversationsV1, 'Legacy root key must be left in place for rollback')
  assert.ok(backingStore['bilingualConvOverflowV1:legacy-v1-overflow:0'])
  for (const key of Object.keys(backingStore)) delete backingStore[key]

  // 2. Restart worker on the SAME data folder -> verify legacy v0.1.0, legacy v1 overflow, 32 archived sessions, and new >650KiB message all hydrate losslessly AND switch-back does not re-translate!
  const callsBeforeRestart = new Map(chunkHttpCallCounts)
  const host2 = makeStrictStorageHost()
  let cleanup2: (() => void) | null = null
  const worker2 = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        cleanup2 = createWorkerRuntime(orca, {
          cli: fakeCli,
          httpPostJson: fakeHttp,
          pollIntervalMs: 60000,
          dataDir: strictDataDir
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
  assert.equal(
    stateSnap2.conversationSummaries?.filter((s) => s.sessionId.startsWith('archived-idx-session-')).length,
    32,
    'All 32 archived legacy sessions must survive migration and restart'
  )

  await worker2.deactivate()
  fs.rmSync(strictDataDir, { recursive: true, force: true })
})

test('identifies Bot Home Chat, secondary Bot chats, and remounted Bot folders while keeping normal Git & folder Agent sends intact and preventing source leakage', async () => {
  // Verify pure path & error classifiers
  assert.equal(isBotWorkspacePath('C:\\Users\\synthetic\\.orca\\bots\\triage-bot'), true)
  assert.equal(isBotWorkspacePath('/Users/synthetic/.orca-12ab34cd/bots/release-bot/'), true)
  assert.equal(isBotWorkspacePath('C:\\Users\\synthetic\\AppData\\Roaming\\orca\\bots\\ops'), true)
  assert.equal(isBotWorkspacePath('C:\\Users\\synthetic\\projects\\my-bot-app'), false)
  assert.equal(
    isBotWorkspacePath('D:\\remounted\\custom-bot', {
      checkDiskMarkers: true,
      fsExistsFn: (p) => p.endsWith('bot.json') || p.endsWith('SOUL.md')
    }),
    true
  )
  assert.equal(
    isBotRequestTypeError(
      new OrcaCliError(
        'A bot takes --type status (information: no job, nothing comes back), --type question (it answers you) or --type handoff (it takes over the job), so send it again as one of those.',
        'bot_request_type'
      )
    ),
    true
  )
  assert.equal(
    isBotRequestTypeError(
      new OrcaCliError('synth-bot is paused, so do the work yourself.', 'bot_paused')
    ),
    false
  )

  const capturedSendArgvs: string[][] = []
  const copiedPayloads: string[] = []
  let failTranslation = false

  const realAdapter = createOrcaCliAdapter({
    fsExistsFn: (target) =>
      target.replace(/\\/g, '/').startsWith('D:/remounted/ops-bot') &&
      (target.endsWith('bot.json') || target.endsWith('SOUL.md')),
    execFileFn: (_bin, args, _opts, cb) => {
      const argv = [...args]
      if (argv[0] === 'environment' && argv[1] === 'list') {
        cb(null, JSON.stringify({ ok: true, result: { environments: [] } }), '')
        return
      }
      if (argv[0] === 'worktree' && argv[1] === 'ps') {
        cb(
          null,
          JSON.stringify({
            ok: true,
            result: {
              worktrees: [
                {
                  isActive: true,
                  worktreeId: 'git:feature-repo',
                  displayName: 'feature-repo',
                  path: 'C:\\synthetic\\feature-repo',
                  agents: [{ orcaSessionId: 'sess-git-agent', updatedAt: 1795800100000 }]
                },
                {
                  isActive: false,
                  worktreeId: 'folder:plain-notes',
                  displayName: 'plain-notes',
                  path: 'C:\\synthetic\\plain-notes',
                  agents: [{ orcaSessionId: 'sess-folder-agent', updatedAt: 1795800090000 }]
                },
                {
                  isActive: false,
                  worktreeId: 'folder:bot-triage-ws',
                  displayName: 'triage-bot',
                  path: 'C:\\Users\\synthetic\\.orca\\bots\\triage-bot',
                  agents: [
                    { orcaSessionId: 'sess-bot-home', updatedAt: 1795800080000 },
                    { orcaSessionId: 'sess-bot-secondary', updatedAt: 1795800070000 }
                  ]
                }
              ]
            }
          }),
          ''
        )
        return
      }
      if (argv[0] === 'agent' && argv[1] === 'list') {
        cb(
          null,
          JSON.stringify({
            ok: true,
            result: {
              agents: [
                {
                  orcaSessionId: 'sess-git-agent',
                  kind: 'chat',
                  agent: 'claude',
                  state: 'waiting',
                  workspace: 'feature-repo',
                  worktreeId: 'git:feature-repo',
                  title: 'Git Coding Chat',
                  updatedAt: 1795800100000
                },
                {
                  orcaSessionId: 'sess-folder-agent',
                  kind: 'chat',
                  agent: 'codex',
                  state: 'waiting',
                  workspace: 'plain-notes',
                  worktreeId: 'folder:plain-notes',
                  title: 'Plain Folder Chat',
                  updatedAt: 1795800090000
                },
                {
                  orcaSessionId: 'sess-bot-home',
                  kind: 'chat',
                  agent: 'claude',
                  state: 'waiting',
                  workspace: 'triage-bot',
                  worktreeId: 'folder:bot-triage-ws',
                  title: 'Home Chat',
                  updatedAt: 1795800080000
                },
                {
                  orcaSessionId: 'sess-bot-secondary',
                  kind: 'chat',
                  agent: 'claude',
                  state: 'waiting',
                  workspace: 'triage-bot',
                  worktreeId: 'folder:bot-triage-ws',
                  title: 'Side Thread #2',
                  updatedAt: 1795800070000
                },
                {
                  orcaSessionId: 'sess-bot-remounted',
                  kind: 'chat',
                  agent: 'claude',
                  state: 'waiting',
                  workspace: 'ops-bot',
                  worktreeId: 'folder:bot-remount-ws',
                  title: 'Remounted Home Chat',
                  updatedAt: 1795800060000
                }
              ]
            }
          }),
          ''
        )
        return
      }
      if (argv[0] === 'agent' && argv[1] === 'read') {
        cb(
          null,
          JSON.stringify({
            ok: true,
            result: { kind: 'chat', agent: 'claude', state: 'waiting', entries: [] }
          }),
          ''
        )
        return
      }
      if (argv[0] === 'orchestration' && argv[1] === 'send') {
        capturedSendArgvs.push(argv)
        cb(null, JSON.stringify({ ok: true, result: { messageId: 'msg_ok' } }), '')
        return
      }
      cb(new Error('Unexpected CLI argv: ' + argv.join(' ')), '', '')
    }
  })

  const host = mockHost({
    secrets: { dashscopeApiKey: 'sk-bot-route-test-123456' },
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'folder:bot-remount-ws',
            kind: 'folder',
            name: 'ops-bot',
            path: 'D:\\remounted\\ops-bot',
            branch: null,
            hostId: 'local'
          }
        ],
        truncated: false
      }
    }
  })

  let cleanup: (() => void) | null = null
  const worker = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        cleanup = createWorkerRuntime(orca, {
          cli: realAdapter,
          pollIntervalMs: 60000,
          fsExistsFn: (target) =>
            target.replace(/\\/g, '/').startsWith('D:/remounted/ops-bot') &&
            (target.endsWith('bot.json') || target.endsWith('SOUL.md')),
          copyToClipboard: async (text) => {
            copiedPayloads.push(text)
            return { copied: true }
          },
          httpPostJson: async (_url, _headers, body) => {
            if (failTranslation) {
              return { status: 502, text: 'Bad Gateway' }
            }
            const parsed = JSON.parse(body)
            return {
              status: 200,
              text: JSON.stringify({
                choices: [{ message: { content: `[PURE-EN] ${parsed.messages[0].content}` } }]
              })
            }
          }
        })
      },
      deactivate() {
        if (cleanup) cleanup()
      }
    },
    { host }
  )

  const state = await worker.request('bilingual.getState')
  const byId = new Map(state.sessions.map((s) => [s.orcaSessionId, s]))
  assert.equal(byId.get('sess-git-agent')?.isBot, undefined)
  assert.equal(byId.get('sess-folder-agent')?.isBot, undefined)
  assert.equal(byId.get('sess-bot-home')?.isBot, true)
  assert.equal(byId.get('sess-bot-home')?.botName, 'triage-bot')
  assert.equal(byId.get('sess-bot-secondary')?.isBot, true, 'Secondary Bot chat must be marked isBot!')
  assert.equal(byId.get('sess-bot-remounted')?.isBot, true, 'Remounted Bot folder must be marked isBot!')
  assert.equal(byId.get('sess-bot-remounted')?.botName, 'ops-bot')

  // 1. Normal Git & plain folder Agent sessions send directly via `orchestration send` without `--type`
  const gitSend = await worker.request('bilingual.send', {
    sessionId: 'sess-git-agent',
    sourceText: '修复虚构模块的类型推断'
  })
  assert.equal(gitSend.mode ?? 'sent', 'sent')
  assert.equal(gitSend.conversation?.messages.length, 1)

  const folderSend = await worker.request('bilingual.send', {
    sessionId: 'sess-folder-agent',
    sourceText: '整理虚构笔记目录结构'
  })
  assert.equal(folderSend.mode ?? 'sent', 'sent')
  assert.equal(capturedSendArgvs.length, 2)
  assert.equal(capturedSendArgvs[0].includes('--type'), false)
  assert.equal(capturedSendArgvs[1].includes('--type'), false)

  // 2. Bot Home Chat, secondary Bot chat, and remounted Bot chat NEVER call `orchestration send` (no status/question/handoff downgrade!)
  //    and NEVER write fake sent history, while translating & copying pure English!
  for (const botSid of ['sess-bot-home', 'sess-bot-secondary', 'sess-bot-remounted']) {
    const res = await worker.request('bilingual.send', {
      sessionId: botSid,
      sourceText: `发往 ${botSid} 的虚构中文消息`
    })
    assert.equal(res.mode, 'bot_handoff')
    assert.equal(res.message, undefined)
    assert.equal(res.conversation, null)
    assert.equal(res.botHandoff?.reason, 'proactive_bot_session')
    assert.equal(res.botHandoff?.copied, true)
    assert.equal(res.botHandoff?.englishText, `[PURE-EN] 发往 ${botSid} 的虚构中文消息`)
  }
  assert.equal(capturedSendArgvs.length, 2, 'Bot sends must NOT invoke orchestration send!')
  assert.equal(copiedPayloads.length, 3)

  const afterBotSnap = await worker.request('bilingual.getState')
  assert.equal(afterBotSnap.conversations['sess-bot-home'], undefined, 'Must NOT write fake history!')
  assert.equal(afterBotSnap.conversations['sess-bot-secondary'], undefined)
  assert.equal(afterBotSnap.conversations['sess-bot-remounted'], undefined)

  // 3. Source-language leakage prevention: if translation fails on Bot session, neither CLI nor clipboard receives raw Chinese!
  failTranslation = true
  await assert.rejects(() =>
    worker.request('bilingual.send', {
      sessionId: 'sess-bot-home',
      sourceText: '绝不能泄露到剪贴板或模型的中文原文'
    })
  )
  assert.equal(capturedSendArgvs.length, 2)
  assert.equal(copiedPayloads.length, 3, 'Failed translation must NOT copy source text to clipboard!')

  await worker.deactivate()
})

test('handles unknown target rejected with bot_request_type without re-translating or retrying, preserves non-bot errors, and auto-back-translates Bot replies', async () => {
  let sendAttempts = 0
  let translationCalls = 0
  const copiedTexts: string[] = []
  let unknownBotState = 'waiting'
  let unknownBotUpdatedAt = 1795810000000
  let unknownBotEntries: ReadChatEntry[] = [
    { kind: 'message', role: 'user', text: 'Earlier owner prompt' },
    { kind: 'message', role: 'assistant', text: 'Earlier pre-handoff bot answer.' }
  ]

const synthUnknownBotUuid = '33333333-3333-4333-8333-333333333333'
  const fakeCli = makeFakeCli({
    async listSessions() {
      return [
        {
          orcaSessionId: synthUnknownBotUuid,
          environment: 'remote-box',
          kind: 'chat',
          agent: 'claude',
          state: unknownBotState,
          workspace: 'mystery-bot',
          worktreeId: null, // Simulate missing workspace path/id metadata before first send
          title: 'Remote Mystery Chat',
          updatedAt: unknownBotUpdatedAt,
          isFocusedWorkspace: true
        },
        {
          orcaSessionId: 'paused-or-dead-sid',
          environment: 'local',
          kind: 'chat',
          agent: 'claude',
          state: 'waiting',
          workspace: 'broken-ws',
          worktreeId: 'git:broken-ws',
          title: 'Broken Session',
          updatedAt: 1795809000000,
          isFocusedWorkspace: false
        }
      ]
    },
    async readSession(sid) {
      return {
        orcaSessionId: sid,
        kind: 'chat',
        agent: 'claude',
        state: unknownBotState,
        entries: sid === synthUnknownBotUuid ? unknownBotEntries : []
      }
    },
    async sendToChat({ sessionId }) {
      sendAttempts += 1
      if (sessionId === synthUnknownBotUuid) {
        throw new OrcaCliError(
          'A bot takes --type status (information: no job, nothing comes back), --type question (it answers you) or --type handoff (it takes over the job), so send it again as one of those.',
          'bot_request_type'
        )
      }
      throw new OrcaCliError('No Orca agent session paused-or-dead-sid exists on this host.', 'unknown_session')
    }
  })

  const host = mockHost({
    secrets: { dashscopeApiKey: 'sk-unknown-bot-key-9999' }
  })

  let cleanup: (() => void) | null = null
  const worker = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        cleanup = createWorkerRuntime(orca, {
          cli: fakeCli,
          pollIntervalMs: 60000,
          copyToClipboard: async (text) => {
            copiedTexts.push(text)
            return { copied: true }
          },
          httpPostJson: async (_url, _headers, body) => {
            translationCalls += 1
            const req = JSON.parse(body)
            const target = req.translation_options.target_lang
            const content: string = req.messages[0].content
            return {
              status: 200,
              text: JSON.stringify({
                choices: [
                  {
                    message: {
                      content: target === 'English' ? `[EN-BOT] ${content}` : `【中文回译】${content}`
                    }
                  }
                ]
              })
            }
          }
        })
      },
      deactivate() {
        if (cleanup) cleanup()
      }
    },
    { host }
  )

  // 1. First send to unknown Bot session hits `bot_request_type` -> translates ONCE, attempts send ONCE,
  //    converts cleanly to `bot_handoff`, caches session as `isBot: true`, and writes ZERO fake history!
  const firstHandoff = await worker.request('bilingual.send', {
    sessionId: synthUnknownBotUuid,
    sourceText: '第一次向未知 Bot 发送虚构问题'
  })
  assert.equal(firstHandoff.mode, 'bot_handoff')
  assert.equal(firstHandoff.botHandoff?.reason, 'host_bot_request_type')
  assert.equal(firstHandoff.botHandoff?.englishText, '[EN-BOT] 第一次向未知 Bot 发送虚构问题')
  assert.equal(translationCalls, 1, 'Must NOT duplicate translation when host rejects with bot_request_type!')
  assert.equal(sendAttempts, 1, 'Must NOT retry sendToChat on bot_request_type!')
  assert.equal(copiedTexts.length, 1)
  assert.equal(
    firstHandoff.sessions.find((s) => s.orcaSessionId === synthUnknownBotUuid)?.isBot,
    true,
    'Session must be dynamically marked isBot after host bot_request_type refusal!'
  )

  // 2. Second attempt (`多次尝试`) + `copyText` on the same session skips `sendToChat` completely!
  const secondHandoff = await worker.request('bilingual.send', {
    sessionId: synthUnknownBotUuid,
    sourceText: '第二次修改后的虚构问题'
  })
  assert.equal(secondHandoff.mode, 'bot_handoff')
  assert.equal(secondHandoff.botHandoff?.reason, 'proactive_bot_session')
  assert.equal(sendAttempts, 1, 'Subsequent attempts must NOT call sendToChat again!')
  assert.equal(translationCalls, 2)
  assert.equal(copiedTexts.length, 2)

  const recopy = await worker.request('bilingual.copyText', {
    sessionId: synthUnknownBotUuid,
    text: 'truncated-wire-fallback'
  })
  assert.equal(recopy.copied, true)
  assert.equal(copiedTexts[2], '[EN-BOT] 第二次修改后的虚构问题', 'copyText must copy lossless cached English!')
  assert.equal(translationCalls, 2, 'copyText must NOT re-translate!')

  // 3. Other non-`bot_request_type` errors MUST be preserved and rejected as errors!
  await assert.rejects(
    () =>
      worker.request('bilingual.send', {
        sessionId: 'paused-or-dead-sid',
        sourceText: '测试非 Bot 错误保留'
      }),
    (err: unknown) => String(err).includes('No Orca agent session paused-or-dead-sid exists')
  )

  // 4. Before user pastes into native Bot input, background sync must NOT falsely back-translate old pre-handoff reply!
  const prePasteSync = await worker.request('bilingual.syncSession', {
    sessionId: synthUnknownBotUuid
  })
  assert.equal(prePasteSync.syncedCount, 0, 'Pre-handoff reply must not be treated as a new reply!')
  assert.equal(prePasteSync.conversation, null)

  // 5. User pastes into native Bot input -> Bot goes `working` -> finishes with English reply -> auto back-translated!
  unknownBotState = 'working'
  unknownBotUpdatedAt = 1795810050000
  unknownBotEntries = [
    ...unknownBotEntries,
    { kind: 'message', role: 'user', text: '[EN-BOT] 第二次修改后的虚构问题' }
  ]
  await worker.emit('agent.status.changed', {
    workspaceId: null,
    paneKey: `structured-agent-session-${synthUnknownBotUuid}`,
    state: 'working',
    receivedAt: Date.now()
  })

  unknownBotState = 'waiting'
  unknownBotUpdatedAt = 1795810090000
  unknownBotEntries = [
    ...unknownBotEntries,
    { kind: 'message', role: 'assistant', text: 'Synthetic English answer from the Bot.' }
  ]
  await worker.emit('agent.status.changed', {
    workspaceId: null,
    paneKey: `structured-agent-session-${synthUnknownBotUuid}`,
    state: 'waiting',
    receivedAt: Date.now()
  })

  const postReplyState = await worker.request('bilingual.getState')
  const syncedBotConv = postReplyState.conversations[synthUnknownBotUuid]
  assert.ok(syncedBotConv, 'Bot reply after native paste must be automatically back-translated and stored!')
  assert.equal(syncedBotConv.messages.length, 1)
  assert.equal(syncedBotConv.messages[0].role, 'assistant')
  assert.equal(
    syncedBotConv.messages[0].sourceText,
    '【中文回译】Synthetic English answer from the Bot.'
  )

  await worker.deactivate()
})

test('reproduces 32aabff2 concurrent send/status race, self-heals legacy pendingNewUserTurn/preSendTokens deadlocks, and idempotently backfills missed replies while skipping streaming tail', async () => {
  const sidRace = 'synth-32aabff2-race'
  const sidStuck = 'synth-32aabff2-stuck'

  let raceState: 'working' | 'waiting' | 'done' = 'waiting'
  let raceEntries: Array<{ kind: string; role: string; text: string }> = [
    { kind: 'message', role: 'user', text: 'Initial synthetic prompt.' },
    { kind: 'message', role: 'assistant', text: 'Initial synthetic answer.' }
  ]

  let stuckState: 'working' | 'waiting' | 'done' = 'waiting'
  let stuckEntries: Array<{ kind: string; role: string; text: string }> = [
    { kind: 'message', role: 'user', text: 'Turn 1 synthetic question.' },
    { kind: 'message', role: 'assistant', text: 'Turn 1 synthetic reply.' },
    { kind: 'message', role: 'user', text: 'Turn 2 synthetic question.' },
    { kind: 'message', role: 'assistant', text: 'Turn 2 missed reply A.' },
    { kind: 'message', role: 'user', text: 'Turn 3 synthetic question.' },
    { kind: 'message', role: 'assistant', text: 'Turn 3 missed reply B.' }
  ]

  let readDelayRaceMs = 0
  const backTranslateCounts: Record<string, number> = {}
  const storageBacking: Record<string, unknown> = {
    bilingualConversationsV1: {
      [sidStuck]: {
        sessionId: sidStuck,
        environment: 'local',
        title: 'Stuck Legacy Session',
        agent: 'claude',
        workspace: 'synth-ws',
        kind: 'chat',
        updatedAt: 1795820000000,
        syncedAssistantCount: 1,
        lastAssistantSignature: 'legacy-sig',
        // Legacy v0.1.1 deadlock fields that previously froze auto-sync forever
        syncCursor: {
          windowTokens: [
            `u:${createHash('sha1').update('Turn 1 synthetic question.').digest('hex').slice(0, 16)}`,
            `a:${createHash('sha1').update('Turn 1 synthetic reply.').digest('hex').slice(0, 16)}`
          ],
          pendingNewUserTurn: true,
          preSendTokens: [
            `u:${createHash('sha1').update('Turn 1 synthetic question.').digest('hex').slice(0, 16)}`,
            `a:${createHash('sha1').update('Turn 1 synthetic reply.').digest('hex').slice(0, 16)}`
          ]
        },
        messages: [
          {
            id: 'u_stuck_1',
            role: 'user',
            sourceText: '第一轮虚构问题',
            englishText: 'Turn 1 synthetic question.',
            createdAt: 1795820000000
          },
          {
            id: 'a_stuck_1',
            role: 'assistant',
            sourceText: '【中文回译】Turn 1 synthetic reply.',
            englishText: 'Turn 1 synthetic reply.',
            createdAt: 1795820001000
          }
        ]
      }
    }
  }

  const fakeCli: OrcaCliAdapter = {
    async listSessions() {
      return [
        {
          orcaSessionId: sidRace,
          environment: 'local',
          kind: 'chat',
          agent: 'claude',
          workspace: 'synth-ws',
          workspaceId: 'wt-synth',
          title: 'Race Session',
          state: raceState,
          unread: false,
          updatedAt: Date.now()
        },
        {
          orcaSessionId: sidStuck,
          environment: 'local',
          kind: 'chat',
          agent: 'claude',
          workspace: 'synth-ws',
          workspaceId: 'wt-synth',
          title: 'Stuck Legacy Session',
          state: stuckState,
          unread: false,
          updatedAt: Date.now()
        }
      ]
    },
    async readSession(sessionId) {
      if (sessionId === sidRace) {
        if (readDelayRaceMs > 0) {
          await new Promise((r) => setTimeout(r, readDelayRaceMs))
        }
        return {
          orcaSessionId: sidRace,
          environment: 'local',
          kind: 'chat',
          state: raceState,
          entries: raceEntries.map((e) => ({ ...e }))
        }
      }
      return {
        orcaSessionId: sidStuck,
        environment: 'local',
        kind: 'chat',
        state: stuckState,
        entries: stuckEntries.map((e) => ({ ...e }))
      }
    },
    async sendToChat(sessionId, message) {
      if (sessionId === sidRace) {
        raceState = 'working'
        raceEntries = [...raceEntries, { kind: 'message', role: 'user', text: message }]
      }
      return { ok: true, orcaSessionId: sessionId }
    },
    async startNewSession() {
      throw new Error('not used')
    },
    async getActiveWorktreeInfo() {
      return { workspaceId: 'wt-synth', name: 'synth-ws', path: '/tmp/synth-ws' }
    }
  }

  const fakePost: HttpPostJsonFn = async (_url, _headers, body) => {
    const parsed = JSON.parse(body) as {
      messages: Array<{ content: string }>
      translation_options?: { target_lang?: string }
    }
    const text = parsed.messages[0]?.content ?? ''
    if (parsed.translation_options?.target_lang === 'English') {
      return {
        status: 200,
        text: JSON.stringify({ choices: [{ message: { content: `[EN] ${text}` } }] })
      }
    }
    backTranslateCounts[text] = (backTranslateCounts[text] ?? 0) + 1
    return {
      status: 200,
      text: JSON.stringify({ choices: [{ message: { content: `【中文回译】${text}` } }] })
    }
  }

  const host = mockHost({
    storage: storageBacking,
    secrets: { dashscopeApiKey: 'test-key-32aabff2' }
  })
  const worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) =>
        createWorkerRuntime(orca, {
          cli: fakeCli,
          httpPostJson: fakePost,
          pollIntervalMs: 5000,
          draftCacheFilePath: null
        })
    },
    { host }
  )

  // 1. Self-heal legacy stuck session: auto sync translates BOTH missed replies and strips legacy deadlock fields!
  const healed = await worker.request('bilingual.syncSession', { sessionId: sidStuck })
  assert.equal(healed.syncedCount, 2, 'Auto sync must self-heal stuck session and translate BOTH missed replies!')
  assert.ok(
    healed.conversation?.messages.some((m) => m.englishText === 'Turn 2 missed reply A.'),
    'Must translate missed reply A (not just the last reply)!'
  )
  assert.ok(
    healed.conversation?.messages.some((m) => m.englishText === 'Turn 3 missed reply B.'),
    'Must translate missed reply B!'
  )
  assert.equal(healed.conversation?.syncCursor?.pendingNewUserTurn, undefined, 'Must strip legacy pendingNewUserTurn!')
  assert.equal(healed.conversation?.syncCursor?.preSendTokens, undefined, 'Must strip legacy preSendTokens!')

  // 2. Reproduce 32aabff2 concurrent sync/status race: while pass 1 is in flight (before reply arrives),
  // reply arrives and `agent.status.changed` fires -> coalesced rerun MUST catch it instead of early-returning!
  await worker.request('bilingual.send', {
    sessionId: sidRace,
    sourceText: '并发时序测试问题'
  })
  readDelayRaceMs = 30
  const inFlightSync = worker.request('bilingual.syncSession', { sessionId: sidRace })
  await new Promise((r) => setTimeout(r, 8))
  // Reply completes while pass 1 is still awaiting `readSession`
  readDelayRaceMs = 0
  raceState = 'done'
  raceEntries = [
    ...raceEntries,
    { kind: 'message', role: 'assistant', text: 'Concurrent race answer 1.' }
  ]
  await worker.emit('agent.status.changed', {
    workspaceId: 'wt-synth',
    paneKey: `structured-agent-session-${sidRace}`,
    state: 'done',
    receivedAt: Date.now()
  })
  await inFlightSync

  const raceSnap = await worker.request('bilingual.getState')
  assert.ok(
    raceSnap.conversations[sidRace]?.messages.some((m) => m.englishText === 'Concurrent race answer 1.'),
    'Coalesced follow-up sync must catch reply that arrived during an in-flight sync pass!'
  )

  // 3. Explicit backfill (`mode: 'backfill'`): idempotent, catches missed completed replies, and skips streaming tail!
  stuckState = 'working'
  stuckEntries = [
    ...stuckEntries,
    { kind: 'message', role: 'user', text: 'Turn 4 synthetic question.' },
    { kind: 'message', role: 'assistant', text: 'Turn 4 completed reply.' },
    { kind: 'message', role: 'user', text: 'Turn 5 synthetic question.' },
    { kind: 'message', role: 'assistant', text: 'Turn 5 partial streaming reply...' }
  ]
  const backfill1 = await worker.request('bilingual.syncSession', {
    sessionId: sidStuck,
    mode: 'backfill'
  })
  assert.equal(backfill1.syncedCount, 1, 'Backfill must translate completed Turn 4 reply and skip streaming Turn 5 tail!')
  assert.equal(backfill1.skippedStreamingTail, true, 'Must report skippedStreamingTail when trailing assistant reply is streaming!')
  assert.equal(backTranslateCounts['Turn 4 completed reply.'], 1)
  assert.equal(backTranslateCounts['Turn 5 partial streaming reply...'], undefined)

  // Running backfill again while still streaming must be idempotent (0 new translations)
  const backfill2 = await worker.request('bilingual.syncSession', {
    sessionId: sidStuck,
    mode: 'backfill'
  })
  assert.equal(backfill2.syncedCount, 0, 'Repeated backfill must be idempotent!')
  assert.equal(backTranslateCounts['Turn 4 completed reply.'], 1)

  // Once streaming finishes, backfill translates Turn 5 exactly once
  stuckState = 'done'
  const backfill3 = await worker.request('bilingual.syncSession', {
    sessionId: sidStuck,
    mode: 'backfill'
  })
  assert.equal(backfill3.syncedCount, 1)
  assert.equal(backfill3.skippedStreamingTail, undefined)
  assert.equal(backTranslateCounts['Turn 5 partial streaming reply...'], 1)

  await worker.deactivate()
})

test('persists drafts to temporary cache file via bilingual.saveDrafts and hydrates them on restart', async () => {
  const draftFile = path.join(
    os.tmpdir(),
    `orca-bilingual-draft-test-${Date.now()}-${Math.random().toString(16).slice(2)}.json`
  )
  const storageBacking: Record<string, unknown> = {
    'bilingual.config.v1': {
      sourceLanguage: 'zh',
      apiKey: 'test-key-draft',
      autoSend: true
    }
  }
  const fakeCli: OrcaCliAdapter = {
    async listSessions() {
      return []
    },
    async readSession() {
      return { orcaSessionId: 's1', environment: 'local', kind: 'chat', state: 'waiting', entries: [] }
    },
    async sendToSession() {
      return { ok: true, orcaSessionId: 's1' }
    },
    async startNewSession() {
      return { ok: true, orcaSessionId: 's1' }
    },
    async getActiveWorktreeInfo() {
      return null
    }
  }

  try {
    const worker1 = await mountWorker(
      {
        default: (orca: OrcaWorkerApi) =>
          createWorkerRuntime(orca, {
            cli: fakeCli,
            pollIntervalMs: 60_000,
            draftCacheFilePath: draftFile
          })
      },
      { host: mockHost({ storage: storageBacking }) }
    )

    const saveRes = await worker1.request('bilingual.saveDrafts', {
      updates: {
        'sess-draft-a': '草稿 A 内容',
        'sess-draft-b': '草稿 B 内容'
      }
    })
    assert.equal(saveRes.ok, true)
    assert.equal(saveRes.savedCount, 2)
    assert.ok(fs.existsSync(draftFile), 'Temporary draft cache file must be written on disk!')

    // Clear one draft and verify update
    await worker1.request('bilingual.saveDrafts', {
      updates: { 'sess-draft-b': '' }
    })
    await worker1.deactivate()

    // Restart worker and verify hydration via `bilingual.getState`
    const worker2 = await mountWorker(
      {
        default: (orca: OrcaWorkerApi) =>
          createWorkerRuntime(orca, {
            cli: fakeCli,
            pollIntervalMs: 60_000,
            draftCacheFilePath: draftFile
          })
      },
      { host: mockHost({ storage: storageBacking }) }
    )
    const snap = await worker2.request('bilingual.getState')
    assert.deepEqual(snap.drafts, { 'sess-draft-a': '草稿 A 内容' })
    await worker2.deactivate()
  } finally {
    try {
      fs.unlinkSync(draftFile)
    } catch {
      // ignore cleanup
    }
  }
})



test('translates a settled final reply while background tasks keep the session `working`, and replaces it in place if the agent extends it', async () => {
  const sid = 'synth-background-tasks'
  let state: 'working' | 'done' = 'working'
  let entries: Array<{ kind: string; role?: string; text?: string; name?: string; state?: string }> = [
    { kind: 'message', role: 'user', text: 'Start a long build in the background.' },
    { kind: 'tool', name: 'Bash', state: 'completed' },
    { kind: 'message', role: 'assistant', text: 'Build started in the background.' }
  ]
  const backTranslateCounts: Record<string, number> = {}

  const fakeCli = makeFakeCli({
    async listSessions() {
      return [
        {
          orcaSessionId: sid,
          environment: 'local',
          kind: 'chat',
          agent: 'claude',
          workspace: 'synth-ws',
          workspaceId: 'wt-synth',
          title: 'Background Session',
          state,
          unread: false,
          updatedAt: Date.now()
        }
      ]
    },
    async readSession(sessionId) {
      return {
        orcaSessionId: sessionId,
        kind: 'chat',
        agent: 'claude',
        state,
        entries: entries.map((e) => ({ ...e }))
      }
    }
  })

  const fakePost: HttpPostJsonFn = async (_url, _headers, body) => {
    const parsed = JSON.parse(body) as { messages: Array<{ content: string }> }
    const text = parsed.messages[0]?.content ?? ''
    backTranslateCounts[text] = (backTranslateCounts[text] ?? 0) + 1
    return {
      status: 200,
      text: JSON.stringify({ choices: [{ message: { content: `【中文回译】${text}` } }] })
    }
  }

  const host = mockHost({ secrets: { dashscopeApiKey: 'test-key-bg' } })
  const worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) =>
        createWorkerRuntime(orca, {
          cli: fakeCli,
          httpPostJson: fakePost,
          pollIntervalMs: 60_000,
          tailSettleMs: 40,
          draftCacheFilePath: null
        })
    },
    { host }
  )
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const assistants = (conv: ConversationRecord | null | undefined) =>
    (conv?.messages ?? []).filter((m) => m.role === 'assistant')

  // 1. First sighting under `working`: may still be streaming, so it is held back.
  const first = await worker.request('bilingual.syncSession', { sessionId: sid })
  assert.equal(first.syncedCount, 0)
  assert.equal(first.skippedStreamingTail, true)

  // 2. Unchanged after the settle window while background tasks still run: translate it now.
  await wait(60)
  const settled = await worker.request('bilingual.syncSession', { sessionId: sid })
  assert.equal(settled.syncedCount, 1, 'Settled final reply must not wait for background tasks to finish!')
  assert.equal(settled.skippedStreamingTail, undefined)
  assert.equal(settled.sessionState, 'working')
  assert.equal(backTranslateCounts['Build started in the background.'], 1)

  // 3. Repeated polls while still `working` stay idempotent.
  await wait(60)
  const again = await worker.request('bilingual.syncSession', { sessionId: sid })
  assert.equal(again.syncedCount, 0)
  assert.equal(backTranslateCounts['Build started in the background.'], 1)

  // 4. A tail that keeps changing (genuine streaming) never settles.
  entries[entries.length - 1] = { kind: 'message', role: 'assistant', text: 'Build started in the background. Watching' }
  await worker.request('bilingual.syncSession', { sessionId: sid })
  await wait(60)
  entries[entries.length - 1] = {
    kind: 'message',
    role: 'assistant',
    text: 'Build started in the background. Watching the logs now.'
  }
  const streaming = await worker.request('bilingual.syncSession', { sessionId: sid })
  assert.equal(streaming.syncedCount, 0, 'A changing tail must not be translated early!')
  assert.equal(backTranslateCounts['Build started in the background. Watching'], undefined)

  // 5. Once the extended tail settles, it replaces the earlier translation instead of duplicating it.
  await wait(60)
  const extended = await worker.request('bilingual.syncSession', { sessionId: sid })
  assert.equal(extended.syncedCount, 1)
  const extendedAssistants = assistants(extended.conversation)
  assert.equal(extendedAssistants.length, 1, 'Extended tail must replace the early translation in place!')
  assert.equal(extendedAssistants[0].englishText, 'Build started in the background. Watching the logs now.')

  // 6. Background task completes and the agent posts a follow-up: translated as a new reply.
  state = 'done'
  entries = [...entries, { kind: 'message', role: 'assistant', text: 'The background build finished successfully.' }]
  const finished = await worker.request('bilingual.syncSession', { sessionId: sid })
  assert.equal(finished.syncedCount, 1)
  const finalAssistants = assistants(finished.conversation)
  assert.deepEqual(
    finalAssistants.map((m) => m.englishText),
    [
      'Build started in the background. Watching the logs now.',
      'The background build finished successfully.'
    ]
  )

  await worker.deactivate()
})

test('a hung agent read never blocks event handlers, panel requests, or stacks up polls (freeze regression)', async () => {
  const sidHung = '55555555-5555-4555-8555-555555555555'
  const sidOk = '66666666-6666-4666-8666-666666666666'
  let hungReads = 0
  let listCalls = 0
  const fakeCli = makeFakeCli({
    async listSessions() {
      listCalls++
      return [
        {
          orcaSessionId: sidHung,
          environment: 'local',
          kind: 'chat',
          agent: 'claude',
          workspace: 'ws',
          worktreeId: 'wt',
          title: 'Hung Session',
          state: 'working',
          updatedAt: 1795000000000,
          isFocusedWorkspace: true
        },
        {
          orcaSessionId: sidOk,
          environment: 'local',
          kind: 'chat',
          agent: 'claude',
          workspace: 'ws',
          worktreeId: 'wt',
          title: 'Healthy Session',
          state: 'done',
          updatedAt: 1795000000000,
          isFocusedWorkspace: true
        }
      ]
    },
    async readSession(sessionId) {
      if (sessionId === sidHung) {
        hungReads++
        return new Promise(() => undefined)
      }
      return {
        orcaSessionId: sessionId,
        kind: 'chat',
        agent: 'claude',
        state: 'done',
        entries: [
          { kind: 'message', role: 'user', text: 'Question for the healthy session.' },
          { kind: 'message', role: 'assistant', text: 'Healthy answer.' }
        ]
      }
    }
  })
  const fakePost: HttpPostJsonFn = async (_url, _headers, body) => {
    const text = (JSON.parse(body) as { messages: Array<{ content: string }> }).messages[0]?.content ?? ''
    return { status: 200, text: JSON.stringify({ choices: [{ message: { content: `【译】${text}` } }] }) }
  }
  const worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) =>
        createWorkerRuntime(orca, {
          cli: fakeCli,
          httpPostJson: fakePost,
          pollIntervalMs: 20,
          eventHandlerBudgetMs: 50,
          draftCacheFilePath: null
        })
    },
    { host: mockHost({ secrets: { dashscopeApiKey: 'test-key-hung' } }) }
  )

  // The hung session starts being watched; its first sync blocks forever inside `agent read`.
  const t0 = Date.now()
  await worker.emit('agent.status.changed', {
    workspaceId: 'wt',
    paneKey: `structured-agent-session-${sidHung}:tab`,
    state: 'working',
    receivedAt: Date.now()
  })
  await new Promise((r) => setTimeout(r, 200))

  // Many poll ticks later there is still exactly one read in flight: ticks skip busy sessions.
  assert.equal(hungReads, 1, 'Poll ticks must not stack reads behind a hung sync')

  // A status event for the hung session returns within its budget even though its sync can never finish.
  const t1 = Date.now()
  await worker.emit('agent.status.changed', {
    workspaceId: 'wt',
    paneKey: `structured-agent-session-${sidHung}:tab`,
    state: 'done',
    receivedAt: Date.now()
  })
  assert.ok(Date.now() - t1 < 1000, `Event handler took ${Date.now() - t1} ms with a hung sync`)

  // Panel requests are answered from memory and other sessions keep syncing normally.
  const t2 = Date.now()
  const snap = await worker.request('bilingual.getState')
  assert.ok(Date.now() - t2 < 1000, 'getState must not wait on a hung sync')
  assert.ok(snap.sessions.some((s) => s.orcaSessionId === sidHung))
  const ok = await worker.request('bilingual.syncSession', { sessionId: sidOk })
  assert.equal(ok.syncedCount, 1, 'A hung session must not block syncing another session')
  assert.ok(Date.now() - t0 < 5000)
  assert.ok(listCalls > 0)

  await worker.deactivate()
})

test('switches to the local model by Base URL alone, without saving a model the manifest enum rejects', async () => {
  const manifest = fs.readFileSync(path.resolve('orca-plugin.json'), 'utf8')
  const host = mockHost({ settings: { model: 'qwen-mt-plus' } })
  const sent: { url: string; model: string; hasAuth: boolean }[] = []
  let cleanup: (() => void) | null = null
  const worker = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        cleanup = createWorkerRuntime(orca, {
          cli: makeFakeCli(),
          httpPostJson: async (url, headers, body) => {
            const parsed = JSON.parse(body)
            sent.push({ url, model: parsed.model, hasAuth: 'Authorization' in headers })
            return { status: 200, text: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }) }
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

  // What the panel sends when the user picks the local model.
  const local = await worker.request('bilingual.saveConfig', {
    model: LOCAL_HY_MT_MODEL,
    baseUrl: LOCAL_HY_MT_BASE_URL
  })
  assert.equal(local.config.model, LOCAL_HY_MT_MODEL)
  assert.equal(local.config.baseUrl, LOCAL_HY_MT_BASE_URL)
  assert.equal(local.config.apiKeyRequired, false)
  const saved = JSON.stringify(host.callsOf('settings.set'))
  assert.ok(manifest.includes('qwen-mt-plus') && !saved.includes(`"${LOCAL_HY_MT_MODEL}"`))

  await worker.request('bilingual.testApi')
  assert.deepEqual(sent, [
    { url: `${LOCAL_HY_MT_BASE_URL}/chat/completions`, model: LOCAL_HY_MT_MODEL, hasAuth: false }
  ])

  // Back to the cloud: the chosen cloud model applies again.
  const cloud = await worker.request('bilingual.saveConfig', { model: 'qwen-mt-flash', baseUrl: DEFAULT_BASE_URL })
  assert.equal(cloud.config.model, 'qwen-mt-flash')
  assert.equal(cloud.config.apiKeyRequired, true)

  await worker.deactivate()
})
