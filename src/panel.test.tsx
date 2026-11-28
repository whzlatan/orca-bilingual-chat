// Component panel tests verifying auto-follow, per-session draft isolation, non-hijacking send on
// session switch, paged loading of oversized histories, polling timeout feedback, and secret clear UI.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { ConversationRecord, FullStateSnapshot } from './protocol'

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
  assert.ok(view.find({ text: /加载更早历史消息（还有 1 条）/ }))
  assert.ok(view.find({ text: /英文推理中，完成后自动回译/ }))
  assert.ok(view.find({ text: /系统加密密钥环不可用/ }))

  // Load earlier page -> prepends `msg_1` without losing `msg_2` or `msg_3`
  await view.press({ text: /加载更早历史消息/ })
  assert.ok(view.find({ text: /最早期第一条历史记录/ }))
  assert.ok(view.find({ text: /第二页最新回答/ }))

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
