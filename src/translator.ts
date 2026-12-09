// Qwen-MT translation client with Markdown code-block protection, semantic paragraph
// chunking, sensitive-token redaction, and direct Node TLS transport (bypassing broken local HTTP_PROXY env vars).
import * as https from 'node:https'
import * as http from 'node:http'

export type QwenMtOptions = {
  baseUrl: string
  apiKey: string
  model: string
  sourceLang: string
  targetLang: string
  timeoutMs?: number
}

export type HttpPostJsonFn = (
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number
) => Promise<{ status: number; text: string }>

const keepAliveHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 8 })
const keepAliveHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 8 })

const CODING_DOMAIN_PROMPT =
  'Software engineering, programming, source code architecture, CLI commands, and AI coding agent collaboration. Preserve Markdown formatting, inline code identifiers, file paths, CLI flags, placeholder tokens, and technical terminology accurately.'

/** Default endpoint of the local llama-server running Tencent Hy-MT3 (see scripts/hy-mt3/). */
export const LOCAL_HY_MT_BASE_URL = 'http://127.0.0.1:8090/v1'
export const LOCAL_HY_MT_MODEL = 'hy-mt3'

/** True for loopback endpoints (a local translation server), which need no API key. */
export function isLocalEndpoint(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase()
    return host === 'localhost' || host === '::1' || host === '0.0.0.0' || /^127\./.test(host)
  } catch {
    return false
  }
}

/** Qwen-MT models take `translation_options`; any other model is driven by a plain translation prompt. */
export function isQwenMtModel(model: string): boolean {
  return /^qwen-mt/i.test(model.trim())
}

const ZH_LANGUAGE_NAMES: Record<string, string> = {
  chinese: '中文',
  'simplified chinese': '简体中文',
  'traditional chinese': '繁体中文',
  english: '英语',
  japanese: '日语',
  korean: '韩语',
  french: '法语',
  german: '德语',
  spanish: '西班牙语',
  russian: '俄语',
  portuguese: '葡萄牙语',
  italian: '意大利语',
  arabic: '阿拉伯语',
  vietnamese: '越南语',
  thai: '泰语'
}

function isChineseLanguage(lang: string): boolean {
  return /chinese|^zh/i.test(lang.trim())
}

/**
 * Builds the Hy-MT translation prompt from Tencent's model card: the Chinese template (with Chinese
 * language names) whenever Chinese is the source or target language, the English template otherwise.
 */
export function buildTranslationPrompt(text: string, sourceLang: string, targetLang: string): string {
  const sourceIsChinese =
    sourceLang === 'auto' ? /\p{Script=Han}/u.test(text) : isChineseLanguage(sourceLang)
  if (sourceIsChinese || isChineseLanguage(targetLang)) {
    const target = ZH_LANGUAGE_NAMES[targetLang.trim().toLowerCase()] ?? targetLang
    return `将以下文本翻译为${target}，注意**只需要输出翻译后的结果，不要额外解释**：\n\n${text}`
  }
  return `Translate the following text into ${targetLang}. Note that you should **only output the translated result without any additional explanation**:\n\n${text}`
}

/** Redacts API keys, Bearer tokens, URL credentials, and secret key-value pairs from logs and error messages. */
export function sanitizeSensitiveText(raw: unknown, maxLen = 200): string {
  const str = raw instanceof Error ? raw.message : String(raw ?? '')
  const redacted = str
    .replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_\-]{6,}\b/g, 'sk-***')
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
    .replace(
      /((?:api[_-]?key|access[_-]?token|secret|password)\s*["']?\s*[:=]\s*["']?)([^"',\s}&]+)/gi,
      '$1[REDACTED]'
    )
    .replace(
      /(authorization\s*["']?\s*[:=]\s*["']?)(?!Bearer\s+\[REDACTED\])([^"',\s}&]+)/gi,
      '$1[REDACTED]'
    )
    .replace(/\s+/g, ' ')
    .trim()

  if (redacted.length <= maxLen) return redacted
  return `${redacted.slice(0, Math.max(0, maxLen - 1))}…`
}

