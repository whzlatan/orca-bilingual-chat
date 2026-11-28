// Bridge to local `orca` CLI for Native Chat session discovery (local + paired servers),
// launch, pure-English prompt delivery (`orchestration send --from user`), structured reading,
// publisher-agnostic plugin panel opening, and offline test/check stand-in isolation.
import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SessionSummary } from './protocol'
import { sanitizeSensitiveText } from './translator'

export const PLUGIN_ID = 'bilingual-chat'
export const PANEL_ID = 'bilingual-chat'

export type ReadChatEntry = {
  kind: string
  role?: string
  text?: string
  name?: string
  state?: string
}

export type ReadSessionResult = {
  orcaSessionId: string
  kind: 'chat' | 'terminal'
  agent: string
  state?: string
  entries: ReadChatEntry[]
}

export type ActiveWorktreeInfo = {
  environment: string
  worktreeId: string | null
  displayName: string | null
  selector?: string
  cwd?: string
  activeSessionIds: string[]
  /** Per-session `activity.unread` map from `worktree ps` so Worker detects native tab read transitions (`true -> false`). */
  unreadBySession?: Record<string, boolean>
}

export type InstalledPluginRow = {
  pluginKey?: string
  status?: string
  isDev?: boolean
  panels?: { id?: string }[]
}

export type OrcaCliAdapter = {
  listSessions(): Promise<SessionSummary[]>
  getActiveWorktreeInfo(): Promise<ActiveWorktreeInfo | null>
  readSession(sessionId: string, limit?: number, environment?: string): Promise<ReadSessionResult>
  launchChat(params: {
    agent: string
    englishPrompt: string
    environment?: string
    worktreeSelector?: string
  }): Promise<{ sessionId: string; environment: string }>
  sendToChat(params: {
    sessionId: string
    englishPrompt: string
    environment?: string
  }): Promise<void>
  openPluginPanel(pluginKeyOrId: string, panelId: string): Promise<void>
}

function getCurrentModulePath(): string {
  try {
    return fileURLToPath(import.meta.url)
  } catch {
    return ''
  }
}

/**
 * Extracts `<publisher>.<pluginId>` when the plugin is installed inside Orca's `<userData>/plugins/<publisher>.<id>/`
 * directory (for example `.../orca/plugins/acme.bilingual-chat/src/orca-cli.ts`).
 */
export function detectPluginKeyFromPath(
  modulePath: string,
  pluginId = PLUGIN_ID
): string | null {
  if (!modulePath) return null
  const normalized = modulePath.replace(/\\/g, '/')
  const escapedId = pluginId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`/plugins/([a-z0-9][a-z0-9-]*\\.${escapedId})(?:/|$)`, 'i')
  const match = re.exec(normalized)
  return match ? match[1] : null
}

/**
 * Selects the runtime `pluginKey` (`<publisher>.bilingual-chat` or `local.bilingual-chat`) without hardcoding `local.`.
 */
export function selectInstalledPluginKey(
  plugins: readonly InstalledPluginRow[],
  pluginId = PLUGIN_ID,
  panelId = PANEL_ID,
  options?: { modulePath?: string }
): string {
  const fromPath = detectPluginKeyFromPath(options?.modulePath ?? '', pluginId)
  if (fromPath) {
    const exactInList = plugins.find(
      (p) => p.pluginKey?.toLowerCase() === fromPath.toLowerCase() && p.status !== 'disabled'
    )
    if (exactInList?.pluginKey) return exactInList.pluginKey
    if (plugins.length === 0) return fromPath
  }

  const candidates = plugins.filter((p) => {
    const key = p.pluginKey ?? ''
    const matchesId = key === pluginId || key.endsWith(`.${pluginId}`)
    if (!matchesId) return false
    if (Array.isArray(p.panels) && p.panels.length > 0) {
      return p.panels.some((panel) => panel.id === panelId)
    }
    return true
  })

  const enabled = candidates.filter((p) => p.status !== 'disabled')
  const pool = enabled.length > 0 ? enabled : candidates

  if (fromPath) {
    const nonDev = pool.find((p) => !p.isDev && p.pluginKey)
    if (nonDev?.pluginKey) return nonDev.pluginKey
  } else if (options?.modulePath) {
    // Running outside `<userData>/plugins/<publisher>.<id>` (e.g. a dev-loaded folder)
    const devMatch = pool.find((p) => p.isDev && p.pluginKey)
    if (devMatch?.pluginKey) return devMatch.pluginKey
  }

  const running = pool.find((p) => p.status === 'running' && p.pluginKey)
  if (running?.pluginKey) return running.pluginKey
  if (pool[0]?.pluginKey) return pool[0].pluginKey

  return fromPath ?? `local.${pluginId}`
}

