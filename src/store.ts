// In-memory conversation store with per-session file persistence.
//
// The worker owns every conversation in memory; reads never touch disk or host IPC. Each session is
// persisted to its own `<dataDir>/conversations-v2/<session>.json` with debounced, atomic (tmp + rename)
// writes, so one translated reply rewrites one small file instead of the whole history. On first start
// the legacy `orca.storage` history is imported once (read-only: the legacy keys are left in place for
// rollback) and a manifest marks the migration done.
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { BilingualMessage, ConversationRecord } from './protocol'

export const STORE_DIR_NAME = 'conversations-v2'
const MANIFEST_FILE = 'manifest.json'
const FILE_VERSION = 2

export type LegacyImportResult = {
  conversations: Record<string, ConversationRecord>
  /** Storage keys that the legacy reader could not read (missing overflow pages and similar). */
  unreadableKeys: string[]
}

export type ConversationStoreOptions = {
  /** Folder that holds `conversations-v2/`; `null` keeps everything in memory (tests, offline checks). */
  dataDir: string | null
  /** Reads the legacy `orca.storage` history; called once when no migrated store exists yet. */
  importLegacy: () => Promise<LegacyImportResult>
  log: (message: string) => void
  writeDebounceMs?: number
}

export type ConversationStore = {
  /** Resolves once the store is hydrated from disk or the legacy import. Never rejects. */
  ready: Promise<void>
  get(sessionId: string): ConversationRecord | undefined
  all(): ConversationRecord[]
  has(sessionId: string): boolean
  /** Replaces a conversation in memory and schedules its file write. */
  set(conversation: ConversationRecord): void
  delete(sessionId: string): void
  /** Waits for all scheduled writes (used by tests and before shutdown). */
  flush(): Promise<void>
  /** Synchronously writes pending changes; called from worker teardown. */
  flushSync(): void
  /**
   * Flushes, then stops all further disk writes from this instance (a worker being replaced must not race
   * the new one). In-memory reads keep working.
   */
  close(): void
  /** False when history could not be loaded completely; nothing is persisted then, and the next start retries. */
  readonly persistent: boolean
}

type StoredFile = { version: number; conversation: ConversationRecord }

function cleanMessage(msg: BilingualMessage): BilingualMessage {
  return {
    id: msg.id,
    role: msg.role,
    sourceText: msg.sourceText,
    englishText: msg.englishText,
    createdAt: msg.createdAt
  }
}

/** Strips wire-only window fields so a stored record always holds the full, lossless history. */
export function toStoredConversation(conv: ConversationRecord): ConversationRecord {
  const messages = (conv.messages ?? []).map(cleanMessage)
  const out: ConversationRecord = {
    ...conv,
    messages,
    totalMessageCount: messages.length
  }
  delete out.windowStartIndex
  delete out.hasEarlierMessages
  delete out.overflowPageKeys
  if (out.syncCursor) {
    out.syncCursor = { windowTokens: [...out.syncCursor.windowTokens] }
  }
  return out
}

/** File name for a session id that is safe on every platform; unusual ids fall back to a hash. */
export function sessionFileName(sessionId: string): string {
  if (/^[A-Za-z0-9._-]{1,120}$/.test(sessionId) && !/^\.+$/.test(sessionId)) {
    return `${sessionId}.json`
  }
  return `h_${createHash('sha1').update(sessionId).digest('hex')}.json`
}

function isConversationRecord(value: unknown): value is ConversationRecord {
  return Boolean(
    value &&
      typeof value === 'object' &&
      typeof (value as ConversationRecord).sessionId === 'string' &&
      Array.isArray((value as ConversationRecord).messages)
  )
}

