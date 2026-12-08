// Component panel tests verifying auto-follow, per-session draft isolation, non-hijacking send on
// session switch, paged loading of oversized histories, polling timeout feedback, and secret clear UI.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { stripUndefined, type ConversationRecord, type FullStateSnapshot } from './protocol'

test('auto-follows focused tab, sends native input, and switches tabs without refusals', async () => {
  const conversations: Record<string, ConversationRecord> = {}
  let sentPayload: { sessionId: string; sourceText: string } | null = null

  const snapshot: FullStateSnapshot = {
    sessions: [
      {
        orcaSessionId: 'sess-codex-handoff',
        environment: 'local',
        kind: 'chat',
        agent: 'codex',
        state: 'waiting',
        workspace: '~',
        worktreeId: 'wt-home',
        title: 'Continue work from prior session',
        updatedAt: 1795767050000,
        isFocusedWorkspace: true
      }
    ],
    conversations,
    conversationSummaries: [],
    activeSessionIds: [],
    focusedWorkspaceKey: 'wt-home',
    focusedWorkspaceName: '~',
    focusedSessionId: 'sess-codex-handoff',
    config: {
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen-mt-flash',
      sourceLang: 'Chinese',
      defaultAgent: 'claude',
      csvKeyPath: '',
      translateOrchestrationHook: true,
      hasApiKey: true,
      maskedApiKey: 'sk-ws-de...9999',
      keySource: 'keyring',
      secretsProtection: 'os-keyring'
    }
  }

  const host = mockHost({
    requests: {
      'bilingual.getState': () => snapshot,
      'bilingual.syncSession': () => ({
        syncedCount: 0,
        sessionState: 'waiting',
        conversation: null
      }),
      'bilingual.refreshSessions': () => ({
        sessions: snapshot.sessions,
        focusedWorkspaceKey: 'wt-home',
        focusedWorkspaceName: '~',
        focusedSessionId: 'sess-codex-handoff',
        syncedNewReplies: 0
      }),
      'bilingual.send': (input) => {
        sentPayload = { sessionId: input.sessionId, sourceText: input.sourceText }
        const msg = {
          id: 'usr_test_1',
          role: 'user' as const,
          sourceText: input.sourceText,
          englishText: 'Please optimize query performance.',
          createdAt: 1795767100000
        }
        const conv: ConversationRecord = {
          sessionId: input.sessionId,
          environment: 'local',
          title: 'Continue work from prior session',
          agent: 'codex',
          workspace: '~',
          kind: 'chat',
          updatedAt: 1795767100000,
          syncedAssistantCount: 0,
          lastAssistantSignature: '',
          messages: [msg],
          totalMessageCount: 1,
          windowStartIndex: 0,
          hasEarlierMessages: false
        }
        conversations[input.sessionId] = conv
        return {
          sessionId: input.sessionId,
          message: msg,
          conversation: conv,
          sessions: snapshot.sessions
        }
      }
    }
  })

  const view = await mount(panel, { host })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])

  await view.type({ label: '输入内容' }, '请优化查询性能')
  await view.press({ text: '翻译并发送' })

  assert.deepEqual(sentPayload, {
    sessionId: 'sess-codex-handoff',
    sourceText: '请优化查询性能'
  })
  assert.ok(view.find({ text: /请优化查询性能/ }))

  await view.select({ label: '双语助手视图切换' }, 'history')
  assert.ok(view.find({ text: 'Continue work from prior session' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('isolates drafts per session and never hijacks focus when switching sessions while send is in-flight', async () => {
  const sessions = [
    {
      orcaSessionId: 'sim-sess-a',
      environment: 'local',
      kind: 'chat' as const,
      agent: 'claude',
      state: 'waiting',
      workspace: 'app',
      worktreeId: 'wt-app',
      title: 'Session Alpha',
      updatedAt: 1795767050000,
      isFocusedWorkspace: true
    },
    {
      orcaSessionId: 'sim-sess-b',
      environment: 'local',
      kind: 'chat' as const,
      agent: 'codex',
      state: 'waiting',
      workspace: 'app',
      worktreeId: 'wt-app',
      title: 'Session Beta',
      updatedAt: 1795767040000,
      isFocusedWorkspace: true
    }
  ]

  const host = mockHost({
    requests: {
      'bilingual.getState': () => ({
        sessions,
        conversations: {},
        conversationSummaries: [],
        activeSessionIds: [],
        focusedWorkspaceKey: 'wt-app',
        focusedWorkspaceName: 'app',
        focusedSessionId: 'sim-sess-a',
        config: {
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          model: 'qwen-mt-flash',
          sourceLang: 'Chinese',
          defaultAgent: 'claude',
          csvKeyPath: '',
          translateOrchestrationHook: true,
          hasApiKey: true,
          maskedApiKey: 'sk-test...1111',
          keySource: 'keyring'
        }
      }),
      'bilingual.syncSession': () => ({
        syncedCount: 0,
        sessionState: 'waiting',
        conversation: null
      }),
      'bilingual.send': (input) =>
        new Promise((resolve) => {
          setTimeout(() => {
            resolve({
              sessionId: input.sessionId,
              message: {
                id: 'usr_a1',
                role: 'user',
                sourceText: input.sourceText,
                englishText: 'Alpha task',
                createdAt: 1795767100000
              },
              conversation: {
                sessionId: input.sessionId,
                environment: 'local',
                title: 'Session Alpha',
                agent: 'claude',
                workspace: 'app',
                kind: 'chat',
                updatedAt: 1795767100000,
                syncedAssistantCount: 0,
                lastAssistantSignature: '',
                messages: [
                  {
                    id: 'usr_a1',
                    role: 'user',
                    sourceText: input.sourceText,
                    englishText: 'Alpha task',
                    createdAt: 1795767100000
                  }
                ]
              },
              sessions
            })
          }, 50)
        })
    }
  })

  const view = await mount(panel, { host })

  // 1. Draft isolation across tabs before sending
  await view.type({ label: '输入内容' }, '发给会话 A 的消息')
  await view.select({ label: '全部会话切换' }, 'sim-sess-b')
  assert.equal(view.valueOf({ label: '输入内容' }), '', 'Session B must start with clean isolated draft')
  await view.type({ label: '输入内容' }, '会话 B 专属草稿')
  await view.select({ label: '全部会话切换' }, 'sim-sess-a')
  assert.equal(view.valueOf({ label: '输入内容' }), '发给会话 A 的消息', 'Session A draft must remain intact')

  // 2. Start send in Session A (resolves in 50ms) and immediately switch to Session B while send is in-flight!
  const sendPressPromise = view.press({ text: '翻译并发送' })
  await new Promise((r) => setTimeout(r, 10))
  const switchPromise = view.select({ label: '全部会话切换' }, 'sim-sess-b')
  await Promise.all([sendPressPromise, switchPromise])
  await view.settled()

  assert.equal(
    view.valueOf({ label: '全部会话切换' }),
    'sim-sess-b',
    'Completing Session A send must NOT hijack focus from Session B!'
  )
  assert.equal(view.valueOf({ label: '输入内容' }), '会话 B 专属草稿')

  // Switching back to Session A shows its sent message and an empty draft
  await view.select({ label: '全部会话切换' }, 'sim-sess-a')
  assert.equal(view.valueOf({ label: '输入内容' }), '')
  assert.ok(view.find({ text: /发给会话 A 的消息/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('pages earlier messages on oversized history, surfaces polling errors, and clears saved secret', async () => {
  let clearedSecret = false

  const host = mockHost({
    requests: {
      'bilingual.getState': () => ({
        sessions: [
          {
            orcaSessionId: 'paged-sess',
            environment: 'local',
            kind: 'chat',
            agent: 'claude',
            state: 'waiting',
            workspace: 'repo',
            worktreeId: 'wt-repo',
            title: 'Long History Chat',
            updatedAt: 1795768000000,
            isFocusedWorkspace: true
          }
        ],
        conversations: {
          'paged-sess': {
            sessionId: 'paged-sess',
            environment: 'local',
            title: 'Long History Chat',
            agent: 'claude',
            workspace: 'repo',
            kind: 'chat',
            updatedAt: 1795768000000,
            syncedAssistantCount: 1,
            lastAssistantSignature: 'sig_latest',
            totalMessageCount: 3,
            windowStartIndex: 1,
            hasEarlierMessages: true,
            messages: [
              {
                id: 'msg_2',
                role: 'user',
                sourceText: '第二页最新问题',
                englishText: 'Latest question',
                createdAt: 1795767990000
              },
              {
                id: 'msg_3',
                role: 'assistant',
                sourceText: '第二页最新回答',
                englishText: 'Latest answer',
                createdAt: 1795768000000
              }
            ]
          }
        },
        conversationSummaries: [
          {
            sessionId: 'paged-sess',
            title: 'Long History Chat',
            agent: 'claude',
            workspace: 'repo',
            kind: 'chat',
            updatedAt: 1795768000000,
            messageCount: 3,
            lastMessageRole: 'assistant',
            lastMessagePreview: '第二页最新回答'
          }
        ],
        activeSessionIds: ['paged-sess'],
        focusedWorkspaceKey: 'wt-repo',
        focusedWorkspaceName: 'repo',
        focusedSessionId: 'paged-sess',
        config: {
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          model: 'qwen-mt-flash',
          sourceLang: 'Chinese',
          defaultAgent: 'claude',
          csvKeyPath: '',
          translateOrchestrationHook: true,
          hasApiKey: true,
          maskedApiKey: 'sk-saved...8888',
          keySource: 'memory',
          secretsProtection: 'unavailable',
          secretStorageWarning: '系统加密密钥环不可用，密钥仅在内存生效'
        }
      }),
      'bilingual.getConversationPage': (input) => {
        assert.equal(input.sessionId, 'paged-sess')
        assert.equal(input.beforeIndex, 1)
        return {
          conversation: {
            sessionId: 'paged-sess',
            environment: 'local',
            title: 'Long History Chat',
            agent: 'claude',
            workspace: 'repo',
            kind: 'chat',
            updatedAt: 1795768000000,
            syncedAssistantCount: 1,
            lastAssistantSignature: 'sig_latest',
            totalMessageCount: 3,
            windowStartIndex: 0,
            hasEarlierMessages: false,
            messages: [
              {
                id: 'msg_1',
                role: 'user',
                sourceText: '最早期第一条历史记录',
                englishText: 'Earliest history item',
                createdAt: 1795767000000
              }
            ]
          }
        }
      },
      'bilingual.saveConfig': (input) => {
        if (input.clearApiKey) {
          clearedSecret = true
        }
        return {
          config: {
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            model: 'qwen-mt-flash',
            sourceLang: 'Chinese',
            defaultAgent: 'claude',
            csvKeyPath: '',
            translateOrchestrationHook: true,
            hasApiKey: !clearedSecret,
            maskedApiKey: clearedSecret ? '' : 'sk-saved...8888',
            keySource: clearedSecret ? 'none' : 'memory',
            secretsProtection: 'unavailable'
          }
        }
      }
    }
  })

  const view = await mount(panel, { host })

  // Chronological order; the latest turn is shown and older history (incl. the pager) is folded above it,
  // so the newest messages are in view on open without scrolling.
  const orderOf = (...texts: string[]) => {
    const drawn = JSON.stringify(view.tree())
    return texts.map((t) => drawn.indexOf(t))
  }
  assert.equal(
    view.find({ testId: 'older-messages' })?.props.title,
    '更早的 1 条消息',
    'Older history must be folded into a collapsed section'
  )
  assert.equal(view.find({ testId: 'older-messages' })?.props.open, false, 'Folded by default on open')
  {
    const [folder, question, answer] = orderOf('更早的 1 条消息', '第二页最新问题', '第二页最新回答')
    assert.ok(folder >= 0 && question >= 0 && answer >= 0)
    assert.ok(folder < question && question < answer, 'Folded history above, latest turn in time order')
  }
  await view.toggle({ testId: 'older-messages' })
  assert.ok(view.find({ text: /加载更早历史消息（还有 1 条）/ }))
  assert.ok(view.find({ text: /英文推理中，完成后自动回译/ }))
  assert.ok(view.find({ text: /系统加密密钥环不可用/ }))

  // Load earlier page -> prepends `msg_1` without losing `msg_2` or `msg_3`
  await view.press({ text: /加载更早历史消息/ })
  assert.ok(view.find({ text: /最早期第一条历史记录/ }))
  assert.ok(view.find({ text: /第二页最新回答/ }))
  {
    const [earliest, latest] = orderOf('最早期第一条历史记录', '第二页最新回答')
    assert.ok(earliest >= 0 && earliest < latest, 'Loaded older history stays above newer messages')
  }
  assert.equal(
    view.find({ testId: 'older-messages' })?.props.title,
    '更早的 1 条消息',
    'Count reflects loaded history once nothing is left to page'
  )
  // Worker posts terminal polling error + empty activeSessionIds -> spinner clears & error banner shows
  await view.post('bilingual.stateUpdated', {
    activeSessionIds: [],
    syncError: {
      sessionId: 'paged-sess',
      message: '自动回译连续失败 3 次，已停止后台轮询',
      retrying: false,
      attempts: 3
    }
  })
  assert.equal(view.find({ text: /英文推理中，完成后自动回译/ }), null)
  assert.ok(view.find({ text: /自动回译连续失败 3 次/ }))

  // Switch to Settings tab and clear saved secret
  await view.select({ label: '双语助手视图切换' }, 'settings')
  await view.press({ text: '清除已存密钥' })
  assert.equal(clearedSecret, true)
  assert.ok(view.find({ text: '已清除保存的 API Key' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('auto-translates background-completed Tab A on tab switch-back, visibility restore, and remount without duplicate calls or focus theft', async () => {
  const sidA = 'aaaaaaaa-1111-4111-8111-111111111111'
  const sidB = 'bbbbbbbb-2222-4222-8222-222222222222'

  let stateA = 'working'
  let entriesA = [
    { kind: 'message', role: 'user', text: 'EN: Analyze Tab A architecture' }
  ]
  const backTranslateCalls: Record<string, number> = {}
  let delaySyncAMs = 0

  const sessions = [
    {
      orcaSessionId: sidA,
      environment: 'local',
      kind: 'chat' as const,
      agent: 'claude',
      state: stateA,
      workspace: 'proj',
      worktreeId: 'wt-proj',
      title: 'Tab Alpha',
      updatedAt: 1795800100000,
      isFocusedWorkspace: true
    },
    {
      orcaSessionId: sidB,
      environment: 'local',
      kind: 'chat' as const,
      agent: 'codex',
      state: 'waiting',
      workspace: 'proj',
      worktreeId: 'wt-proj',
      title: 'Tab Beta',
      updatedAt: 1795800090000,
      isFocusedWorkspace: true
    }
  ]

  // Seed Tab A with existing Turn 1 user message (`messages.length === 1`) while Tab A is `working`!
  const conversations: Record<string, ConversationRecord> = {
    [sidA]: {
      sessionId: sidA,
      environment: 'local',
      title: 'Tab Alpha',
      agent: 'claude',
      workspace: 'proj',
      kind: 'chat',
      updatedAt: 1795800100000,
      syncCursor: {
        windowTokens: [],
        pendingNewUserTurn: true,
        preSendTokens: []
      },
      syncedAssistantCount: 0,
      lastAssistantSignature: '',
      messages: [
        {
          id: 'usr_a_1',
          role: 'user',
          sourceText: '分析标签 A 的架构',
          englishText: 'EN: Analyze Tab A architecture',
          createdAt: 1795800100000
        }
      ],
      totalMessageCount: 1,
      windowStartIndex: 0,
      hasEarlierMessages: false
    }
  }

  let focusedSid = sidA
  const syncedTextsForA = new Set<string>()

  const host = mockHost({
    requests: {
      'bilingual.getState': () => ({
        sessions: sessions.map((s) => (s.orcaSessionId === sidA ? { ...s, state: stateA } : s)),
        conversations: { ...conversations },
        conversationSummaries: Object.values(conversations).map((c) => ({
          sessionId: c.sessionId,
          title: c.title,
          agent: c.agent,
          workspace: c.workspace,
          kind: c.kind,
          updatedAt: c.updatedAt,
          messageCount: c.messages.length
        })),
        activeSessionIds: stateA === 'working' ? [sidA] : [],
        focusedWorkspaceKey: 'wt-proj',
        focusedWorkspaceName: 'proj',
        focusedSessionId: focusedSid,
        config: {
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          model: 'qwen-mt-flash',
          sourceLang: 'Chinese',
          defaultAgent: 'claude',
          csvKeyPath: '',
          translateOrchestrationHook: true,
          hasApiKey: true,
          maskedApiKey: 'sk-panel...1234',
          keySource: 'keyring'
        }
      }),
      'bilingual.syncSession': async (input) => {
        if (input.sessionId === sidA && delaySyncAMs > 0) {
          await new Promise((r) => setTimeout(r, delaySyncAMs))
        }
        if (input.sessionId !== sidA) {
          return { syncedCount: 0, sessionState: 'waiting', conversation: conversations[input.sessionId] ?? null }
        }
        let added = 0
        for (const e of entriesA) {
          if (e.role === 'assistant' && !syncedTextsForA.has(e.text)) {
            syncedTextsForA.add(e.text)
            backTranslateCalls[e.text] = (backTranslateCalls[e.text] ?? 0) + 1
            conversations[sidA] = {
              ...conversations[sidA],
              updatedAt: Date.now(),
              syncedAssistantCount: conversations[sidA].syncedAssistantCount + 1,
              messages: [
                ...conversations[sidA].messages,
                {
                  id: `asst_${conversations[sidA].messages.length}`,
                  role: 'assistant',
                  sourceText: `【中文回译】${e.text}`,
                  englishText: e.text,
                  createdAt: Date.now()
                }
              ],
              totalMessageCount: conversations[sidA].messages.length + 1
            }
            added++
          }
        }
        return {
          syncedCount: added,
          sessionState: stateA,
          conversation: conversations[sidA]
        }
      }
    }
  })

  const view = await mount(panel, { host })
  assert.equal(view.valueOf({ label: '全部会话切换' }), sidA)
  assert.ok(view.find({ text: /分析标签 A 的架构/ }))

  // 1. While Tab A is `working`, user switches to Tab B!
  await view.select({ label: '全部会话切换' }, sidB)
  assert.equal(view.valueOf({ label: '全部会话切换' }), sidB)

  // 2. Tab A finishes in the background while user is on Tab B (missed push / background completion)
  stateA = 'done'
  entriesA = [
    ...entriesA,
    { kind: 'message', role: 'assistant', text: 'Tab A background reply 1.' }
  ]

  // 3. User switches back to Tab A -> MUST auto-translate without manual sync!
  await view.select({ label: '全部会话切换' }, sidA)
  await view.settled()
  assert.ok(
    view.find({ text: /【中文回译】Tab A background reply 1\./ }),
    'Switching back to Tab A must automatically translate its completed background reply!'
  )
  assert.equal(backTranslateCalls['Tab A background reply 1.'], 1)

  // 4. Repeatedly switching A -> B -> A -> B -> A must NOT re-translate (`count === 1`) and must NOT bleed to B!
  await view.select({ label: '全部会话切换' }, sidB)
  assert.equal(view.find({ text: /Tab A background reply 1/ }), null, 'Must never bleed Tab A reply into Tab B!')
  await view.select({ label: '全部会话切换' }, sidA)
  await view.select({ label: '全部会话切换' }, sidB)
  await view.select({ label: '全部会话切换' }, sidA)
  await view.settled()
  assert.equal(backTranslateCalls['Tab A background reply 1.'], 1, 'Repeated switch-back must translate only once!')

  // 5. Panel loses visibility (`setVisible(false)`), Tab A finishes a 2nd reply, panel regains visibility (`setVisible(true)`) -> auto-translates!
  await view.setVisible(false)
  entriesA = [
    ...entriesA,
    { kind: 'message', role: 'assistant', text: 'Tab A reply while panel hidden.' }
  ]
  await view.setVisible(true)
  await view.settled()
  assert.ok(
    view.find({ text: /【中文回译】Tab A reply while panel hidden\./ }),
    'Restoring panel visibility on Tab A must auto-translate completed reply!'
  )
  assert.equal(backTranslateCalls['Tab A reply while panel hidden.'], 1)

  // 6. Slow sync on Tab A while user switches to Tab B must NOT hijack focus back to Tab A!
  delaySyncAMs = 40
  entriesA = [
    ...entriesA,
    { kind: 'message', role: 'assistant', text: 'Tab A slow reply 3.' }
  ]
  await view.select({ label: '全部会话切换' }, sidB)
  const switchToAPromise = view.select({ label: '全部会话切换' }, sidA)
  await new Promise((r) => setTimeout(r, 8))
  const quickBackToBPromise = view.select({ label: '全部会话切换' }, sidB)
  await Promise.all([switchToAPromise, quickBackToBPromise])
  await view.settled()
  assert.equal(view.valueOf({ label: '全部会话切换' }), sidB, 'Slow Tab A sync must not steal focus from Tab B!')
  delaySyncAMs = 0

  // 7. Unmount & remount panel on Tab A when a 4th reply completed while unmounted -> auto-translates on mount!
  await view.unmount()
  focusedSid = sidA
  entriesA = [
    ...entriesA,
    { kind: 'message', role: 'assistant', text: 'Tab A reply while panel unmounted.' }
  ]
  const viewRemounted = await mount(panel, { host })
  await viewRemounted.settled()
  assert.ok(
    viewRemounted.find({ text: /【中文回译】Tab A reply while panel unmounted\./ }),
    'Remounting panel on Tab A must auto-translate completed reply!'
  )
  assert.equal(backTranslateCalls['Tab A reply while panel unmounted.'], 1)

  assert.deepEqual(viewRemounted.errors, [])
  assert.deepEqual(viewRemounted.refusals, [])
  await viewRemounted.unmount()
})

test('auto-hydrates wire-truncated messages, loads >600k-char messages on demand, preserves hydration across updates, and handles >220KiB drafts without refusals', async () => {
  const sidAuto = 'cccccccc-3333-4333-8333-333333333333'
  const sidHuge = 'dddddddd-4444-4444-8444-444444444444'

  const autoFullText = `${'自动分片补全正文段落🧪'.repeat(6000)}【自动补全完整结尾标记】`
  const autoPreview = autoFullText.slice(0, 20000)

  const hugePrefix = `${'超巨型按需拉取消息前段内容🧪'.repeat(6500)}`
  const hugeSuffix = `${'超巨型按需拉取消息后段内容🚀'.repeat(6500)}【手动点击按需取回完整结尾标记】`
  let sentLargeDraftLength = 0

  const host = mockHost({
    requests: {
      'bilingual.getState': () => ({
        sessions: [
          {
            orcaSessionId: sidAuto,
            environment: 'local',
            kind: 'chat',
            agent: 'claude',
            state: 'waiting',
            workspace: 'repo',
            worktreeId: 'wt-repo',
            title: 'Auto Hydrate Tab',
            updatedAt: 1795950020000,
            isFocusedWorkspace: true
          },
          {
            orcaSessionId: sidHuge,
            environment: 'local',
            kind: 'chat',
            agent: 'codex',
            state: 'waiting',
            workspace: 'repo',
            worktreeId: 'wt-repo',
            title: 'Manual Hydrate Tab',
            updatedAt: 1795950010000,
            isFocusedWorkspace: true
          }
        ],
        conversations: {
          [sidAuto]: {
            sessionId: sidAuto,
            environment: 'local',
            title: 'Auto Hydrate Tab',
            agent: 'claude',
            workspace: 'repo',
            kind: 'chat',
            updatedAt: 1795950020000,
            syncedAssistantCount: 1,
            lastAssistantSignature: 'sig_auto',
            messages: [
              {
                id: 'msg_auto_1',
                role: 'assistant',
                sourceText: autoPreview,
                englishText: '',
                createdAt: 1795950020000,
                sourceTruncated: true,
                loadedSourceChars: autoPreview.length,
                totalSourceChars: autoFullText.length
              }
            ]
          },
          [sidHuge]: {
            sessionId: sidHuge,
            environment: 'local',
            title: 'Manual Hydrate Tab',
            agent: 'codex',
            workspace: 'repo',
            kind: 'chat',
            updatedAt: 1795950010000,
            syncedAssistantCount: 1,
            lastAssistantSignature: 'sig_huge',
            messages: [
              {
                id: 'msg_huge_1',
                role: 'assistant',
                sourceText: hugePrefix,
                englishText: '',
                createdAt: 1795950010000,
                sourceTruncated: true,
                loadedSourceChars: hugePrefix.length,
                totalSourceChars: 650_000
              }
            ]
          }
        },
        activeSessionIds: [],
        focusedWorkspaceKey: 'wt-repo',
        focusedWorkspaceName: 'repo',
        focusedSessionId: sidAuto,
        config: {
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          model: 'qwen-mt-flash',
          sourceLang: 'Chinese',
          defaultAgent: 'claude',
          csvKeyPath: '',
          translateOrchestrationHook: true,
          hasApiKey: true,
          maskedApiKey: 'sk-test...9999',
          keySource: 'keyring'
        }
      }),
      'bilingual.syncSession': () => ({
        syncedCount: 0,
        sessionState: 'waiting',
        conversation: null
      }),
      'bilingual.getMessageChunk': (input) => {
        if (input.sessionId === sidAuto && input.messageId === 'msg_auto_1') {
          const rest = autoFullText.slice(input.offsetChars ?? 0)
          return {
            found: true,
            chunk: rest,
            nextOffsetChars: autoFullText.length,
            totalChars: autoFullText.length,
            done: true
          }
        }
        return {
          found: true,
          chunk: hugeSuffix,
          nextOffsetChars: 650_000,
          totalChars: 650_000,
          done: true
        }
      },
      'bilingual.send': (input) => {
        sentLargeDraftLength = input.sourceText.length
        return {
          sessionId: input.sessionId,
          message: {
            id: 'usr_large',
            role: 'user',
            sourceText: input.sourceText.slice(0, 1024),
            englishText: 'EN: large prompt',
            createdAt: 1795950030000
          },
          conversation: {
            sessionId: input.sessionId,
            environment: 'local',
            title: 'Manual Hydrate Tab',
            agent: 'codex',
            workspace: 'repo',
            kind: 'chat',
            updatedAt: 1795950030000,
            syncedAssistantCount: 1,
            lastAssistantSignature: 'sig_huge',
            messages: []
          },
          sessions: [
            {
              orcaSessionId: sidAuto,
              environment: 'local',
              kind: 'chat',
              agent: 'claude',
              state: 'waiting',
              workspace: 'repo',
              worktreeId: 'wt-repo',
              title: 'Auto Hydrate Tab',
              updatedAt: 1795950020000,
              isFocusedWorkspace: true
            },
            {
              orcaSessionId: sidHuge,
              environment: 'local',
              kind: 'chat',
              agent: 'codex',
              state: 'waiting',
              workspace: 'repo',
              worktreeId: 'wt-repo',
              title: 'Manual Hydrate Tab',
              updatedAt: 1795950030000,
              isFocusedWorkspace: true
            }
          ]
        }
      }
    }
  })

  const view = await mount(panel, { host })
  await view.settled()

  // 1. `sidAuto` (<600k chars) auto-hydrates its remaining chunk via `bilingual.getMessageChunk` and shows the tail marker!
  assert.ok(
    view.find({ text: /【自动补全完整结尾标记】/ }),
    'Wire-truncated message <=600k chars must auto-hydrate and render completely!'
  )

  // Posting another truncated `stateUpdated` broadcast for `sidAuto` MUST NOT clobber the already-hydrated full message!
  await view.post('bilingual.stateUpdated', {
    updatedConversation: {
      sessionId: sidAuto,
      environment: 'local',
      title: 'Auto Hydrate Tab',
      agent: 'claude',
      workspace: 'repo',
      kind: 'chat',
      updatedAt: 1795950025000,
      syncedAssistantCount: 1,
      lastAssistantSignature: 'sig_auto',
      messages: [
        {
          id: 'msg_auto_1',
          role: 'assistant',
          sourceText: autoPreview,
          englishText: '',
          createdAt: 1795950020000,
          sourceTruncated: true,
          loadedSourceChars: autoPreview.length,
          totalSourceChars: autoFullText.length
        }
      ]
    }
  })
  assert.ok(
    view.find({ text: /【自动补全完整结尾标记】/ }),
    'Subsequent truncated wire broadcast must preserve already-hydrated full text!'
  )

  // 2. Switch to `sidHuge` (>600k chars / >350 KiB hydrated) -> shows explicit `"加载完整消息内容"` button,
  //    loads full content on click, and splits into navigable `<512KiB` tree sections (`跳至末段`) with zero refusals!
  await view.select({ label: '全部会话切换' }, sidHuge)
  await view.settled()
  assert.ok(view.find({ text: '加载完整消息内容' }))
  await view.press({ text: '加载完整消息内容' })
  await view.settled()
  assert.equal(view.find({ text: '加载完整消息内容' }), null)
  if (view.find({ text: '跳至末段' })) {
    await view.press({ text: '跳至末段' })
    await view.settled()
  }
  assert.ok(view.find({ text: /【手动点击按需取回完整结尾标记】/ }))

  // 3. Accumulating >262,144 UTF-8 bytes of drafts across multiple sessions keeps each Textarea within Orca's
  //    `maxTextLength` (16,384 chars) AND keeps persisted workspace atom strictly under 262,144 bytes while
  //    preserving evicted background drafts losslessly in memory!
  const perSessionDraft = '多会话超长草稿持久化保护验证'.repeat(1000) // 14,000 chars (~42 KiB UTF-8) <= 16,384 maxTextLength
  const seededWorkspaceDrafts: Record<string, string> = {
    [sidAuto]: perSessionDraft
  }
  for (let i = 0; i < 5; i++) {
    seededWorkspaceDrafts[`other-session-${i}`] = perSessionDraft
  }
  await view.unmount()

  const viewDrafts = await mount(panel, {
    host,
    persisted: {
      workspace: {
        draftsBySessionV2: seededWorkspaceDrafts // ~252 KiB initial across 6 sessions
      }
    }
  })
  await viewDrafts.settled()
  await viewDrafts.select({ label: '全部会话切换' }, sidHuge)
  const activeTypingPrompt = '在新会话继续输入中文草稿触发跨会话容量收敛保护🧪'
  await viewDrafts.type({ label: '输入内容' }, activeTypingPrompt, { replace: true })
  const persistedWorkspaceJson = JSON.stringify(viewDrafts.persisted.workspace)
  assert.ok(
    Buffer.byteLength(persistedWorkspaceJson, 'utf8') < 200 * 1024,
    `Persisted workspace draft atom (${Buffer.byteLength(persistedWorkspaceJson, 'utf8')} B) must stay < 200 KiB (< 262,144 B)!`
  )
  await viewDrafts.press({ text: '翻译并发送' })
  assert.equal(sentLargeDraftLength, activeTypingPrompt.length, 'Active draft must be sent losslessly!')

  // Switch back to `sidAuto` whose 42 KiB draft was evicted from persisted workspace storage into `volatileLargeDrafts` -> still intact!
  await viewDrafts.select({ label: '全部会话切换' }, sidAuto)
  assert.equal(
    (viewDrafts.valueOf({ label: '输入内容' }) as string).length,
    perSessionDraft.length,
    'Background session draft spilled to volatile memory must remain 100% intact!'
  )

  assert.deepEqual(viewDrafts.errors, [])
  assert.deepEqual(viewDrafts.warnings, [])
  assert.deepEqual(viewDrafts.refusals, [])
  await viewDrafts.unmount()
})

test('handles Bot session handoff with English preview, one-click copy, draft preservation, multiple attempts, no fake history, and reply back-translation', async () => {
  const sendCalls: { sessionId: string; sourceText: string }[] = []
  const copyCalls: { sessionId?: string; text: string }[] = []
  let simulateClipboardFailure = false

  const sessions = [
    {
      orcaSessionId: 'bot-home-sess',
      environment: 'local',
      kind: 'chat' as const,
      agent: 'claude',
      state: 'waiting',
      workspace: 'synth-helper-bot',
      worktreeId: 'folder:bot_ws_1',
      title: 'Home Chat',
      updatedAt: 1795768000000,
      isFocusedWorkspace: true,
      isBot: true,
      botName: 'synth-helper-bot'
    },
    {
      orcaSessionId: 'normal-dev-sess',
      environment: 'local',
      kind: 'chat' as const,
      agent: 'codex',
      state: 'waiting',
      workspace: 'my-repo',
      worktreeId: 'git:my-repo',
      title: 'Feature implementation',
      updatedAt: 1795767900000,
      isFocusedWorkspace: false
    }
  ]

  const host = mockHost({
    requests: {
      'bilingual.getState': () => ({
        sessions,
        conversations: {},
        conversationSummaries: [],
        activeSessionIds: [],
        focusedWorkspaceKey: 'folder:bot_ws_1',
        focusedWorkspaceName: 'synth-helper-bot',
        focusedSessionId: 'bot-home-sess',
        config: {
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          model: 'qwen-mt-flash',
          sourceLang: 'Chinese',
          defaultAgent: 'claude',
          csvKeyPath: '',
          translateOrchestrationHook: true,
          hasApiKey: true,
          maskedApiKey: 'sk-bot-ui...8888',
          keySource: 'keyring'
        }
      }),
      'bilingual.syncSession': () => ({
        syncedCount: 0,
        sessionState: 'waiting',
        conversation: null
      }),
      'bilingual.copyText': (input) => {
        copyCalls.push(input)
        return simulateClipboardFailure
          ? { copied: false, error: '模拟剪贴板占用' }
          : { copied: true }
      },
      'bilingual.send': (input) => {
        sendCalls.push({ sessionId: input.sessionId, sourceText: input.sourceText })
        if (input.sessionId === 'bot-home-sess') {
          const englishText = `[EN] ${input.sourceText}`
          return stripUndefined({
            mode: 'bot_handoff' as const,
            sessionId: input.sessionId,
            conversation: null,
            sessions,
            botHandoff: {
              sessionId: input.sessionId,
              botName: 'synth-helper-bot',
              sourceText: input.sourceText,
              englishText,
              copied: !simulateClipboardFailure,
              copyError: simulateClipboardFailure ? '模拟剪贴板不可用' : undefined,
              reason: 'proactive_bot_session' as const,
              createdAt: 1795768050000
            }
          })
        }
        const msg = {
          id: 'usr_norm_1',
          role: 'user' as const,
          sourceText: input.sourceText,
          englishText: `[EN-SENT] ${input.sourceText}`,
          createdAt: 1795768060000
        }
        return {
          mode: 'sent' as const,
          sessionId: input.sessionId,
          message: msg,
          conversation: {
            sessionId: input.sessionId,
            environment: 'local',
            title: 'Feature implementation',
            agent: 'codex',
            workspace: 'my-repo',
            kind: 'chat',
            updatedAt: 1795768060000,
            syncedAssistantCount: 0,
            lastAssistantSignature: '',
            messages: [msg]
          },
          sessions
        }
      }
    }
  })

  const view = await mount(panel, { host })
  await view.settled()

  // 1. Bot session shows explicit Bot empty-state guidance and handoff button label
  assert.ok(view.find({ text: /Bot 会话：译后粘贴交接/ }))
  await view.type({ label: '输入内容' }, '请汇总虚构项目的构建状态')
  await view.press({ text: '译为英文并复制（交接原生输入框）' })
  await view.settled()

  assert.equal(sendCalls.length, 1)
  assert.equal(
    view.valueOf({ label: '输入内容' }),
    '请汇总虚构项目的构建状态',
    'Bot handoff MUST preserve the user draft in the input box!'
  )
  assert.ok(view.find({ text: 'Bot 译文交接' }))
  assert.ok(view.find({ text: '已复制到剪贴板' }))
  assert.equal(
    view.valueOf({ label: '纯英文译文（可直接全选复制或点击下方按钮一键复制）' }),
    '[EN] 请汇总虚构项目的构建状态'
  )

  // 2. One-click copy re-copies without triggering a new translation/send call
  await view.press({ text: '一键复制纯英文译文' })
  await view.settled()
  assert.equal(sendCalls.length, 1, 'Copy button must NOT re-invoke bilingual.send!')
  assert.equal(copyCalls.length, 1)
  assert.equal(copyCalls[0].text, '[EN] 请汇总虚构项目的构建状态')

  // 3. Multiple attempts: editing draft and translating again updates the handoff card & handles clipboard fallback gracefully
  simulateClipboardFailure = true
  await view.type({ label: '输入内容' }, '请汇总虚构项目的构建状态并列出警告', { replace: true })
  await view.press({ text: '译为英文并复制（交接原生输入框）' })
  await view.settled()
  assert.equal(sendCalls.length, 2)
  assert.equal(view.valueOf({ label: '输入内容' }), '请汇总虚构项目的构建状态并列出警告')
  assert.ok(view.find({ text: '待复制' }))
  assert.equal(
    view.valueOf({ label: '纯英文译文（可直接全选复制或点击下方按钮一键复制）' }),
    '[EN] 请汇总虚构项目的构建状态并列出警告'
  )

  // 4. Must NOT fabricate sent history before Bot actually replies
  await view.select({ label: '双语助手视图切换' }, 'history')
  await view.settled()
  assert.ok(view.find({ text: /暂无历史对话/ }), 'Unsent Bot handoff must NOT create fake history!')
  await view.select({ label: '双语助手视图切换' }, 'chat')
  await view.settled()

  // 5. Normal Agent session still sends directly and clears its own draft while keeping Bot session isolated
  await view.select({ label: '全部会话切换' }, 'normal-dev-sess')
  await view.settled()
  assert.equal(view.find({ text: 'Bot 译文交接' }), null)
  await view.type({ label: '输入内容' }, '在普通编码会话直接发送')
  await view.press({ text: '翻译并发送' })
  await view.settled()
  assert.equal(view.valueOf({ label: '输入内容' }), '', 'Normal Agent send clears its draft as usual')
  assert.ok(view.find({ text: /在普通编码会话直接发送/ }))

  // 6. Switching back to Bot session preserves its draft + handoff card, and displays back-translated Bot reply when received!
  await view.select({ label: '全部会话切换' }, 'bot-home-sess')
  await view.settled()
  assert.equal(view.valueOf({ label: '输入内容' }), '请汇总虚构项目的构建状态并列出警告')
  assert.ok(view.find({ text: 'Bot 译文交接' }))

  await view.post('bilingual.stateUpdated', {
    updatedConversation: {
      sessionId: 'bot-home-sess',
      environment: 'local',
      title: 'Home Chat',
      agent: 'claude',
      workspace: 'synth-helper-bot',
      kind: 'chat',
      updatedAt: 1795768100000,
      syncedAssistantCount: 1,
      lastAssistantSignature: 'sig_bot_1',
      messages: [
        {
          id: 'asst_bot_1',
          role: 'assistant',
          sourceText: '【中文回译】虚构项目构建全部通过，共有 0 个警告。',
          englishText: 'Synthetic build passed with 0 warnings.',
          createdAt: 1795768100000
        }
      ]
    }
  })
  await view.settled()
  assert.ok(view.find({ text: /【中文回译】虚构项目构建全部通过/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('backfill button compares latest 100 entries with progress/result states, caches drafts off keystroke path, and retries rate_limited syncs using retryAfterMs', async () => {
  const sidA = 'sess-backfill-a'
  const sidB = 'sess-backfill-b'
  const saveDraftCalls: Array<Record<string, string>> = []
  let backfillAttempt = 0
  let rateLimitedOnceForB = true
  let syncBAttempts = 0

  const sessions = [
    {
      orcaSessionId: sidA,
      environment: 'local',
      kind: 'chat' as const,
      agent: 'claude',
      workspace: 'repo-a',
      workspaceId: 'wt-a',
      title: 'Session A',
      state: 'waiting',
      unread: false,
      updatedAt: 1795830000000,
      isFocusedWorkspace: true
    },
    {
      orcaSessionId: sidB,
      environment: 'local',
      kind: 'chat' as const,
      agent: 'claude',
      workspace: 'repo-b',
      workspaceId: 'wt-b',
      title: 'Session B',
      state: 'waiting',
      unread: false,
      updatedAt: 1795830001000,
      isFocusedWorkspace: false
    }
  ]

  const convs: Record<string, ConversationRecord> = {
    [sidA]: {
      sessionId: sidA,
      environment: 'local',
      title: 'Session A',
      agent: 'claude',
      workspace: 'repo-a',
      kind: 'chat',
      updatedAt: 1795830000000,
      syncedAssistantCount: 0,
      messages: []
    },
    [sidB]: {
      sessionId: sidB,
      environment: 'local',
      title: 'Session B',
      agent: 'claude',
      workspace: 'repo-b',
      kind: 'chat',
      updatedAt: 1795830001000,
      syncedAssistantCount: 0,
      messages: []
    }
  }

  const host = mockHost({
    requests: {
      'bilingual.getState': async () => ({
        config: { sourceLanguage: 'zh', hasApiKey: true, autoSend: true, apiKeyMasked: 'sk-****1234' },
        sessions,
        conversations: convs,
        drafts: { [sidA]: '已缓存的初始草稿' },
        activeSessionIds: [],
        focusedWorkspaceKey: 'wt-a',
        focusedWorkspaceName: 'repo-a',
        focusedSessionId: sidA
      }),
      'bilingual.saveDrafts': async (input: { updates: Record<string, string> }) => {
        saveDraftCalls.push({ ...input.updates })
        return { ok: true as const, savedCount: Object.keys(input.updates).length }
      },
      'bilingual.syncSession': async (input: { sessionId: string; mode?: 'auto' | 'backfill' }) => {
        if (input.sessionId === sidB && input.mode !== 'backfill') {
          syncBAttempts += 1
          if (rateLimitedOnceForB) {
            rateLimitedOnceForB = false
            const err = new Error('Too many requests') as Error & {
              code?: string
              retryAfterMs?: number
            }
            err.code = 'rate_limited'
            err.retryAfterMs = 20
            throw err
          }
          return { syncedCount: 0, sessionState: 'waiting', conversation: convs[sidB] }
        }

        if (input.mode === 'backfill' && input.sessionId === sidA) {
          backfillAttempt += 1
          if (backfillAttempt === 1) {
            const updated: ConversationRecord = {
              ...convs[sidA],
              syncedAssistantCount: 2,
              messages: [
                {
                  id: 'a_bf_1',
                  role: 'assistant',
                  sourceText: '【中文回译】Missed reply 1',
                  englishText: 'Missed reply 1',
                  createdAt: 1795830002000
                },
                {
                  id: 'a_bf_2',
                  role: 'assistant',
                  sourceText: '【中文回译】Missed reply 2',
                  englishText: 'Missed reply 2',
                  createdAt: 1795830003000
                }
              ]
            }
            convs[sidA] = updated
            return { syncedCount: 2, sessionState: 'waiting', conversation: updated }
          }
          if (backfillAttempt === 2) {
            return { syncedCount: 0, sessionState: 'waiting', conversation: convs[sidA] }
          }
          return {
            syncedCount: 0,
            sessionState: 'working',
            skippedStreamingTail: true,
            conversation: convs[sidA]
          }
        }

        return { syncedCount: 0, sessionState: 'waiting', conversation: convs[input.sessionId] ?? null }
      }
    }
  })

  const view = await mount(panel, { host })
  await view.settled()

  // 1. Hydrated draft from worker's temporary draft cache file is shown immediately
  assert.equal(view.valueOf({ label: '输入内容' }), '已缓存的初始草稿')

  // 2. Typing multiple times does NOT immediately spam `bilingual.saveDrafts` on every keystroke
  await view.type({ label: '输入内容' }, '第一段')
  await view.type({ label: '输入内容' }, '第一段+第二段')
  assert.equal(saveDraftCalls.length, 0, 'Keystrokes must stay in memory without immediate IPC spam!')

  // 3. Clicking "对比补译" backfills 2 replies, then reports none needed, then reports streaming tail skipped
  await view.press({ text: '对比补译' })
  await view.settled()
  assert.ok(view.find({ text: /对比补译完成：已补译 2 条未翻译回复/ }))
  assert.ok(view.find({ text: /【中文回译】Missed reply 1/ }))
  assert.ok(view.find({ text: /【中文回译】Missed reply 2/ }))

  await view.press({ text: '对比补译' })
  await view.settled()
  assert.ok(view.find({ text: /没有需要补译的回复/ }))

  await view.press({ text: '对比补译' })
  await view.settled()
  assert.ok(view.find({ text: /末尾仍在流式输出的回复已跳过/ }))

  // 4. Switching to Session B flushes dirty draft for Session A once AND retries `rate_limited` sync honoring `retryAfterMs`!
  await view.select({ label: '全部会话切换' }, sidB)
  await new Promise((r) => setTimeout(r, 60))
  await view.settled()

  assert.equal(saveDraftCalls.length, 1, 'Session switch must flush coalesced draft batch once!')
  assert.equal(saveDraftCalls[0][sidA], '已缓存的初始草稿第一段第一段+第二段')
  assert.equal(syncBAttempts, 2, 'Switch-triggered sync must retry after rate_limited using retryAfterMs!')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