/**
 * Detects offline validation / test processes (`orca plugin check`, `orca plugin test`, `orca plugin shot --scenario`)
 * so default `activate(orca)` never spawns real `orca.exe` or touches live chats during offline checks.
 */
export function isOfflineCheckProcess(
  argv: readonly string[] = process.argv,
  execArgv: readonly string[] = process.execArgv,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (env.ORCA_BILINGUAL_OFFLINE === '1') return true
  if (env.ORCA_BILINGUAL_OFFLINE === '0') return false
  if (execArgv.some((arg) => arg === '--test' || arg.startsWith('--test-'))) return true

  const normalizedArgs = argv.map((a) => a.replace(/\\/g, '/').toLowerCase())
  for (let i = 0; i < normalizedArgs.length; i++) {
    const cur = normalizedArgs[i]
    const next = normalizedArgs[i + 1] ?? ''
    if (cur === 'plugin' && (next === 'check' || next === 'test')) {
      return true
    }
    if (cur === '--scenario' || cur.includes('plugin-check') || cur.includes('plugin-test')) {
      return true
    }
  }
  return false
}

/** Pure in-memory no-op CLI adapter used automatically when running under `orca plugin check` / offline tests. */
export function createNoopOrcaCliAdapter(): OrcaCliAdapter {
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
      throw new Error('Offline check stand-in CLI does not launch real chats.')
    },
    async sendToChat() {
      throw new Error('Offline check stand-in CLI does not send to real chats.')
    },
    async openPluginPanel() {}
  }
}

/**
 * Writes an English prompt into a private `0700` temp directory as a `0600` file, returning a deterministic
 * `cleanup()` callback that wipes and removes both file and directory.
 */
export function writeSecureTempPromptFile(
  englishPrompt: string,
  baseTmpDir = os.tmpdir()
): {
  dirPath: string
  filePath: string
  cleanup: () => void
} {
  const dirPath = fs.mkdtempSync(path.join(baseTmpDir, 'orca-bilingual-'))
  try {
    fs.chmodSync(dirPath, 0o700)
  } catch {
    // Windows ACLs ignore POSIX mode bits; user temp folder ACL already isolates per OS user
  }
  const filePath = path.join(dirPath, 'prompt.txt')
  fs.writeFileSync(filePath, englishPrompt, { encoding: 'utf8', mode: 0o600 })
  try {
    fs.chmodSync(filePath, 0o600)
  } catch {
    // Best-effort on platforms without POSIX chmod
  }

  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath)
      }
    } catch {
      // Fall through to recursive directory removal
    }
    try {
      fs.rmSync(dirPath, { recursive: true, force: true })
    } catch {
      // Ignore cleanup race if OS already removed temp dir
    }
  }

  return { dirPath, filePath, cleanup }
}

/** Synthesizes standard user env vars that Orca's isolated plugin worker strips (`APPDATA`, etc.). */
function buildOrcaChildEnv(binPath: string): NodeJS.ProcessEnv {
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir()
  const tmp = process.env.TEMP || process.env.TMP || os.tmpdir()
  const binDir = path.dirname(binPath)

  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
    const basePath =
      process.env.PATH ||
      process.env.Path ||
      `${binDir};${path.join(sysRoot, 'System32')};${sysRoot}`
    return {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: appData,
      LOCALAPPDATA: localAppData,
      SystemRoot: sysRoot,
      windir: sysRoot,
      TEMP: tmp,
      TMP: tmp,
      PATH: basePath.includes(binDir) ? basePath : `${binDir};${basePath}`
    }
  }

  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, '.config')
  const basePath = process.env.PATH || `/usr/local/bin:/usr/bin:/bin`
  return {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: xdgConfig,
    TMPDIR: tmp,
    PATH: basePath.includes(binDir) ? basePath : `${binDir}:${basePath}`
  }
}

