// Unit tests for `src/store.ts`: one-time legacy migration, per-session files, debounced atomic writes,
// corrupt-file quarantine, and synchronous flush on teardown.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import type { ConversationRecord } from './protocol'
import { createConversationStore, sessionFileName, STORE_DIR_NAME, type LegacyImportResult } from './store'

function conv(sessionId: string, texts: string[]): ConversationRecord {
  return {
    sessionId,
    environment: 'local',
    title: `Session ${sessionId}`,
    agent: 'claude',
    workspace: 'ws',
    kind: 'chat',
    updatedAt: 1795000000000,
    syncedAssistantCount: 0,
    lastAssistantSignature: '',
    messages: texts.map((t, i) => ({
      id: `${sessionId}_${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      sourceText: `中文 ${t}`,
      englishText: t,
      createdAt: 1795000000000 + i
    }))
  }
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bilingual-store-test-'))
}

test('migrates legacy history once, then hydrates from per-session files without touching legacy storage', async () => {
  const dir = tempDir()
  let importCalls = 0
  const legacy: LegacyImportResult = {
    conversations: { a: conv('a', ['one', 'two']), 'b/odd*id': conv('b/odd*id', ['three']) },
    unreadableKeys: []
  }
  const logs: string[] = []
  const first = createConversationStore({
    dataDir: dir,
    importLegacy: async (): Promise<LegacyImportResult> => {
      importCalls++
      return legacy
    },
    log: (m) => logs.push(m)
  })
  await first.ready
  assert.equal(importCalls, 1)
  assert.equal(first.all().length, 2)
  assert.ok(fs.existsSync(path.join(dir, STORE_DIR_NAME, 'manifest.json')))
  assert.ok(fs.existsSync(path.join(dir, STORE_DIR_NAME, 'a.json')))
  // Ids that are unsafe as file names are hashed, but the id inside the file is preserved.
  assert.ok(sessionFileName('b/odd*id').startsWith('h_'))
  assert.ok(fs.existsSync(path.join(dir, STORE_DIR_NAME, sessionFileName('b/odd*id'))))

  // A change rewrites only that session's file.
  const before = fs.statSync(path.join(dir, STORE_DIR_NAME, sessionFileName('b/odd*id'))).mtimeMs
  first.set(conv('a', ['one', 'two', 'three', 'four']))
  await first.flush()
  const after = fs.statSync(path.join(dir, STORE_DIR_NAME, sessionFileName('b/odd*id'))).mtimeMs
  assert.equal(after, before, 'Unchanged sessions must not be rewritten')

  const second = createConversationStore({
    dataDir: dir,
    importLegacy: async (): Promise<LegacyImportResult> => {
      importCalls++
      return { conversations: {}, unreadableKeys: [] }
    },
    log: () => undefined
  })
  await second.ready
  assert.equal(importCalls, 1, 'Legacy import must run only once')
  assert.equal(second.get('a')?.messages.length, 4)
  assert.equal(second.get('b/odd*id')?.messages[0].sourceText, '中文 three')

  fs.rmSync(dir, { recursive: true, force: true })
})

test('retries a partial legacy import, reports unreadable keys, and quarantines corrupt session files', async () => {
  const dir = tempDir()
  let attempt = 0
  const logs: string[] = []
  const store = createConversationStore({
    dataDir: dir,
    importLegacy: async (): Promise<LegacyImportResult> => {
      attempt++
      return attempt < 3
        ? { conversations: {}, unreadableKeys: ['bilingualConvOverflowV1:x:0'] }
        : { conversations: { x: conv('x', ['ok']) }, unreadableKeys: [] }
    },
    log: (m) => logs.push(m)
  })
  await store.ready
  assert.equal(attempt, 3, 'A failed legacy read is retried before migrating')
  assert.equal(store.get('x')?.messages.length, 1)

  // Corrupt one file: the next start skips it, keeps it aside, and still loads the rest.
  fs.writeFileSync(path.join(dir, STORE_DIR_NAME, 'broken.json'), '{"version":2,"conversation":', 'utf8')
  const reopened = createConversationStore({
    dataDir: dir,
    importLegacy: async (): Promise<LegacyImportResult> => ({ conversations: {}, unreadableKeys: [] }),
    log: (m) => logs.push(m)
  })
  await reopened.ready
  assert.equal(reopened.get('x')?.messages.length, 1)
  const names = fs.readdirSync(path.join(dir, STORE_DIR_NAME))
  assert.ok(names.some((n) => n.startsWith('broken.json.corrupt-')), 'Corrupt file must be quarantined')
  assert.ok(logs.some((l) => l.includes('could not read broken.json')))

  fs.rmSync(dir, { recursive: true, force: true })
})

test('coalesces bursts of writes and persists pending changes synchronously on teardown', async () => {
  const dir = tempDir()
  const store = createConversationStore({
    dataDir: dir,
    importLegacy: async (): Promise<LegacyImportResult> => ({ conversations: {}, unreadableKeys: [] }),
    log: () => undefined,
    writeDebounceMs: 60_000
  })
  await store.ready
  for (let i = 1; i <= 50; i++) {
    store.set(conv('burst', Array.from({ length: i }, (_, k) => `m${k}`)))
  }
  store.set(conv('gone', ['x']))
  store.delete('gone')
  const file = path.join(dir, STORE_DIR_NAME, 'burst.json')
  assert.ok(!fs.existsSync(file), 'Writes are debounced, not issued per change')

  store.flushSync()
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { conversation: ConversationRecord }
  assert.equal(saved.conversation.messages.length, 50, 'Teardown flush must persist the latest state')
  assert.ok(!fs.existsSync(path.join(dir, STORE_DIR_NAME, 'gone.json')))

  fs.rmSync(dir, { recursive: true, force: true })
})

test('never marks a failed legacy import as migrated, and a closed instance stops writing', async () => {
  const dir = tempDir()
  const logs: string[] = []
  // The legacy root key cannot be read (e.g. the host cancelled calls during a worker restart).
  const failing = createConversationStore({
    dataDir: dir,
    importLegacy: async (): Promise<LegacyImportResult> => ({ conversations: {}, unreadableKeys: ['bilingualConversationsV1'] }),
    log: (m) => logs.push(m)
  })
  await failing.ready
  assert.equal(failing.persistent, false)
  failing.set(conv('new', ['written while degraded']))
  await failing.flush()
  assert.ok(!fs.existsSync(path.join(dir, STORE_DIR_NAME, 'manifest.json')), 'No manifest after a failed import')
  assert.ok(!fs.existsSync(path.join(dir, STORE_DIR_NAME, 'new.json')), 'Nothing persisted after a failed import')
  assert.equal(failing.get('new')?.messages.length, 1, 'History still works in memory')

  // Next start: the legacy data is readable again, so the migration runs for real.
  const recovered = createConversationStore({
    dataDir: dir,
    importLegacy: async (): Promise<LegacyImportResult> => ({ conversations: { a: conv('a', ['x', 'y']) }, unreadableKeys: [] }),
    log: (m) => logs.push(m)
  })
  await recovered.ready
  assert.equal(recovered.persistent, true)
  assert.equal(recovered.get('a')?.messages.length, 2)
  assert.ok(fs.existsSync(path.join(dir, STORE_DIR_NAME, 'manifest.json')))

  // A replaced instance flushes on close and then never writes again.
  recovered.set(conv('a', ['x', 'y', 'z']))
  recovered.close()
  recovered.set(conv('a', ['x', 'y', 'z', 'after close']))
  await recovered.flush()
  const saved = JSON.parse(fs.readFileSync(path.join(dir, STORE_DIR_NAME, 'a.json'), 'utf8')) as {
    conversation: ConversationRecord
  }
  assert.equal(saved.conversation.messages.length, 3, 'Writes after close() must not reach disk')

  fs.rmSync(dir, { recursive: true, force: true })
})
