// Shared typed contract between the HTML panel (src/html/) and src/worker.ts.

/**
 * Recursively omits object properties whose value is `undefined` so every object passed to
 * `orca.storage.set`, `orca.panels.post`, or `plugin.request` satisfies Orca's strict `JsonValue` schema.
 */
export function stripUndefined<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : stripUndefined(item))) as unknown as T
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) {
      out[k] = stripUndefined(v)
    }
  }
  return out as T
}

export type BilingualMessage = {
  id: string
  role: 'user' | 'assistant'
  /** User's native language text (input or translated reply). */
  sourceText: string
  /** Pure English text sent to or received from the agent model. */
  englishText: string
  createdAt: number
  /** True when `sourceText` on wire is a safe prefix of an oversized stored message. */
  sourceTruncated?: boolean
  /** UTF-16 code-unit offset already loaded in `sourceText` when `sourceTruncated` is true. */
  loadedSourceChars?: number
  /** Total UTF-16 code-unit length of the lossless `sourceText` stored on disk. */
  totalSourceChars?: number
}

export type SessionSummary = {
  orcaSessionId: string
  /** Orca execution environment ('local' or paired server name such as 'remote-dev'). */
  environment: string
  kind: 'chat' | 'terminal'
  agent: string
  state: string
  workspace: string
  worktreeId: string | null
  title: string
  updatedAt: number
  /** True when this session belongs to the workspace currently focused in Orca's window. */
  isFocusedWorkspace: boolean
  /** True when this session belongs to an Orca Bot (Home Chat, secondary Bot chat, or remounted Bot folder). */
  isBot?: boolean
  /** Display name of the owning Bot when `isBot` is true. */
  botName?: string
}

export type BotHandoffPayload = {
  sessionId: string
  botName?: string
  /** Original source-language input (kept in session draft, never sent directly to the model). */
  sourceText: string
  /** Pure English translation ready to paste into Orca's native Bot chat input box. */
  englishText: string
  /** True when `englishText` on wire is a safe preview prefix while the worker holds full lossless text for copying. */
  englishTruncated?: boolean
  /** True when the worker automatically copied the full `englishText` into the system clipboard. */
  copied: boolean
  /** Non-fatal detail if automatic system clipboard copy was unavailable. */
  copyError?: string
  /** How the Bot target was identified: proactive workspace/metadata detection vs host `bot_request_type` refusal. */
  reason: 'proactive_bot_session' | 'host_bot_request_type'
  createdAt: number
}

export type BilingualSendResult =
  | {
      mode?: 'sent'
      sessionId: string
      message: BilingualMessage
      conversation: ConversationRecord
      sessions: SessionSummary[]
      botHandoff?: undefined
    }
  | {
      mode: 'bot_handoff'
      sessionId: string
      message?: undefined
      conversation: ConversationRecord | null
      sessions: SessionSummary[]
      botHandoff: BotHandoffPayload
    }

export type SyncCursor = {
  /** Bounded sliding window of processed message tokens (`u:<sha1>` / `a:<sha1>`). */
  windowTokens: string[]
  /** @deprecated Legacy v0.1.1 field ignored and self-healed on read; never written. */
  pendingNewUserTurn?: boolean
  /** @deprecated Legacy v0.1.1 field ignored and self-healed on read; never written. */
  preSendTokens?: string[]
}

export type ConversationSummary = {
  sessionId: string
  environment?: string
  title: string
  agent: string
  workspace: string
  kind: 'chat' | 'terminal'
  updatedAt: number
  messageCount: number
  lastMessageRole?: 'user' | 'assistant'
  lastMessagePreview?: string
}

export type ConversationRecord = {
  sessionId: string
  environment?: string
  title: string
  agent: string
  workspace: string
  kind: 'chat' | 'terminal'
  updatedAt: number
  /** Legacy content hashes kept for seamless upgrade compatibility. */
  seenAssistantHashes?: string[]
  /** Bounded sequence-overlap cursor that supports identical replies across turns and sliding windows. */
  syncCursor?: SyncCursor
  syncedAssistantCount: number
  lastAssistantSignature: string
  messages: BilingualMessage[]
  /** Total lossless message count persisted in storage when `messages` is a paged wire window. */
  totalMessageCount?: number
  /** Start index of `messages[0]` inside the full persisted message list (`> 0` means earlier pages exist). */
  windowStartIndex?: number
  /** True when earlier messages exist in storage and can be paged via `bilingual.getConversationPage`. */
  hasEarlierMessages?: boolean
  /** Internal storage overflow page keys when a conversation exceeds inline storage chunk size. */
  overflowPageKeys?: string[]
}

export type TranslatorConfigView = {
  baseUrl: string
  model: string
  sourceLang: string
  defaultAgent: string
  csvKeyPath: string
  translateOrchestrationHook: boolean
  /** False when baseUrl is a local server (localhost/127.x), which needs no API key. */
  apiKeyRequired?: boolean
  hasApiKey: boolean
  maskedApiKey: string
  keySource: 'keyring' | 'memory' | 'csv' | 'none'
  secretsProtection?: 'os-keyring' | 'unavailable'
  secretStorageWarning?: string
}

