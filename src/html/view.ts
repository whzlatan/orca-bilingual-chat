// DOM view for the HTML panel. Hand-written and incremental: state changes are batched into one render per
// animation frame, each region re-renders only when the state it shows changed, and message cards are
// keyed by id so new replies are appended without rebuilding (or re-rendering Markdown for) the rest.
import type { BilingualMessage } from '../protocol'
import { LOCAL_HY_MT_MODEL, type Controller } from './controller'
import { renderMarkdown } from './markdown'
import {
  buildSessionOptions,
  formatRelativeTime,
  historyList,
  isModelWorking,
  type AppState,
  type Store,
  type TabId
} from './state'

export type ViewDeps = {
  openExternal(url: string): void
  copyText(text: string): Promise<boolean>
}

type Child = Node | string | null | undefined | false
type Props = Record<string, unknown>

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props?: Props | null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue
      if (key === 'class') node.className = String(value)
      else if (key === 'text') node.textContent = String(value)
      else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value as EventListener)
      } else if (key in node && typeof value !== 'string') {
        ;(node as unknown as Record<string, unknown>)[key] = value
      } else node.setAttribute(key, value === true ? '' : String(value))
    }
  }
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue
    node.append(typeof c === 'string' ? document.createTextNode(c) : c)
  }
  return node
}

const spinner = () => h('span', { class: 'spinner', 'aria-hidden': 'true' })

function replaceChildren(parent: Element, ...children: Child[]): void {
  parent.replaceChildren(...(children.filter(Boolean) as (Node | string)[]))
}

/** True when any of `keys` differs between two states (by reference). */
function changed(a: AppState, b: AppState | null, keys: (keyof AppState)[]): boolean {
  if (!b) return true
  return keys.some((k) => a[k] !== b[k])
}

const NEAR_BOTTOM_PX = 120

type Card = { el: HTMLElement; text: string; truncated: boolean; hydrating: boolean; loaded: number }

