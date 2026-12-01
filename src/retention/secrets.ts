/**
 * Masks unmistakable credentials in tool results before they leave this PC for the remote model
 * (Gemini Web, ChatGPT, Codex). Only values whose shape proves what they are (provider key prefixes,
 * private key blocks, JWTs) and values of settings whose NAME says secret. Hashes, commit ids,
 * UUIDs and ordinary words pass untouched. Files and the terminal keep the real text.
 *
 * Ported from Chat On Steroids `src/main/secrets-shield.ts` (MIT, see third_party/chat-on-steroids-LICENSE).
 */

import type { McpContentBlock, ToolResult } from '../types.ts'

/** Every replacement contains this; code_patch refuses content carrying it so a masked value is never written back. */
export const MASK_TAG = 'hidden by mcph]'

type Kind =
  | 'private key'
  | 'OpenAI key'
  | 'Anthropic key'
  | 'GitHub token'
  | 'AWS access key'
  | 'Stripe key'
  | 'Slack token'
  | 'Google API key'
  | 'JSON Web Token'
  | 'secret setting'

const marker = (kind: string): string => `[${kind} ${MASK_TAG}`
const VALUE_MARKER = `[value ${MASK_TAG}`

/** Text without any of these is returned at once. */
const TRIGGER =
  /sk-|gh[pousr]_|github_pat_|AKIA|ASIA|[sr]k_(?:live|test)_|xox[abprs]-|AIza|eyJ|PRIVATE KEY|(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASS|CREDENTIALS?|AUTH)["']?\s*[:=]/

const TOKEN_PATTERNS: ReadonlyArray<readonly [RegExp, Kind]> = [
  [/\bsk-ant-[A-Za-z0-9_-]{32,}/g, 'Anthropic key'],
  [/\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}/g, 'OpenAI key'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/g, 'GitHub token'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, 'AWS access key'],
  [/\b[sr]k_(?:live|test)_[0-9a-zA-Z]{24,}\b/g, 'Stripe key'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, 'Slack token'],
  [/\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g, 'Google API key'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, 'JSON Web Token'],
]

const PRIVATE_KEY =
  /(-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY( BLOCK)?-----)[\s\S]*?(-----END \2PRIVATE KEY\3-----)/g