export function createConversationStore(options: ConversationStoreOptions): ConversationStore {
  const { dataDir, importLegacy, log } = options
  const debounceMs = options.writeDebounceMs ?? 300
  const storeDir = dataDir ? path.join(dataDir, STORE_DIR_NAME) : null

  const conversations = new Map<string, ConversationRecord>()
  /** Sessions whose in-memory state differs from disk: `true` = write, `false` = delete. */
  const pending = new Map<string, boolean>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let writing: Promise<void> = Promise.resolve()
  /** Set by `close()`; a closed instance never touches disk again. */
  let closed = false
  /** Cleared when hydration was incomplete, so partial history is never written over good data. */
  let persistent = storeDir !== null

  function canWrite(): boolean {
    return persistent && !closed && storeDir !== null
  }

  function filePathFor(sessionId: string): string {
    return path.join(storeDir as string, sessionFileName(sessionId))
  }

  function serialize(conv: ConversationRecord): string {
    const payload: StoredFile = { version: FILE_VERSION, conversation: toStoredConversation(conv) }
    return JSON.stringify(payload)
  }

  async function writeOne(sessionId: string, keep: boolean): Promise<void> {
    const target = filePathFor(sessionId)
    if (!keep) {
      await fs.promises.rm(target, { force: true })
      return
    }
    const conv = conversations.get(sessionId)
    if (!conv) return
    const tmp = `${target}.tmp`
    await fs.promises.writeFile(tmp, serialize(conv), { encoding: 'utf8', mode: 0o600 })
    await fs.promises.rename(tmp, target)
  }

  function drain(): Promise<void> {
    if (!canWrite()) {
      pending.clear()
      return writing
    }
    const batch = Array.from(pending.entries())
    pending.clear()
    if (batch.length === 0) return writing
    writing = writing.then(async () => {
      await fs.promises.mkdir(storeDir as string, { recursive: true, mode: 0o700 }).catch(() => undefined)
      for (const [sessionId, keep] of batch) {
        if (!canWrite()) return
        try {
          await writeOne(sessionId, keep)
        } catch (err) {
          log(`[bilingual] store write failed for ${sessionId}: ${String((err as Error)?.message ?? err)}`)
          // Retry on the next change or flush.
          if (!pending.has(sessionId)) pending.set(sessionId, keep)
        }
      }
    })
    return writing
  }

  function schedule(sessionId: string, keep: boolean): void {
    if (!canWrite()) return
    pending.set(sessionId, keep)
    if (timer) return
    timer = setTimeout(() => {
      timer = null
      void drain()
    }, debounceMs)
    timer.unref?.()
  }

  async function readStoreDir(): Promise<void> {
    const dir = storeDir as string
    const names = await fs.promises.readdir(dir)
    for (const name of names) {
      if (!name.endsWith('.json') || name === MANIFEST_FILE) continue
      const full = path.join(dir, name)
      try {
        const parsed = JSON.parse(await fs.promises.readFile(full, 'utf8')) as StoredFile
        if (isConversationRecord(parsed?.conversation)) {
          conversations.set(parsed.conversation.sessionId, toStoredConversation(parsed.conversation))
        } else {
          log(`[bilingual] store skipped malformed file ${name}`)
        }
      } catch (err) {
        // Keep the unreadable file aside instead of overwriting it later.
        log(`[bilingual] store could not read ${name}: ${String((err as Error)?.message ?? err)}`)
        await fs.promises.rename(full, `${full}.corrupt-${Date.now()}`).catch(() => undefined)
      }
    }
  }

  async function migrateFromLegacy(): Promise<void> {
    let result: LegacyImportResult = { conversations: {}, unreadableKeys: [] }
    for (let attempt = 0; attempt < 3; attempt++) {
      result = await importLegacy()
      if (result.unreadableKeys.length === 0) break
    }
    for (const conv of Object.values(result.conversations)) {
      if (isConversationRecord(conv)) {
        conversations.set(conv.sessionId, toStoredConversation(conv))
      }
    }
    if (result.unreadableKeys.length > 0) {
      // Never mark a partial import as done: keep what was read in memory for this run, persist nothing,
      // and migrate again from the untouched legacy storage on the next start.
      persistent = false
      log(
        `[bilingual] legacy import could not read ${result.unreadableKeys.length} storage keys ` +
          `(${result.unreadableKeys.slice(0, 5).join(', ')}); history stays in memory for this run and ` +
          `migration will be retried on next start. Legacy storage is untouched.`
      )
      return
    }
    if (!storeDir || closed) return

    const dir = storeDir
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 })
    let messageCount = 0
    for (const conv of conversations.values()) {
      if (closed) return
      const target = filePathFor(conv.sessionId)
      await fs.promises.writeFile(`${target}.tmp`, serialize(conv), { encoding: 'utf8', mode: 0o600 })
      await fs.promises.rename(`${target}.tmp`, target)
      messageCount += conv.messages.length
    }
    // Verify what was written before marking the migration done.
    const verify = new Map<string, number>()
    for (const conv of conversations.values()) {
      const raw = JSON.parse(await fs.promises.readFile(filePathFor(conv.sessionId), 'utf8')) as StoredFile
      verify.set(conv.sessionId, raw.conversation.messages.length)
    }
    for (const conv of conversations.values()) {
      if (verify.get(conv.sessionId) !== conv.messages.length) {
        throw new Error(`migration verification failed for ${conv.sessionId}`)
      }
    }
    const manifest = {
      version: FILE_VERSION,
      migratedAt: Date.now(),
      source: 'orca.storage:bilingualConversationsV1',
      conversationCount: conversations.size,
      messageCount,
      unreadableLegacyKeys: result.unreadableKeys
    }
    if (closed) return
    try {
      // `wx`: if another worker instance finished the migration first, keep its manifest.
      await fs.promises.writeFile(path.join(dir, MANIFEST_FILE), JSON.stringify(manifest, null, 2), {
        encoding: 'utf8',
        flag: 'wx'
      })
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err
    }
    log(`[bilingual] migrated ${conversations.size} conversations (${messageCount} messages) to ${dir}`)
  }

  async function hydrate(): Promise<void> {
    const started = Date.now()
    try {
      if (storeDir && fs.existsSync(path.join(storeDir, MANIFEST_FILE))) {
        await readStoreDir()
      } else {
        await migrateFromLegacy()
      }
    } catch (err) {
      // Without a verified load, writing could overwrite good files with partial data.
      persistent = false
      log(`[bilingual] store hydrate failed; history is not persisted this run: ${String((err as Error)?.message ?? err)}`)
    }
    const elapsed = Date.now() - started
    if (elapsed > 1000) {
      log(`[bilingual] store hydrated ${conversations.size} conversations in ${elapsed} ms`)
    }
  }

  const ready = hydrate()

  return {
    ready,
    get: (sessionId) => conversations.get(sessionId),
    all: () => Array.from(conversations.values()),
    has: (sessionId) => conversations.has(sessionId),
    set(conversation) {
      conversations.set(conversation.sessionId, toStoredConversation(conversation))
      schedule(conversation.sessionId, true)
    },
    delete(sessionId) {
      if (!conversations.delete(sessionId)) return
      schedule(sessionId, false)
    },
    async flush() {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      await drain()
      await writing
    },
    flushSync,
    close() {
      flushSync()
      closed = true
    },
    get persistent() {
      return persistent && !closed
    }
  }

  function flushSync(): void {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (!canWrite() || !storeDir) {
      pending.clear()
      return
    }
    for (const [sessionId, keep] of Array.from(pending.entries())) {
      try {
        const target = filePathFor(sessionId)
        if (!keep) {
          fs.rmSync(target, { force: true })
          continue
        }
        const conv = conversations.get(sessionId)
        if (!conv) continue
        fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 })
        fs.writeFileSync(`${target}.tmp`, serialize(conv), { encoding: 'utf8', mode: 0o600 })
        fs.renameSync(`${target}.tmp`, target)
      } catch (err) {
        log(`[bilingual] store flush failed for ${sessionId}: ${String((err as Error)?.message ?? err)}`)
      }
    }
    pending.clear()
  }
}
