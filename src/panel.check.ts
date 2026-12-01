// Offline scenarios rendered by `orca plugin check` to verify the panel + worker across states
// without touching live Orca sessions, disk CSV files, or online translation endpoints.
import { defineCheck } from 'orca/testing'

const offlineHostResults = {
  'workspace.readContext': null,
  'workspace.list': { workspaces: [], truncated: false },
  'agents.list': { agents: [] },
  'secrets.protection': { status: 'os-keyring' },
  'statusBar.update': { ok: true }
}

export default defineCheck({
  empty: {
    results: offlineHostResults,
    secrets: { dashscopeApiKey: 'sk-demo-key-123456' }
  },
  unconfiguredNoKey: {
    results: {
      ...offlineHostResults,
      'secrets.protection': { status: 'unavailable' }
    },
    persisted: {
      plugin: { activeTab: 'settings' }
    }
  },
  withHistory: {
    results: offlineHostResults,
    secrets: { dashscopeApiKey: 'sk-demo-key-123456' },
    persisted: {
      plugin: { activeTab: 'history' }
    },
    storage: {
      bilingualConversationsV1: {
        'demo-session-001': {
          sessionId: 'demo-session-001',
          title: 'Refactor auth middleware in pure English',
          agent: 'claude',
          workspace: 'my-app',
          kind: 'chat',
          updatedAt: 1795767000000,
          syncedAssistantCount: 1,
          lastAssistantSignature: 'asst_sig_1',
          messages: [
            {
              id: 'usr_1',
              role: 'user',
              sourceText: '请重构鉴权中间件，并与子 Agent 协作补全单元测试。',
              englishText:
                'Please refactor the authentication middleware and coordinate with subagents to add unit tests.',
              createdAt: 1795766950000
            },
            {
              id: 'asst_1',
              role: 'assistant',
              sourceText:
                '我已经完成了鉴权中间件的重构，并通过子智能体补充了全部单元测试：\n\n```ts\nexport function verifyToken(token: string): boolean {\n  return Boolean(token)\n}\n```',
              englishText:
                'I have refactored the authentication middleware and added unit tests via subagents:\n\n```ts\nexport function verifyToken(token: string): boolean {\n  return Boolean(token)\n}\n```',
              createdAt: 1795767000000
            }
          ]
        }
      }
    }
  }
})