/** Resolves `orca.exe` (never `orca.cmd`, which refuses `orchestration send` on Windows). */
export function resolveOrcaBinary(): string {
  const envCmd = process.env.ORCA_CLI_COMMAND?.trim()
  if (envCmd && !envCmd.toLowerCase().endsWith('.cmd')) {
    return envCmd
  }
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir()
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    const candidates = [
      path.join(path.dirname(process.execPath), 'resources', 'bin', 'orca.exe'),
      path.join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
    ]
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate
    }
    return 'orca.exe'
  }
  return envCmd || 'orca'
}

function runOrcaJson<T>(args: string[], timeoutMs = 20000, cwd?: string): Promise<T> {
  const bin = resolveOrcaBinary()
  const childEnv = buildOrcaChildEnv(bin)
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        env: childEnv,
        cwd: cwd && fs.existsSync(cwd) ? cwd : undefined
      },
      (err, stdout, stderr) => {
        const text = (stdout || '').trim()
        if (text) {
          try {
            const parsed = JSON.parse(text) as {
              ok?: boolean
              result?: T
              error?: { code?: string; message?: string }
            }
            if (parsed.ok === false) {
              const msg =
                parsed.error?.message ||
                `orca ${args[0]} failed (${parsed.error?.code || 'error'})`
              reject(new Error(sanitizeSensitiveText(msg, 220)))
              return
            }
            if (parsed.result !== undefined) {
              resolve(parsed.result)
              return
            }
          } catch {
            // Fall through to error handling below
          }
        }
        if (err) {
          const rawErr = (stderr || err.message || `orca ${args[0]} failed`).trim()
          reject(new Error(sanitizeSensitiveText(rawErr, 220)))
          return
        }
        reject(new Error(`Unexpected empty JSON output from orca ${args[0]}`))
      }
    )
  })
}

function extractSessionIdFromHandle(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const trimmed = raw.trim()
  if (trimmed.startsWith('orca_session_id:')) {
    return trimmed.slice('orca_session_id:'.length)
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(trimmed)) {
    return trimmed
  }
  return null
}