export function mountView(root: HTMLElement, store: Store, ctrl: Controller, deps: ViewDeps): () => void {
  // ---------- Static skeleton ----------
  const tabButtons: Record<TabId, HTMLButtonElement> = {
    chat: h('button', { class: 'tab-btn', role: 'tab', text: '对话', onclick: () => ctrl.setTab('chat') }),
    history: h('button', { class: 'tab-btn', role: 'tab', text: '历史记录', onclick: () => ctrl.setTab('history') }),
    settings: h('button', { class: 'tab-btn', role: 'tab', text: '翻译设置', onclick: () => ctrl.setTab('settings') })
  }
  const banners = h('div', { class: 'banners', 'aria-live': 'polite' })

  // Chat view
  const chatTop = h('div', { class: 'chat-top' })
  const outHead = h('div', { class: 'out-head' })
  const loadEarlierBox = h('div', { class: 'load-earlier' })
  const msgList = h('div', { class: 'msg-list' })
  const emptyBox = h('div', { class: 'empty' })
  const messages = h('div', { class: 'messages', tabindex: '0', 'aria-label': '对话输出' }, loadEarlierBox, emptyBox, msgList)
  const jumpBtn = h('button', { class: 'btn sm primary jump', text: '↓ 有新消息', hidden: true })
  const messagesWrap = h('div', { class: 'messages-wrap' }, messages, jumpBtn)
  const handoffBox = h('div', { class: 'handoff', hidden: true })
  const textarea = h('textarea', { rows: 3, 'aria-label': '输入内容' })
  const sendBtn = h('button', { class: 'btn primary' })
  const deleteBtn = h('button', { class: 'btn sm ghost danger', text: '清空此记录', title: '只删除侧边栏中的本地历史记录，不会关闭原生 Chat' })
  const hint = h('span', { class: 'hint', text: 'Ctrl+Enter 发送 · 支持 ``` 代码块保护' })
  const composer = h('div', { class: 'composer' }, textarea, h('div', { class: 'row between' }, h('div', { class: 'row' }, sendBtn, hint), deleteBtn))
  const chatView = h('section', { class: 'view', role: 'tabpanel' }, chatTop, outHead, messagesWrap, handoffBox, composer)

  // History and settings views
  const historyView = h('section', { class: 'view view-scroll', role: 'tabpanel' })
  const settingsView = h('section', { class: 'view view-scroll', role: 'tabpanel' })
  const views: Record<TabId, HTMLElement> = { chat: chatView, history: historyView, settings: settingsView }

  root.replaceChildren(
    h('div', { class: 'app' },
      h('div', { class: 'topbar' }, h('span', { class: 'title', text: '双语 Agent 助手' }), h('span', { class: 'badge accent', text: '100% EN Context' })),
      h('nav', { class: 'tabs', role: 'tablist' }, tabButtons.chat, tabButtons.history, tabButtons.settings),
      banners,
      chatView,
      historyView,
      settingsView
    )
  )

  // ---------- Events (delegated, wired once) ----------
  textarea.addEventListener('input', () => {
    ctrl.setDraft(store.get().selectedSessionId, textarea.value)
    autoGrow()
  })
  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      void ctrl.send()
    }
  })
  sendBtn.addEventListener('click', () => void ctrl.send())
  deleteBtn.addEventListener('click', () => void ctrl.deleteHistory(store.get().selectedSessionId))
  jumpBtn.addEventListener('click', () => scrollToBottom())
  messages.addEventListener('scroll', () => {
    if (isNearBottom()) jumpBtn.hidden = true
  }, { passive: true })
  messages.addEventListener('click', (e) => {
    const target = e.target as Element
    const link = target.closest('a')
    if (link) {
      e.preventDefault()
      const url = link.getAttribute('data-external')
      if (url) deps.openExternal(url)
      return
    }
    const action = target.closest<HTMLElement>('[data-action]')
    if (!action) return
    const sid = store.get().selectedSessionId
    if (action.dataset.action === 'hydrate' && action.dataset.id) void ctrl.hydrateMessage(sid, action.dataset.id)
    if (action.dataset.action === 'load-earlier') void ctrl.loadEarlier(sid)
    if (action.dataset.action === 'copy-code') {
      const code = action.closest('pre')?.querySelector('code')?.textContent ?? ''
      void deps.copyText(code).then((ok) => {
        action.textContent = ok ? '已复制' : '复制失败'
        setTimeout(() => (action.textContent = '复制'), 1200)
      })
    }
  })

  function autoGrow(): void {
    textarea.style.height = 'auto'
    textarea.style.height = `${Math.min(textarea.scrollHeight + 2, Math.round(window.innerHeight * 0.4))}px`
  }

  // ---------- Scrolling ----------
  function isNearBottom(): boolean {
    return messages.scrollHeight - messages.scrollTop - messages.clientHeight < NEAR_BOTTOM_PX
  }
  let settleToken = 0
  function scrollToBottom(): void {
    jumpBtn.hidden = true
    // Cards render (and learn their real height) only as they come into view (content-visibility), so
    // the bottom moves while we get there: keep jumping for a few frames until it holds.
    const token = ++settleToken
    let frames = 0
    const step = () => {
      if (token !== settleToken) return
      messages.scrollTop = messages.scrollHeight
      if (++frames < 8 && messages.scrollHeight - messages.scrollTop - messages.clientHeight > 2) {
        requestAnimationFrame(step)
      } else if (frames < 3) {
        requestAnimationFrame(step)
      }
    }
    step()
  }

  // ---------- Message list (keyed, incremental) ----------
  const cards = new Map<string, Card>()
  let listSessionId: string | null = null

  // Markdown is rendered lazily: a card starts with a short plain-text preview and gets its full Markdown
  // when it comes within ~2 screens of view. Opening or switching to a long history costs the same as a
  // short one; scrolling up renders the rest just ahead of the reader.
  const pendingMarkdown = new WeakMap<Element, string>()
  const markdownObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        const md = entry.target as HTMLElement
        const text = pendingMarkdown.get(md)
        markdownObserver.unobserve(md)
        if (text === undefined) continue
        pendingMarkdown.delete(md)
        paintMarkdown(md, text)
      }
    },
    { root: messages, rootMargin: '1600px 0px' }
  )

  function paintMarkdown(md: HTMLElement, text: string): void {
    md.innerHTML = renderMarkdown(text)
    md.classList.remove('pending')
    for (const pre of Array.from(md.querySelectorAll('pre'))) {
      pre.append(h('button', { class: 'btn sm copy-code', 'data-action': 'copy-code', text: '复制', type: 'button' }))
    }
  }

  /** Stops watching the Markdown body currently inside a card (before it is replaced or removed). */
  function forgetMarkdown(cardEl: Element): void {
    const old = cardEl.querySelector('.md')
    if (old) {
      markdownObserver.unobserve(old)
      pendingMarkdown.delete(old)
    }
  }

  function fillCardBody(card: Card, msg: BilingualMessage, hydrating: boolean): void {
    const md = h('div', { class: 'md pending' })
    md.textContent = msg.sourceText.length > 600 ? `${msg.sourceText.slice(0, 600)}…` : msg.sourceText
    pendingMarkdown.set(md, msg.sourceText)
    markdownObserver.observe(md)
    const parts: Node[] = [
      h('div', { class: 'msg-meta' },
        h('span', { class: 'who', text: msg.role === 'user' ? '我' : 'Agent' }),
        h('time', { 'data-ts': String(msg.createdAt), text: formatRelativeTime(msg.createdAt) })
      ),
      md
    ]
    if (msg.sourceTruncated) {
      const loaded = msg.loadedSourceChars ?? msg.sourceText.length
      const total = msg.totalSourceChars ?? msg.sourceText.length
      const pct = total > 0 ? Math.min(99, Math.max(1, Math.round((loaded / total) * 100))) : 100
      parts.push(
        h('div', { class: 'msg-trunc' },
          h('span', { text: `长消息预览：已加载 ${pct}%（完整内容保存在本地）` }),
          hydrating
            ? h('span', { class: 'row' }, spinner(), '加载中…')
            : h('button', { class: 'btn sm', 'data-action': 'hydrate', 'data-id': msg.id, text: '加载完整内容', type: 'button' })
        )
      )
    }
    forgetMarkdown(card.el)
    card.el.replaceChildren(...parts)
    card.text = msg.sourceText
    card.truncated = Boolean(msg.sourceTruncated)
    card.hydrating = hydrating
    card.loaded = msg.loadedSourceChars ?? msg.sourceText.length
  }

  function renderMessages(st: AppState, prev: AppState | null): void {
    const sid = st.selectedSessionId
    const conv = sid === 'new' ? undefined : st.conversations[sid]
    const list = conv?.messages ?? []
    const sessionChanged = sid !== listSessionId
    const sameData =
      !sessionChanged && prev && prev.conversations[sid] === conv && prev.hydrating === st.hydrating &&
      prev.loadingPage === st.loadingPage && prev.loadingInitial === st.loadingInitial
    if (sameData) return

    if (sessionChanged) {
      markdownObserver.disconnect()
      msgList.replaceChildren()
      cards.clear()
      listSessionId = sid
    }

    const wasNearBottom = isNearBottom()
    const firstBefore = msgList.firstElementChild
    const heightBefore = messages.scrollHeight
    const lastIdBefore = (msgList.lastElementChild as HTMLElement | null)?.dataset.id

    // Remove cards that left the window, then create/update/reorder in message order.
    const wanted = new Set(list.map((m) => m.id))
    for (const [id, card] of cards) {
      if (!wanted.has(id)) {
        forgetMarkdown(card.el)
        card.el.remove()
        cards.delete(id)
      }
    }
    list.forEach((msg, i) => {
      const hydrating = st.hydrating.includes(`${sid}:${msg.id}`)
      let card = cards.get(msg.id)
      if (!card) {
        card = { el: h('article', { class: `msg ${msg.role}`, 'data-id': msg.id }), text: '', truncated: false, hydrating: false, loaded: 0 }
        cards.set(msg.id, card)
        fillCardBody(card, msg, hydrating)
      } else if (
        card.text !== msg.sourceText ||
        card.truncated !== Boolean(msg.sourceTruncated) ||
        card.hydrating !== hydrating
      ) {
        fillCardBody(card, msg, hydrating)
      }
      if (msgList.children[i] !== card.el) msgList.insertBefore(card.el, msgList.children[i] ?? null)
    })

    // Pager for history the worker has not sent yet.
    const hasEarlier = Boolean(conv?.hasEarlierMessages) && (conv?.windowStartIndex ?? 0) > 0
    const pageLoading = st.loadingPage.includes(sid)
    replaceChildren(
      loadEarlierBox,
      hasEarlier
        ? h('button', { class: 'btn sm', 'data-action': 'load-earlier', disabled: pageLoading, type: 'button' },
            pageLoading ? '正在加载更早记录…' : `加载更早历史消息（还有 ${conv?.windowStartIndex ?? 0} 条）`)
        : null
    )

    // Empty / loading states.
    if (list.length > 0) {
      emptyBox.hidden = true
    } else {
      emptyBox.hidden = false
      const live = st.sessions.find((x) => x.orcaSessionId === sid)
      if (st.loadingInitial || pageLoading) {
        replaceChildren(emptyBox, h('div', { class: 'loading' }, spinner(), st.loadingInitial ? '正在连接后台翻译服务…' : '正在加载会话历史…'))
      } else if (sid === 'new') {
        replaceChildren(emptyBox, h('div', { class: 'head', text: '准备就绪：纯英文隔离对话' }),
          h('div', { class: 'muted small', text: '在下方输入内容并发送，插件会先用 Qwen-MT 译成纯英文，再启动原生 Chat，模型全程不接触源语言。' }))
      } else if (live?.isBot) {
        replaceChildren(emptyBox, h('div', { class: 'head', text: 'Bot 会话：译后粘贴交接 + 自动回译' }),
          h('div', { class: 'muted small', text: '输入母语后，插件会译成纯英文并复制，供你粘贴到原生 Bot 输入框发送；Bot 的英文回复会自动译回母语。' }))
      } else {
        replaceChildren(emptyBox, h('div', { class: 'head', text: '暂无记录' }),
          h('div', { class: 'muted small', text: '点击上方“同步”可翻译已有回复，或在下方继续输入。' }))
      }
    }

    // Scroll: jump to the newest message on open/switch; keep the reader's place otherwise.
    const firstAfter = msgList.firstElementChild
    const lastIdAfter = (msgList.lastElementChild as HTMLElement | null)?.dataset.id
    if (sessionChanged || !prev || prev.loadingInitial) {
      scrollToBottom()
    } else if (firstBefore && firstAfter !== firstBefore && firstBefore.isConnected && lastIdAfter === lastIdBefore) {
      // Older messages were prepended above: keep what the reader was looking at in place.
      messages.scrollTop += messages.scrollHeight - heightBefore
    } else if (lastIdAfter !== lastIdBefore) {
      if (wasNearBottom) scrollToBottom()
      else jumpBtn.hidden = false
    }
  }

  // ---------- Other regions ----------
  function renderTabs(st: AppState): void {
    for (const [id, btn] of Object.entries(tabButtons) as [TabId, HTMLButtonElement][]) {
      btn.setAttribute('aria-selected', String(st.tab === id))
      views[id].classList.toggle('active', st.tab === id)
    }
  }

  function renderBanners(st: AppState): void {
    const items: Child[] = []
    for (const kind of ['error', 'warning', 'info'] as const) {
      const text = st.banners[kind]
      if (!text) continue
      items.push(
        h('div', { class: `banner ${kind}`, role: kind === 'error' ? 'alert' : 'status' },
          h('span', { class: 'text', text }),
          h('button', { class: 'close', 'aria-label': '关闭提示', text: '×', onclick: () => ctrl.clearBanner(kind) })
        )
      )
    }
    replaceChildren(banners, ...items)
  }

  let sessionSelect: HTMLSelectElement | null = null
  let lastOptionsKey = ''
  function renderChatTop(st: AppState): void {
    const sid = st.selectedSessionId
    const parts: Child[] = []
    if (st.config && !st.config.hasApiKey && st.config.apiKeyRequired !== false) {
      parts.push(h('div', { class: 'banner warning' }, h('span', { class: 'text', text: '尚未配置翻译 API Key：请到“翻译设置”粘贴密钥或从 CSV 导入。配置完成前所有发送都会被拦截，源语言不会发给模型。' })))
    }
    const wsTabs = st.sessions.filter((s) => s.isFocusedWorkspace)
    if (wsTabs.length > 0) {
      const auto = h('input', { type: 'checkbox', checked: st.autoFollow, onchange: (e: Event) => ctrl.setAutoFollow((e.target as HTMLInputElement).checked) })
      parts.push(
        h('div', { class: 'ws-box' },
          h('div', { class: 'row between' },
            h('span', { class: 'small muted', text: `当前工作区标签页${st.focusedWorkspaceName ? `（${st.focusedWorkspaceName}）` : ''}` }),
            h('label', { class: 'check' }, auto, '自动跟随')
          ),
          h('div', { class: 'row' },
            ...wsTabs.map((t) =>
              h('button', {
                class: 'chip', type: 'button', 'aria-pressed': String(sid === t.orcaSessionId), title: t.title,
                text: `${t.isBot ? '🤖 ' : ''}${t.state === 'working' ? '⏳ ' : ''}${t.agent}: ${t.title.length > 16 ? `${t.title.slice(0, 16)}…` : t.title}`,
                onclick: () => ctrl.selectSession(t.orcaSessionId)
              })
            ),
            h('button', { class: 'chip', type: 'button', 'aria-pressed': String(sid === 'new'), text: '＋ 新建', onclick: () => ctrl.selectSession('new') })
          )
        )
      )
    }

    // Session picker: rebuild options only when they change, so an open dropdown is not disturbed.
    const options = buildSessionOptions(st)
    const key = options.map((o) => `${o.value}\u0001${o.label}`).join('\u0002')
    if (!sessionSelect || key !== lastOptionsKey) {
      sessionSelect = h('select', { 'aria-label': '全部会话切换', onchange: (e: Event) => ctrl.selectSession((e.target as HTMLSelectElement).value) },
        ...options.map((o) => h('option', { value: o.value, text: o.label })))
      lastOptionsKey = key
    }
    sessionSelect.value = sid
    parts.push(
      h('div', { class: 'row' },
        h('div', { class: 'grow' }, sessionSelect),
        h('button', { class: 'btn icon', type: 'button', title: '刷新标签页并定位当前会话', 'aria-label': '刷新', disabled: st.syncing, onclick: () => void ctrl.refreshSessions() }, st.syncing ? spinner() : '⟳'),
        sid !== 'new'
          ? h('button', { class: 'btn icon', type: 'button', title: '立即读取原生 Chat 的最新英文输出并译回源语言', 'aria-label': '同步', disabled: st.syncing, onclick: () => void ctrl.syncCurrent('auto') }, '⤓')
          : null
      )
    )
    if (sid === 'new') {
      const agentSelect = h('select', { 'aria-label': '选择要启动的智能体', onchange: (e: Event) => ctrl.setNewAgent((e.target as HTMLSelectElement).value) },
        h('option', { value: 'claude', text: 'Claude Code（原生 Chat）' }),
        h('option', { value: 'antigravity', text: 'Antigravity（原生 Chat）' }),
        h('option', { value: 'codex', text: 'Codex（原生 Chat）' }))
      agentSelect.value = st.newAgent || st.config?.defaultAgent || 'claude'
      parts.push(h('label', { class: 'field' }, '新会话使用的智能体', agentSelect))
    }
    replaceChildren(chatTop, ...parts)
  }

  function renderOutHead(st: AppState): void {
    const sid = st.selectedSessionId
    const conv = sid === 'new' ? undefined : st.conversations[sid]
    const summary = st.summaries.find((s) => s.sessionId === sid)
    const total = conv?.totalMessageCount ?? summary?.messageCount ?? conv?.messages.length ?? 0
    const backfilling = st.backfilling.includes(sid)
    replaceChildren(
      outHead,
      h('span', { class: 'label', text: `对话输出${total > 0 ? `（${total} 条）` : ''}` }),
      isModelWorking(st) ? h('span', { class: 'badge warn row' }, spinner(), ' 英文推理中，完成后自动回译…') : null,
      sid !== 'new'
        ? h('button', {
            class: 'btn sm', type: 'button', disabled: backfilling || st.syncing,
            title: '读取当前会话最近 100 条记录，与已翻译历史比对，补译所有未翻译的已完成回复',
            onclick: () => void ctrl.syncCurrent('backfill')
          }, backfilling ? spinner() : null, backfilling ? ' 对比补译中…' : '对比补译')
        : null
    )
  }

  function renderHandoff(st: AppState): void {
    const sid = st.selectedSessionId
    const handoff = sid !== 'new' ? st.botHandoffs[sid] : undefined
    if (!handoff) {
      handoffBox.hidden = true
      handoffBox.replaceChildren()
      return
    }
    const copying = st.copying.includes(sid)
    const preview = h('textarea', { rows: 4, readOnly: true, 'aria-label': '纯英文译文' })
    preview.value = handoff.englishText
    handoffBox.hidden = false
    replaceChildren(
      handoffBox,
      h('div', { class: 'row between' },
        h('span', { class: 'row' }, h('span', { class: 'badge accent', text: 'Bot 译文交接' }), h('span', { class: handoff.copied ? 'badge ok' : 'badge warn', text: handoff.copied ? '已复制到剪贴板' : '待复制' })),
        h('span', { class: 'small muted', text: formatRelativeTime(handoff.createdAt) })
      ),
      h('div', { class: 'small', text: `Orca 暂未开放 ${handoff.botName ? `Bot「${handoff.botName}」` : '当前 Bot 会话'} 的直发接口（本消息没有发送，也没有写入历史）。请切到原生 Bot 输入框粘贴发送，Bot 的英文回复会自动译回母语。` }),
      handoff.copyError ? h('div', { class: 'small', text: `自动复制提示：${handoff.copyError}` }) : null,
      handoff.englishTruncated ? h('div', { class: 'small muted', text: '预览只显示前半部分；“一键复制”会复制完整译文。' }) : null,
      preview,
      h('div', { class: 'row between' },
        h('div', { class: 'row' },
          h('button', { class: 'btn sm primary', type: 'button', disabled: copying, onclick: () => void ctrl.copyHandoff(sid) }, copying ? '正在复制…' : '一键复制纯英文译文'),
          st.drafts[sid] ? h('button', { class: 'btn sm', type: 'button', text: '清空输入草稿', onclick: () => ctrl.setDraft(sid, '', { flushNow: true }) }) : null
        ),
        h('button', { class: 'btn sm ghost', type: 'button', text: '收起', onclick: () => ctrl.dismissHandoff(sid) })
      )
    )
  }

  let composerSessionId: string | null = null
  function renderComposer(st: AppState): void {
    const sid = st.selectedSessionId
    const draft = st.drafts[sid] ?? ''
    if (composerSessionId !== sid || textarea.value !== draft) {
      // Only touch the textarea when the session changed or the draft changed outside typing (send, load).
      if (composerSessionId !== sid || document.activeElement !== textarea || draft === '') {
        textarea.value = draft
        autoGrow()
      }
      composerSessionId = sid
    }
    const live = st.sessions.find((s) => s.orcaSessionId === sid)
    const sending = st.sending.includes(sid)
    textarea.disabled = sending
    textarea.placeholder = live?.isBot
      ? '输入给 Bot 的内容… Ctrl+Enter 生成纯英文译文并复制'
      : '输入需求（支持 ``` 代码块保护）… Ctrl+Enter 或点击“翻译并发送”'
    sendBtn.disabled = sending || !draft.trim()
    sendBtn.replaceChildren(
      ...(sending ? [spinner(), ' '] : []),
      live?.isBot ? (sending ? '正在译为纯英文…' : '译为英文并复制') : sending ? '正在翻译并发送…' : '翻译并发送'
    )
    const hasHistory = sid !== 'new' && (st.conversations[sid] || st.summaries.some((s) => s.sessionId === sid))
    deleteBtn.hidden = !hasHistory
  }

  function renderHistory(st: AppState): void {
    const list = historyList(st)
    if (list.length === 0) {
      replaceChildren(historyView, h('div', { class: 'empty' }, h('div', { class: 'head', text: '暂无历史对话' }),
        h('div', { class: 'muted small', text: '在侧边栏发送和自动翻译的对话都会保存在本地，重启 Orca 后仍可查看。' })))
      return
    }
    const live = new Set(st.sessions.map((s) => s.orcaSessionId))
    replaceChildren(
      historyView,
      h('div', { class: 'small muted', text: `共 ${list.length} 个会话的历史记录（保存在本地插件数据中）` }),
      h('div', { class: 'list' },
        ...list.map((item) =>
          h('div', { class: 'card' },
            h('div', { class: 'row between' },
              h('span', { class: 'row' },
                h('span', { class: live.has(item.sessionId) ? 'badge ok' : 'badge', text: live.has(item.sessionId) ? '在线' : '已归档' }),
                h('span', { class: 'badge', text: item.agent })
              ),
              h('time', { class: 'small muted', 'data-ts': String(item.updatedAt), text: formatRelativeTime(item.updatedAt) })
            ),
            h('div', { class: 't', title: item.title, text: item.title }),
            item.lastMessagePreview ? h('div', { class: 'p', text: `${item.lastMessageRole === 'user' ? '我：' : 'Agent：'}${item.lastMessagePreview}` }) : null,
            h('div', { class: 'row between' },
              h('span', { class: 'small muted', text: `${item.messageCount} 条消息 · 工作区 ${item.workspace}` }),
              h('span', { class: 'row' },
                h('button', { class: 'btn sm', type: 'button', text: '查看对话', onclick: () => { ctrl.selectSession(item.sessionId); ctrl.setTab('chat') } }),
                h('button', { class: 'btn sm ghost danger', type: 'button', text: '删除', 'aria-label': `删除会话 ${item.title} 的历史记录`, onclick: () => void ctrl.deleteHistory(item.sessionId) })
              )
            )
          )
        )
      )
    )
  }

  function select(label: string, value: string, options: [string, string][], onChange: (v: string) => void): HTMLLabelElement {
    const el = h('select', { onchange: (e: Event) => onChange((e.target as HTMLSelectElement).value) }, ...options.map(([v, t]) => h('option', { value: v, text: t })))
    el.value = value
    return h('label', { class: 'field' }, label, el)
  }
  function input(label: string, field: 'apiKey' | 'baseUrl' | 'csvPath', value: string, type = 'text', placeholder = ''): HTMLLabelElement {
    const el = h('input', { type, placeholder, oninput: (e: Event) => ctrl.setSettingsInput(field, (e.target as HTMLInputElement).value) })
    el.value = value
    el.dataset.field = field
    return h('label', { class: 'field' }, label, el)
  }

  function renderSettings(st: AppState, prev: AppState | null): void {
    const cfg = st.config
    if (!cfg) {
      replaceChildren(settingsView, h('div', { class: 'loading' }, spinner(), '正在加载配置…'))
      return
    }
    // Typing in a field only changes `settingsInputs`; keep the focused input instead of rebuilding.
    const onlyInputsChanged = prev && prev.config === st.config && prev.savingSettings === st.savingSettings &&
      prev.testingApi === st.testingApi && prev.settingsInputs !== st.settingsInputs && settingsView.childElementCount > 0
    if (onlyInputsChanged) {
      for (const el of Array.from(settingsView.querySelectorAll<HTMLInputElement>('input[data-field]'))) {
        const v = st.settingsInputs[el.dataset.field as 'apiKey' | 'baseUrl' | 'csvPath']
        if (el.value !== v && document.activeElement !== el) el.value = v
      }
      return
    }
    const keySource = cfg.keySource === 'keyring' ? '系统加密密钥环' : cfg.keySource === 'memory' ? '本次运行内存' : 'CSV 导入'
    const hook = h('input', { type: 'checkbox', checked: cfg.translateOrchestrationHook, onchange: (e: Event) => void ctrl.patchConfig({ translateOrchestrationHook: (e.target as HTMLInputElement).checked }) })
    replaceChildren(
      settingsView,
      h('div', { class: 'form' },
        h('div', { class: 'card' },
          h('div', { class: 'row between' },
            h('strong', { text: 'API Key 状态' }),
            cfg.hasApiKey
              ? h('span', { class: cfg.keySource === 'memory' ? 'badge warn' : 'badge ok', text: `已就绪（${keySource}）` })
              : cfg.apiKeyRequired === false
                ? h('span', { class: 'badge ok', text: '本地服务，无需密钥' })
                : h('span', { class: 'badge bad', text: '未配置' })
          ),
          cfg.hasApiKey
            ? h('div', { class: 'row between' },
                h('span', { class: 'small muted', text: `当前密钥：${cfg.maskedApiKey}` }),
                h('button', { class: 'btn sm ghost danger', type: 'button', disabled: st.savingSettings, text: '清除已存密钥', onclick: () => void ctrl.saveSettings({ clearApiKey: true }) }))
            : null
        ),
        cfg.secretsProtection === 'unavailable'
          ? h('div', { class: 'banner warning' }, h('span', { class: 'text', text: '系统加密密钥环不可用：保存或导入的密钥只在本次运行的内存中有效，不会明文写入磁盘。' }))
          : null,
        select('翻译模型', cfg.model, [['qwen-mt-flash', 'qwen-mt-flash（推荐：快速、高质量）'], ['qwen-mt-plus', 'qwen-mt-plus（最高专业质量）'], ['qwen-mt-lite', 'qwen-mt-lite（极速、低延迟）'], [LOCAL_HY_MT_MODEL, 'hy-mt3（本地 Hy-MT3，无需密钥）']], (v) => void ctrl.selectModel(v)),
        select('我的源语言', cfg.sourceLang, [['Chinese', '简体中文'], ['Traditional Chinese', '繁體中文'], ['Japanese', '日本語'], ['Korean', '한국어'], ['French', 'Français'], ['German', 'Deutsch'], ['Spanish', 'Español'], ['Russian', 'Русский']], (v) => void ctrl.patchConfig({ sourceLang: v })),
        select('新建对话默认智能体', cfg.defaultAgent, [['claude', 'Claude Code'], ['antigravity', 'Antigravity'], ['codex', 'Codex']], (v) => { ctrl.setNewAgent(v); void ctrl.patchConfig({ defaultAgent: v }) }),
        input('OpenAI 兼容接口地址（Base URL）', 'baseUrl', st.settingsInputs.baseUrl, 'text', 'https://dashscope.aliyuncs.com/compatible-mode/v1'),
        input('更新 API Key（留空则保持现有密钥）', 'apiKey', st.settingsInputs.apiKey, 'password', 'sk-...'),
        input('API Key CSV 文件路径（可选，只在点击“从 CSV 导入”时读取）', 'csvPath', st.settingsInputs.csvPath, 'text', '本地百炼 API Key CSV 文件路径'),
        h('label', { class: 'check' }, hook, '拦截 Orca 跨 Agent 调度提示词并自动译为英语（翻译失败时不放行）'),
        h('div', { class: 'row' },
          h('button', { class: 'btn primary', type: 'button', disabled: st.savingSettings, onclick: () => void ctrl.saveSettings() }, st.savingSettings ? '保存中…' : '保存设置'),
          h('button', { class: 'btn', type: 'button', disabled: st.savingSettings, text: '从 CSV 导入密钥', onclick: () => void ctrl.saveSettings({ importFromCsv: true }) }),
          h('button', { class: 'btn', type: 'button', disabled: st.testingApi, onclick: () => void ctrl.testApi() }, st.testingApi ? '测试中…' : '测试翻译 API')
        )
      )
    )
  }

  // ---------- Render loop ----------
  // Each view remembers the state it last drew; a hidden view is skipped entirely and catches up (diffing
  // against what it last drew) when it is shown again.
  let lastShell: AppState | null = null
  let lastChat: AppState | null = null
  let lastHistory: AppState | null = null
  let lastSettings: AppState | null = null
  let lastHandoffKey = ''
  let frame = 0
  function render(): void {
    frame = 0
    const st = store.get()
    if (changed(st, lastShell, ['tab'])) renderTabs(st)
    if (changed(st, lastShell, ['banners'])) renderBanners(st)
    lastShell = st

    if (st.tab === 'chat') {
      const p = lastChat
      if (changed(st, p, ['config', 'sessions', 'selectedSessionId', 'autoFollow', 'focusedWorkspaceName', 'syncing', 'newAgent', 'conversations', 'summaries'])) renderChatTop(st)
      if (changed(st, p, ['selectedSessionId', 'conversations', 'summaries', 'activeSessionIds', 'sessions', 'backfilling', 'syncing'])) renderOutHead(st)
      renderMessages(st, p)
      const sid = st.selectedSessionId
      const ho = st.botHandoffs[sid]
      const handoffKey = `${sid}|${ho?.createdAt ?? ''}|${ho?.copied ?? ''}|${ho?.copyError ?? ''}|${st.copying.includes(sid)}|${Boolean(st.drafts[sid])}`
      if (handoffKey !== lastHandoffKey) {
        renderHandoff(st)
        lastHandoffKey = handoffKey
      }
      if (changed(st, p, ['selectedSessionId', 'drafts', 'sending', 'sessions', 'conversations', 'summaries'])) renderComposer(st)
      lastChat = st
    } else if (st.tab === 'history') {
      if (changed(st, lastHistory, ['summaries', 'conversations', 'sessions'])) renderHistory(st)
      lastHistory = st
    } else {
      if (changed(st, lastSettings, ['config', 'savingSettings', 'testingApi', 'settingsInputs'])) renderSettings(st, lastSettings)
      lastSettings = st
    }
  }
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(render)
  }
  const unsubscribe = store.subscribe(schedule)
  render()

  // Relative times ("5 分钟前") refresh once a minute without re-rendering anything else.
  const clock = setInterval(() => {
    for (const t of Array.from(document.querySelectorAll<HTMLElement>('time[data-ts]'))) {
      t.textContent = formatRelativeTime(Number(t.dataset.ts))
    }
  }, 60_000)

  return () => {
    unsubscribe()
    clearInterval(clock)
    markdownObserver.disconnect()
    if (frame) cancelAnimationFrame(frame)
  }
}
