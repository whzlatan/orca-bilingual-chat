// HTML panel entry (`contributes.panels[0].entry`). Orca transpiles this file and wraps it in a page; the
// panel runs with `whenHidden: "keep"`, so it stays alive (scroll position, drafts, caches) while hidden.
import type { PluginRequests } from 'orca'
import '../protocol'
import { createController, type Bridge, type Prefs } from './controller'
import { createInitialState, createStore, type TabId } from './state'
import { PANEL_CSS } from './styles'
import { mountView } from './view'

const PREFS_KEY = 'htmlPanelPrefsV1'

function isTab(v: unknown): v is TabId {
  return v === 'chat' || v === 'history' || v === 'settings'
}

async function loadPrefs(): Promise<Partial<Prefs>> {
  try {
    const raw = (await Promise.race([
      orca.storage.get(PREFS_KEY),
      new Promise((r) => setTimeout(() => r(null), 600))
    ])) as Partial<Prefs> | null
    if (!raw || typeof raw !== 'object') return {}
    return {
      tab: isTab(raw.tab) ? raw.tab : undefined,
      autoFollow: typeof raw.autoFollow === 'boolean' ? raw.autoFollow : undefined,
      newAgent: typeof raw.newAgent === 'string' ? raw.newAgent : undefined
    }
  } catch {
    return {}
  }
}

let prefsTimer: ReturnType<typeof setTimeout> | null = null
function savePrefsDebounced(prefs: Prefs): void {
  if (prefsTimer) clearTimeout(prefsTimer)
  prefsTimer = setTimeout(() => {
    prefsTimer = null
    void orca.storage.set(PREFS_KEY, prefs).catch(() => undefined)
  }, 400)
}

const bridge: Bridge = {
  request(name, input, options) {
    const call = orca.plugin.request as unknown as (
      n: keyof PluginRequests,
      i?: unknown,
      o?: { timeoutMs?: number }
    ) => Promise<never>
    return input === undefined && options === undefined ? call(name) : call(name, input ?? undefined, options)
  },
  onStateUpdated(handler) {
    const sub = orca.plugin.on('bilingual.stateUpdated', handler)
    return () => sub.dispose()
  },
  onWorkspaceChanged(handler) {
    const sub = orca.on('workspace.changed', () => handler())
    return () => sub.dispose()
  },
  savePrefs: savePrefsDebounced
}

async function boot(): Promise<void> {
  const style = document.createElement('style')
  style.textContent = PANEL_CSS
  document.head.append(style)
  document.documentElement.lang = orca.locale || 'zh-CN'

  const root = document.createElement('div')
  document.body.replaceChildren(root)

  const prefs = await loadPrefs()
  const store = createStore(createInitialState(prefs))
  const controller = createController(store, bridge)
  mountView(root, store, controller, {
    openExternal(url) {
      void orca.shell?.openExternal(url).catch(() => undefined)
    },
    async copyText(text) {
      try {
        const res = await orca.plugin.request('bilingual.copyText', { text })
        return res.copied
      } catch {
        return false
      }
    }
  })
  controller.start()

  // The page is kept while hidden; it reports hidden/shown through visibility and its own size.
  let visible = true
  const checkVisible = () => {
    const now = document.visibilityState === 'visible' && window.innerWidth > 0 && window.innerHeight > 0
    if (now !== visible) {
      visible = now
      controller.setVisible(now)
    }
  }
  document.addEventListener('visibilitychange', checkVisible)
  window.addEventListener('resize', checkVisible)
  window.addEventListener('pagehide', () => controller.dispose())
}

void boot()