export function createOrcaCliAdapter(options?: { modulePath?: string }): OrcaCliAdapter {
  const selfModulePath = options?.modulePath ?? getCurrentModulePath()
  let cachedEnvs: { names: string[]; expiresAt: number } = { names: ['local'], expiresAt: 0 }
  const sessionEnvCache = new Map<string, string>()

  async function getEnvironmentNames(): Promise<string[]> {
    if (Date.now() < cachedEnvs.expiresAt) {
      return cachedEnvs.names
    }
    try {
      const res = await runOrcaJson<{
        environments?: { name?: string; id?: string }[]
      }>(['environment', 'list', '--json'], 2500)
      const extras = (res.environments ?? [])
        .map((e) => (e.name || e.id || '').trim())
        .filter((name) => Boolean(name) && name !== 'local')
      const names = ['local', ...Array.from(new Set(extras))]
      cachedEnvs = { names, expiresAt: Date.now() + 15000 }
      return names
    } catch {
      return ['local']
    }
  }

  async function listSessionsForEnv(envName: string): Promise<SessionSummary[]> {
    const res = await runOrcaJson<{
      agents?: {
        orcaSessionId?: string
        kind?: string
        agent?: string
        state?: string
        workspace?: string
        worktreeId?: string | null
        title?: string
        updatedAt?: number
      }[]
    }>(['agent', 'list', '--environment', envName, '--json'], 3500)

    const rows = Array.isArray(res.agents) ? res.agents : []
    return rows
      .filter((r): r is Required<Pick<typeof r, 'orcaSessionId'>> & typeof r =>
        Boolean(r.orcaSessionId)
      )
      .map((r) => {
        sessionEnvCache.set(r.orcaSessionId, envName)
        return {
          orcaSessionId: r.orcaSessionId,
          environment: envName,
          kind: r.kind === 'terminal' ? 'terminal' : 'chat',
          agent: r.agent || 'agent',
          state: r.state || 'waiting',
          workspace: r.workspace || '~',
          worktreeId: r.worktreeId ?? null,
          title: r.title || '(Untitled Session)',
          updatedAt: typeof r.updatedAt === 'number' ? r.updatedAt : Date.now(),
          isFocusedWorkspace: false
        }
      })
  }

  async function queryWorktreePsForEnv(envName: string): Promise<ActiveWorktreeInfo | null> {
    try {
      const res = await runOrcaJson<{
        worktrees?: {
          isActive?: boolean
          worktreeId?: string
          displayName?: string
          path?: string
          address?: { worktree?: string } | null
          agents?: {
            orcaSessionId?: string
            updatedAt?: number
            activity?: { unread?: boolean } | null
          }[]
        }[]
      }>(['worktree', 'ps', '--environment', envName, '--json'], 3500)

      const rows = Array.isArray(res.worktrees) ? res.worktrees : []
      const active = rows.find((w) => w.isActive)
      if (!active) return null

      const unreadBySession: Record<string, boolean> = {}
      const sortedAgents = [...(active.agents ?? [])]
        .filter(
          (
            a
          ): a is {
            orcaSessionId: string
            updatedAt?: number
            activity?: { unread?: boolean } | null
          } => Boolean(a.orcaSessionId)
        )
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))

      for (const ag of sortedAgents) {
        if (typeof ag.activity?.unread === 'boolean') {
          unreadBySession[ag.orcaSessionId] = ag.activity.unread
        }
      }

      return {
        environment: envName,
        worktreeId: active.worktreeId ?? null,
        displayName: active.displayName ?? null,
        selector: active.address?.worktree,
        cwd: envName === 'local' ? active.path : undefined,
        activeSessionIds: sortedAgents.map((a) => a.orcaSessionId),
        unreadBySession
      }
    } catch {
      return null
    }
  }

  async function readSessionOnEnv(
    sessionId: string,
    limit: number,
    envName: string
  ): Promise<ReadSessionResult> {
    const target = sessionId.startsWith('orca_session_id:')
      ? sessionId
      : `orca_session_id:${sessionId}`
    const res = await runOrcaJson<{
      orcaSessionId?: string
      kind?: string
      agent?: string
      state?: string
      entries?: ReadChatEntry[]
    }>([
      'agent',
      'read',
      target,
      '--environment',
      envName,
      '--limit',
      String(Math.min(Math.max(limit, 1), 100)),
      '--json'
    ])

    sessionEnvCache.set(sessionId, envName)
    return {
      orcaSessionId: res.orcaSessionId || sessionId,
      kind: res.kind === 'terminal' ? 'terminal' : 'chat',
      agent: res.agent || 'agent',
      state: res.state,
      entries: Array.isArray(res.entries) ? res.entries : []
    }
  }

  return {
    async listSessions(): Promise<SessionSummary[]> {
      const envNames = await getEnvironmentNames()
      const settled = await Promise.allSettled(envNames.map((env) => listSessionsForEnv(env)))
      const merged: SessionSummary[] = []
      for (const item of settled) {
        if (item.status === 'fulfilled') {
          merged.push(...item.value)
        }
      }
      return merged.sort((a, b) => b.updatedAt - a.updatedAt)
    },

    async getActiveWorktreeInfo(): Promise<ActiveWorktreeInfo | null> {
      const envNames = await getEnvironmentNames()
      const settled = await Promise.allSettled(envNames.map((env) => queryWorktreePsForEnv(env)))
      for (const item of settled) {
        if (item.status === 'fulfilled' && item.value) {
          return item.value
        }
      }
      return null
    },

    async readSession(
      sessionId: string,
      limit = 60,
      environment?: string
    ): Promise<ReadSessionResult> {
      const primaryEnv = environment || sessionEnvCache.get(sessionId) || 'local'
      try {
        return await readSessionOnEnv(sessionId, limit, primaryEnv)
      } catch (primaryErr) {
        if (!environment && !sessionEnvCache.has(sessionId) && /no agent/i.test(String(primaryErr))) {
          const envs = await getEnvironmentNames()
          for (const altEnv of envs) {
            if (altEnv === primaryEnv) continue
            try {
              return await readSessionOnEnv(sessionId, limit, altEnv)
            } catch {
              // Continue checking remaining paired environments
            }
          }
        }
        throw primaryErr
      }
    },

    async launchChat({
      agent,
      englishPrompt,
      environment,
      worktreeSelector
    }): Promise<{ sessionId: string; environment: string }> {
      const activeInfo = await this.getActiveWorktreeInfo()
      const targetEnv = environment || activeInfo?.environment || 'local'
      const selector = worktreeSelector || activeInfo?.selector
      const before = await listSessionsForEnv(targetEnv).catch(() => [] as SessionSummary[])
      const beforeIds = new Set(before.map((s) => s.orcaSessionId))

      const args = [
        'agent',
        'launch',
        '--environment',
        targetEnv,
        '--surface',
        'chat',
        '--agent',
        agent,
        '--prompt',
        englishPrompt,
        '--focus',
        '--json'
      ]
      if (selector) {
        args.push('--worktree', selector)
      }

      const res = await runOrcaJson<Record<string, unknown>>(
        args,
        30000,
        targetEnv === 'local' ? activeInfo?.cwd : undefined
      )

      const launchObj = (res.launch ?? res) as Record<string, unknown>
      const outcomeObj = (launchObj.outcome ?? {}) as Record<string, unknown>
      const directId =
        extractSessionIdFromHandle(res.sessionId) ||
        extractSessionIdFromHandle(launchObj.sessionId) ||
        extractSessionIdFromHandle(outcomeObj.sessionId) ||
        extractSessionIdFromHandle(outcomeObj.orcaSessionId) ||
        extractSessionIdFromHandle(outcomeObj.handle)

      if (directId) {
        sessionEnvCache.set(directId, targetEnv)
        return { sessionId: directId, environment: targetEnv }
      }

      for (let attempt = 0; attempt < 8; attempt++) {
        const after = await listSessionsForEnv(targetEnv).catch(() => [] as SessionSummary[])
        const created = after.find((s) => !beforeIds.has(s.orcaSessionId) && s.kind === 'chat')
        if (created) {
          sessionEnvCache.set(created.orcaSessionId, targetEnv)
          return { sessionId: created.orcaSessionId, environment: targetEnv }
        }
        await new Promise((r) => setTimeout(r, 400))
      }

      throw new Error('已启动原生 Chat，但暂未获取到新会话 ID，请点击“刷新会话”选择它。')
    },

    async sendToChat({ sessionId, englishPrompt, environment }): Promise<void> {
      const envName = environment || sessionEnvCache.get(sessionId) || 'local'
      const temp = writeSecureTempPromptFile(englishPrompt)
      try {
        const target = sessionId.startsWith('orca_session_id:')
          ? sessionId
          : `orca_session_id:${sessionId}`
        await runOrcaJson(
          [
            'orchestration',
            'send',
            '--environment',
            envName,
            '--from',
            'user',
            '--to',
            target,
            '--subject',
            'User Request',
            '--body-file',
            temp.filePath,
            '--json'
          ],
          20000
        )
      } finally {
        temp.cleanup()
      }
    },

    async openPluginPanel(pluginKeyOrId: string, panelId: string): Promise<void> {
      let resolvedPluginKey = pluginKeyOrId
      if (!pluginKeyOrId.includes('.')) {
        const fromPath = detectPluginKeyFromPath(selfModulePath, pluginKeyOrId)
        const listed = await runOrcaJson<{ plugins?: InstalledPluginRow[] }>(
          ['plugin', 'list', '--environment', 'local', '--json'],
          5000
        ).catch(() => ({ plugins: [] as InstalledPluginRow[] }))
        resolvedPluginKey = selectInstalledPluginKey(
          listed.plugins ?? [],
          pluginKeyOrId,
          panelId,
          { modulePath: selfModulePath }
        )
        if (!resolvedPluginKey && fromPath) {
          resolvedPluginKey = fromPath
        }
      }
      await runOrcaJson(
        ['plugin', 'open', resolvedPluginKey, '--panel', panelId, '--environment', 'local', '--json'],
        10000
      )
    }
  }
}