export type SyncErrorNotice = {
  sessionId: string
  message: string
  retrying: boolean
  attempts: number
}

export type FullStateSnapshot = {
  sessions: SessionSummary[]
  conversations: Record<string, ConversationRecord>
  conversationSummaries?: ConversationSummary[]
  /** Cached per-session unsent input drafts loaded from the worker's temporary draft cache file. */
  drafts?: Record<string, string>
  activeSessionIds: string[]
  focusedWorkspaceKey: string | null
  focusedWorkspaceName: string | null
  focusedSessionId: string | null
  config: TranslatorConfigView
}

declare module 'orca' {
  interface PluginRequests {
    /** Loads open Orca chat sessions, focused workspace/session, windowed histories, summaries, and config. */
    'bilingual.getState': { output: FullStateSnapshot }
    /** Loads a byte-budgeted window/page of messages for a conversation without losing full stored history. */
    'bilingual.getConversationPage': {
      input: {
        sessionId: string
        /** Exclusive upper message index in full stored history; omit for latest tail window. */
        beforeIndex?: number
        maxBytes?: number
      }
      output: {
        conversation: ConversationRecord | null
      }
    }
    /** Streams lossless UTF-8 chunks of an oversized stored message so >256 KiB / >1 MiB messages render in full. */
    'bilingual.getMessageChunk': {
      input: {
        sessionId: string
        messageId: string
        field?: 'sourceText' | 'englishText'
        offsetChars?: number
        maxBytes?: number
      }
      output: {
        found: boolean
        chunk: string
        nextOffsetChars: number
        totalChars: number
        done: boolean
      }
    }
    /** Refreshes open Orca sessions and focused workspace/tab, optionally syncing one session. */
    'bilingual.refreshSessions': {
      input?: { syncSessionId?: string }
      output: {
        sessions: SessionSummary[]
        focusedWorkspaceKey: string | null
        focusedWorkspaceName: string | null
        focusedSessionId: string | null
        autoSwitchSessionId?: string | null
        syncedNewReplies: number
      }
    }
    /** Translates source text to pure English and sends to a Native Agent Chat, or prepares a lossless Bot native-input handoff. */
    'bilingual.send': {
      input: {
        sessionId: string // 'new' or an existing orcaSessionId
        environment?: string
        agent?: string
        sourceText: string
      }
      output: BilingualSendResult
    }
    /** Copies already-translated pure English text to the OS clipboard without re-translating. */
    'bilingual.copyText': {
      input: {
        sessionId?: string
        text: string
      }
      output: {
        copied: boolean
        error?: string
      }
    }
    /** Persists dirty per-session input drafts to the worker's temporary draft cache file (off the keystroke path). */
    'bilingual.saveDrafts': {
      input: {
        /** Map of `sessionId -> draftText` (`""` removes that session's cached draft). */
        updates: Record<string, string>
      }
      output: {
        ok: true
        savedCount: number
      }
    }
    /** Immediately checks `orca agent read` for new or missed English replies and translates them back. */
    'bilingual.syncSession': {
      input: {
        sessionId: string
        environment?: string
        /** `'auto'` (default) syncs incremental/self-healed replies; `'backfill'` compares `--limit 100` against stored history and backfills all untranslated completed assistant replies. */
        mode?: 'auto' | 'backfill'
      }
      output: {
        syncedCount: number
        sessionState: string
        /** True when the trailing assistant entry in `agent read` was skipped because it is still streaming. */
        skippedStreamingTail?: boolean
        conversation: ConversationRecord | null
      }
    }
    /** Deletes stored local bilingual history for a session (does not delete the Orca chat). */
    'bilingual.deleteHistory': {
      input: { sessionId: string }
      output: { ok: true }
    }
    /** Saves settings and/or updates, imports, or clears the API key. */
    'bilingual.saveConfig': {
      input: {
        apiKey?: string
        clearApiKey?: boolean
        importFromCsv?: boolean
        baseUrl?: string
        model?: string
        sourceLang?: string
        defaultAgent?: string
        csvKeyPath?: string
        translateOrchestrationHook?: boolean
      }
      output: {
        config: TranslatorConfigView
        warning?: string
      }
    }
    /** Tests Qwen-MT connectivity with a sample technical sentence. */
    'bilingual.testApi': {
      output: { ok: boolean; sampleInput: string; sampleOutput: string; latencyMs: number }
    }
  }

  interface PluginPanelEvents {
    /** Broadcast whenever conversations, sessions, focused tab/workspace, or polling states update. */
    'bilingual.stateUpdated': {
      conversations?: Record<string, ConversationRecord>
      updatedConversation?: ConversationRecord | null
      deletedSessionId?: string
      conversationSummaries?: ConversationSummary[]
      sessions?: SessionSummary[]
      activeSessionIds?: string[]
      focusedWorkspaceKey?: string | null
      focusedWorkspaceName?: string | null
      focusedSessionId?: string | null
      /** Set when a new/handoff session just activated in the focused workspace so the panel switches to it. */
      autoSwitchSessionId?: string | null
      syncError?: SyncErrorNotice | null
      config?: TranslatorConfigView
    }
  }
}