/** Direct socket HTTP(S) POST that ignores system/env HTTP_PROXY so Aliyun TLS never EOFs. */
export const defaultHttpPostJson: HttpPostJsonFn = (urlStr, headers, body, timeoutMs) =>
  new Promise((resolve, reject) => {
    let parsed: URL
    try {
      parsed = new URL(urlStr)
    } catch {
      reject(new Error(`Invalid Qwen-MT URL: ${sanitizeSensitiveText(urlStr, 96)}`))
      return
    }
    const isHttps = parsed.protocol === 'https:'
    const transport = isHttps ? https : http
    const payloadBuffer = Buffer.from(body, 'utf8')

    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        agent: isHttps ? keepAliveHttpsAgent : keepAliveHttpAgent,
        headers: {
          ...headers,
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(payloadBuffer.byteLength)
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8')
          })
        })
      }
    )

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Qwen-MT request timed out after ${timeoutMs}ms`))
    })
    req.on('error', (err) => reject(new Error(sanitizeSensitiveText(err, 200))))
    req.write(payloadBuffer)
    req.end()
  })

/** Extracts fenced Markdown code blocks (```...```) so machine translation never mangles code. */
export function protectCodeBlocks(text: string): {
  maskedText: string
  blocks: string[]
} {
  const blocks: string[] = []
  const maskedText = text.replace(/```[\s\S]*?```/g, (match) => {
    const idx = blocks.length
    blocks.push(match)
    return `[[CODE_BLOCK_${idx}]]`
  })
  return { maskedText, blocks }
}

/** Restores fenced Markdown code blocks back into translated prose. */
export function restoreCodeBlocks(translated: string, blocks: string[]): string {
  if (blocks.length === 0) return translated
  return translated.replace(/\[\[\s*CODE_BLOCK_(\d+)\s*\]\]/g, (full, idxStr: string) => {
    const idx = Number(idxStr)
    return Number.isInteger(idx) && idx >= 0 && idx < blocks.length ? blocks[idx] : full
  })
}

/** Splits long prose along paragraph/line boundaries so each chunk stays well within 8192 tokens. */
export function splitIntoSemanticChunks(text: string, maxChars = 2800): string[] {
  if (text.length <= maxChars) return [text]
  const paragraphs = text.split(/(\n\n+)/)
  const chunks: string[] = []
  let current = ''

  for (const part of paragraphs) {
    if (current.length + part.length <= maxChars) {
      current += part
    } else {
      if (current.length > 0) {
        chunks.push(current)
        current = ''
      }
      if (part.length <= maxChars) {
        current = part
      } else {
        // Fallback: split oversized single paragraph by newline or hard slice
        const lines = part.split(/(\n)/)
        for (const line of lines) {
          if (current.length + line.length <= maxChars) {
            current += line
          } else {
            if (current.length > 0) {
              chunks.push(current)
              current = ''
            }
            if (line.length <= maxChars) {
              current = line
            } else {
              for (let offset = 0; offset < line.length; offset += maxChars) {
                chunks.push(line.slice(offset, offset + maxChars))
              }
            }
          }
        }
      }
    }
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

/** Returns true if text contains non-ASCII characters (e.g., CJK, Cyrillic, Kana). */
export function containsNonAsciiLanguage(text: string): boolean {
  // Strip fenced code blocks before checking so English prose with UTF-8 box symbols isn't misflagged
  const withoutCode = text.replace(/```[\s\S]*?```/g, '')
  return (
    /[\u0080-\uffff]/.test(withoutCode) &&
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}]/u.test(
      withoutCode
    )
  )
}

function formatHttpErrorDetail(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: { code?: string; message?: string }
      code?: string
      message?: string
    }
    const code = parsed.error?.code || parsed.code
    const msg = parsed.error?.message || parsed.message
    if (code || msg) {
      const combined = [code, msg].filter(Boolean).join(' - ')
      return `Qwen-MT HTTP ${status}: ${sanitizeSensitiveText(combined, 160)}`
    }
  } catch {
    // Non-JSON upstream error body; fall through to redacted summary
  }
  const summary = sanitizeSensitiveText(bodyText, 120)
  return summary ? `Qwen-MT HTTP ${status}: ${summary}` : `Qwen-MT HTTP ${status}`
}

async function callSingleChunk(
  chunk: string,
  options: QwenMtOptions,
  postFn: HttpPostJsonFn
): Promise<string> {
  const trimmed = chunk.trim()
  if (!trimmed) return chunk
  // If chunk is purely code-block placeholders and whitespace/punctuation, skip network call
  if (/^(?:\[\[CODE_BLOCK_\d+\]\]|\s)+$/.test(trimmed)) {
    return chunk
  }

  const endpoint = `${options.baseUrl.replace(/\/+$/, '')}/chat/completions`
  const model = options.model || 'qwen-mt-flash'
  const qwenMt = isQwenMtModel(model)
  const requestBody = JSON.stringify(
    qwenMt
      ? {
          model,
          messages: [{ role: 'user', content: chunk }],
          translation_options: {
            source_lang: options.sourceLang || 'auto',
            target_lang: options.targetLang,
            domains: CODING_DOMAIN_PROMPT
          }
        }
      : {
          model,
          messages: [
            {
              role: 'user',
              content: buildTranslationPrompt(
                trimmed,
                options.sourceLang || 'auto',
                options.targetLang
              )
            }
          ],
          // Sampling recommended by the Hy-MT3 model card (llama-server and vLLM spellings).
          temperature: 0.7,
          top_p: 0.6,
          top_k: 20,
          repeat_penalty: 1.05,
          repetition_penalty: 1.05,
          max_tokens: 4096,
          stream: false
        }
  )

  const apiKey = options.apiKey.trim()
  const res = await postFn(
    endpoint,
    apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    requestBody,
    options.timeoutMs ?? 25000
  )

  if (res.status < 200 || res.status >= 300) {
    throw new Error(formatHttpErrorDetail(res.status, res.text))
  }

  let data: {
    choices?: { message?: { content?: string } }[]
    error?: { message?: string }
  }
  try {
    data = JSON.parse(res.text)
  } catch {
    throw new Error(`Qwen-MT returned invalid JSON response (HTTP ${res.status})`)
  }

  const content = data.choices?.[0]?.message?.content
  if (typeof content !== 'string' || !content.trim()) {
    const upstreamMsg = data.error?.message
      ? sanitizeSensitiveText(data.error.message, 160)
      : 'Qwen-MT returned empty translation content'
    throw new Error(upstreamMsg)
  }
  if (qwenMt) return content
  // Prompted models trim their answer; keep the chunk's surrounding paragraph breaks so joined
  // chunks don't run together.
  const lead = /^\s*/.exec(chunk)?.[0] ?? ''
  const trail = /\s*$/.exec(chunk)?.[0] ?? ''
  return `${lead}${content.trim()}${trail}`
}

/** Translates arbitrary Markdown text while keeping fenced code blocks intact. */
export async function translateMarkdown(
  text: string,
  options: QwenMtOptions,
  postFn: HttpPostJsonFn = defaultHttpPostJson
): Promise<string> {
  if ((!options.apiKey || !options.apiKey.trim()) && !isLocalEndpoint(options.baseUrl)) {
    throw new Error('未配置 Qwen-MT API Key，请在插件“翻译设置”中配置或显式导入 CSV 密钥。')
  }
  const raw = text.trim()
  if (!raw) return ''

  const { maskedText, blocks } = protectCodeBlocks(raw)
  const chunks = splitIntoSemanticChunks(maskedText)
  const translatedChunks: string[] = []

  for (const chunk of chunks) {
    const out = await callSingleChunk(chunk, options, postFn)
    translatedChunks.push(out)
  }

  return restoreCodeBlocks(translatedChunks.join(''), blocks)
}

/** Parses Aliyun Bailian API key CSV (`id,... \n apiKey,sk-... \n openAiCompatible,https://...`). */
export function parseBailianCsv(csvContent: string): {
  apiKey?: string
  openAiCompatible?: string
  workspaceId?: string
} {
  const map: Record<string, string> = {}
  for (const rawLine of csvContent.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const commaIdx = line.indexOf(',')
    if (commaIdx <= 0) continue
    const key = line.slice(0, commaIdx).trim()
    const val = line.slice(commaIdx + 1).trim()
    if (key && val) map[key] = val
  }
  return {
    apiKey: map.apiKey,
    openAiCompatible: map.openAiCompatible,
    workspaceId: map.workspaceId
  }
}
