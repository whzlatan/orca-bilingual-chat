// Markdown -> sanitized HTML for message cards, cached so each message is rendered once.
// Agent output is untrusted: everything goes through DOMPurify, and tags that could load remote content,
// submit forms or restyle the panel are removed.
import { marked } from '../../vendor/marked.esm.js'
import DOMPurify from '../../vendor/purify.es.mjs'

const FORBID_TAGS = [
  'style', 'script', 'iframe', 'frame', 'object', 'embed', 'form', 'input', 'button', 'textarea',
  'select', 'option', 'img', 'picture', 'source', 'video', 'audio', 'svg', 'math', 'link', 'meta', 'base'
]

let hookInstalled = false
function installHook(): void {
  if (hookInstalled) return
  hookInstalled = true
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A') {
      const href = node.getAttribute('href') ?? ''
      // Links open in the system browser through the panel's click handler, never inside the frame.
      if (/^https?:\/\//i.test(href)) {
        node.setAttribute('data-external', href)
      }
      node.removeAttribute('target')
      node.setAttribute('rel', 'noopener noreferrer')
    }
  })
}

const MAX_CACHE_ENTRIES = 600
const MAX_CACHE_CHARS = 12_000_000
const cache = new Map<string, string>()
let cachedChars = 0

function remember(text: string, html: string): void {
  cache.set(text, html)
  cachedChars += text.length + html.length
  while (cache.size > MAX_CACHE_ENTRIES || cachedChars > MAX_CACHE_CHARS) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cachedChars -= oldest.length + (cache.get(oldest)?.length ?? 0)
    cache.delete(oldest)
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

/** Renders Markdown to sanitized HTML; identical text is served from the cache. */
export function renderMarkdown(text: string): string {
  const hit = cache.get(text)
  if (hit !== undefined) {
    // Refresh recency.
    cache.delete(text)
    cache.set(text, hit)
    return hit
  }
  installHook()
  let html: string
  try {
    const raw = marked.parse(text, { async: false, gfm: true, breaks: true })
    html = DOMPurify.sanitize(raw, { FORBID_TAGS, FORBID_ATTR: ['style', 'class', 'id'] })
  } catch {
    html = `<pre>${escapeHtml(text)}</pre>`
  }
  remember(text, html)
  return html
}