/** `NAME=value`, `export NAME="value"`, `NAME: value`, JSON `"NAME": "value",` with NAME ending in a secret word. */
const SETTING_HEAD = /^([ \t]*(?:export[ \t]+)?)(["']?)([A-Z][A-Z0-9_]*)\2[ \t]*[:=][ \t]*/
const SECRET_NAME =
  /(?:^|_)(?:API_?KEY|SECRET(?:_KEY)?|TOKEN|PASSWORD|PASSWD|PASS|PRIVATE_KEY|ACCESS_KEY(?:_ID)?|SIGNING_KEY|ENCRYPTION_KEY|MASTER_KEY|CLIENT_SECRET|CREDENTIALS?|AUTH_TOKEN)$/
/** Empty, `${VAR}`, `$VAR`, `<your key>`, `{{ x }}`, `%VAR%`, `changeme`, `xxxx`… are references, not secrets. */
const PLACEHOLDER =
  /^(?:\$\{[^{}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|<[^<>]*>|\{\{[^{}]*\}\}|%[A-Za-z_][A-Za-z0-9_]*%|x{4,}|\*{3,}|change[-_ ]?me|your[-_ a-z]*|example[-_a-z]*|placeholder|todo|none|null|true|false|redacted|\.\.\.)$/i

interface Hit {
  start: number
  end: number
  kind: Kind
  replacement: string
}

function settingHits(text: string): Hit[] {
  const hits: Hit[] = []
  // "PASS: name" lines are test-runner results when there are several of them.
  const testLog =
    /^# TOTAL: \d/m.test(text) ||
    (text.match(/^(?:PASS|FAIL|XFAIL|XPASS|SKIP|ERROR): \S/gm)?.length ?? 0) >= 2
  let lineStart = 0
  while (lineStart <= text.length) {
    const newline = text.indexOf('\n', lineStart)
    const lineEnd = newline < 0 ? text.length : newline
    let line = text.slice(lineStart, lineEnd)
    if (line.endsWith('\r')) line = line.slice(0, -1)
    const head = SETTING_HEAD.exec(line)
    const name = head?.[3] ?? ''
    if (
      head &&
      SECRET_NAME.test(name) &&
      !(testLog && name === 'PASS' && head[0].trimEnd().endsWith(':'))
    ) {
      let rest = line.slice(head[0].length).replace(/[ \t]+$/, '')
      if (rest.endsWith(',')) rest = rest.slice(0, -1).replace(/[ \t]+$/, '')
      const quote = rest[0] === '"' || rest[0] === "'" ? rest[0] : ''
      const value = quote
        ? rest.length >= 2 && rest.endsWith(quote)
          ? rest.slice(1, -1)
          : null
        : rest
      // An unquoted value holding a quote is code reading the setting (getenv("TOKEN")), not a value.
      const plain = value !== null && (quote ? !value.includes(quote) : !/["']/.test(value))
      if (value && plain && !PLACEHOLDER.test(value)) {
        const start = lineStart + head[0].length + quote.length
        hits.push({
          start,
          end: start + value.length,
          kind: 'secret setting',
          replacement: VALUE_MARKER,
        })
      }
    }
    if (newline < 0) break
    lineStart = newline + 1
  }
  return hits
}

/** The text with every recognised credential masked, and the kinds masked in order. */
export function maskSecrets(text: string): { text: string; masked: Kind[] } {
  if (!text || !TRIGGER.test(text)) return { text, masked: [] }
  const hits: Hit[] = []
  for (const m of text.matchAll(PRIVATE_KEY)) {
    hits.push({
      start: m.index,
      end: m.index + m[0].length,
      kind: 'private key',
      replacement: `${m[1]}\n${marker('private key')}\n${m[4]}`,
    })
  }
  for (const [pattern, kind] of TOKEN_PATTERNS) {
    for (const m of text.matchAll(pattern)) {
      hits.push({ start: m.index, end: m.index + m[0].length, kind, replacement: marker(kind) })
    }
  }
  hits.push(...settingHits(text))
  if (hits.length === 0) return { text, masked: [] }
  hits.sort((a, b) => a.start - b.start || b.end - a.end)
  let out = ''
  let at = 0
  const masked: Kind[] = []
  for (const hit of hits) {
    if (hit.start < at) continue // inside a value already masked
    out += text.slice(at, hit.start) + hit.replacement
    at = hit.end
    masked.push(hit.kind)
  }
  return { text: out + text.slice(at), masked }
}

function maskValue(value: unknown): unknown {
  if (typeof value === 'string') return maskSecrets(value).text
  if (Array.isArray(value)) {
    const next = value.map(maskValue)
    return next.some((v, i) => v !== value[i]) ? next : value
  }
  if (value && typeof value === 'object') {
    let changed = false
    const next: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      next[k] = maskValue(v)
      if (next[k] !== v) changed = true
    }
    return changed ? next : value
  }
  return value
}

/** The result as the remote model should receive it; the same object when nothing was masked. */
export function shieldToolResult(result: ToolResult): ToolResult {
  let changed = false
  const content = result.content.map((b): McpContentBlock => {
    if (b.type !== 'text') return b
    const text = maskSecrets(b.text).text
    if (text === b.text) return b
    changed = true
    return { ...b, text }
  })
  const structured =
    result.structuredContent === undefined ? undefined : maskValue(result.structuredContent)
  if (structured !== result.structuredContent) changed = true
  if (!changed) return result
  return {
    ...result,
    content,
    ...(structured !== undefined
      ? { structuredContent: structured as Record<string, unknown> }
      : {}),
  }
}
