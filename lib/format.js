/**
 * Pure formatting helpers for Telegram payloads.
 *
 * No harness or network dependencies, so every rule here is unit-testable in
 * isolation. The two load-bearing ones are `escapeHtml` — unescaped `&<>` in
 * agent output is a Telegram 400 that would otherwise vanish into a log — and
 * `splitEscaped`, which keeps long replies under the 4096-character limit
 * without cutting an HTML entity in half.
 *
 * @module dsh-telegram-companion/format
 */

/** Telegram's documented message text limit. */
export const TELEGRAM_TEXT_LIMIT = 4096

/**
 * Escape text so it is safe inside Telegram's HTML parse mode.
 * @param text - raw text.
 * @returns text with `& < > "` replaced by entities.
 */
export function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"]/g, (char) => {
    switch (char) {
      case '&': return '&amp;'
      case '<': return '&lt;'
      case '>': return '&gt;'
      case '"': return '&quot;'
      default: return char
    }
  })
}

/**
 * Strip characters Telegram refuses in a message body.
 *
 * Control characters other than newline and tab make the API reject the whole
 * message; agent output occasionally carries them from tool logs.
 *
 * @param text - raw text.
 * @returns text without disallowed control characters.
 */
export function sanitizeText(text) {
  let out = ''
  for (const char of String(text ?? '')) {
    const code = char.codePointAt(0) ?? 0
    if (code === 9 || code === 10 || code === 13) out += char
    else if (code < 32 || code === 127) continue
    else out += char
  }
  return out
}

/**
 * Split one message into Telegram-safe chunks.
 *
 * Prefers newline boundaries, then whitespace, and only hard-splits a single
 * over-long line.
 *
 * @param text - the full message to split.
 * @param max - per-chunk character cap (Telegram's own limit is 4096).
 * @returns the ordered chunks; `[text]` when it already fits.
 */
export function splitMessage(text, max = 4000) {
  const source = String(text ?? '')
  if (source.length === 0) return []
  if (source.length <= max) return [source]
  const chunks = []
  let rest = source
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max)
    if (cut < Math.floor(max * 0.5)) {
      const space = rest.lastIndexOf(' ', max)
      cut = space >= Math.floor(max * 0.5) ? space : max
    }
    chunks.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^[\n ]/, '')
  }
  if (rest.length > 0) chunks.push(rest)
  return chunks
}

/**
 * Split plain text into chunks that are already HTML-escaped.
 *
 * Splitting escaped HTML at an arbitrary character can cut `&amp;` in half and
 * produce a 400. This version splits the *plain* text, escapes each piece and
 * then packs pieces into chunks under the limit.
 *
 * @param text - plain (unescaped) text.
 * @param max - per-chunk cap in characters, measured after escaping.
 * @returns escaped chunks ready to send with `parse_mode: 'HTML'`.
 */
export function splitEscaped(text, max = 4000) {
  const plain = sanitizeText(text)
  if (plain.length === 0) return []
  const chunks = []
  let current = ''
  // Escaping can expand one source character to six (`&` -> `&amp;`), so the
  // plain-text window is sized against the worst case to guarantee the escaped
  // chunk still fits.
  const window = Math.max(64, Math.floor((max - 2) / 6))
  for (const piece of splitMessage(plain, window)) {
    for (const character of piece) {
      const escaped = escapeHtml(character)
      if (current.length > 0 && current.length + escaped.length > max) {
        chunks.push(current)
        current = escaped
      } else {
        current += escaped
      }
      if (current.length >= max) {
        chunks.push(current)
        current = ''
      }
    }
    if (current.length > 0 && current.length + 2 <= max) current += '\n'
  }
  if (current.length > 0) chunks.push(current.replace(/\n+$/, ''))
  return chunks.filter(chunk => chunk.length > 0)
}

/**
 * Render a duration in seconds as a compact `1h 23m 45s` string.
 * @param seconds - elapsed seconds.
 * @returns the compact duration.
 */
export function renderUptime(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const parts = []
  if (hours > 0) parts.push(`${hours}h`)
  if (minutes > 0 || hours > 0) parts.push(`${minutes}m`)
  parts.push(`${secs}s`)
  return parts.join(' ')
}

/**
 * Render a byte count as a short human-readable size.
 * @param bytes - size in bytes.
 * @returns e.g. `1.2 MB`.
 */
export function renderBytes(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value < 0) return '0 B'
  if (value < 1024) return `${value} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let size = value / 1024
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit += 1
  }
  return `${size >= 10 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`
}

/**
 * Shorten an absolute path under the user's home directory to `~/…` form.
 * @param path - the absolute path to shorten.
 * @param home - the home directory to anchor on.
 * @returns `~`/`~/…` for paths under `home`, otherwise the path unchanged.
 */
export function homeShorten(path, home) {
  if (typeof path !== 'string' || path.length === 0) return ''
  if (typeof home !== 'string' || home.length === 0) return path
  const normalized = path.replace(/\\/g, '/')
  const normalizedHome = home.replace(/\\/g, '/')
  if (normalized === normalizedHome) return '~'
  if (normalized.startsWith(`${normalizedHome}/`)) return `~${normalized.slice(normalizedHome.length)}`
  return path
}

/**
 * Parse a Telegram message as a bot command.
 * Group-chat mentions (`/status@my_bot`) are normalized away; anything that
 * does not start with a slash returns `undefined`.
 * @param text - the raw message text.
 * @returns `{ command, rawInput }`, or `undefined` for a plain message.
 */
export function parseBotCommand(text) {
  const match = /^\/([A-Za-z0-9_]{1,32})(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/.exec(String(text ?? '').trim())
  if (match === null) return undefined
  return {
    command: match[1].toLowerCase(),
    rawInput: match[2] === undefined ? '' : match[2].trim(),
  }
}

/**
 * Parse an inline-button callback payload (`verb:token[:arg]`).
 *
 * The token binds a button press to one specific action, so a stale keyboard
 * cannot confirm a newer request: the token must still be pending.
 *
 * @param data - the raw `callback_data` string.
 * @returns `{ verb, token, arg }`, or `undefined` for malformed data.
 */
export function parseCallback(data) {
  const match = /^([a-z][a-z0-9_]{0,15}):([0-9a-f-]{8,64})(?::([A-Za-z0-9_.-]{0,32}))?$/.exec(String(data ?? ''))
  if (match === null) return undefined
  return { verb: match[1], token: match[2], arg: match[3] ?? '' }
}

/**
 * Build an inline-button callback payload.
 * Telegram caps `callback_data` at 64 bytes.
 * @param verb - action verb.
 * @param token - opaque request token.
 * @param arg - optional argument.
 * @returns the callback payload.
 * @throws when the payload would exceed Telegram's cap.
 */
export function buildCallback(verb, token, arg) {
  const payload = arg === undefined || arg === '' ? `${verb}:${token}` : `${verb}:${token}:${arg}`
  if (payload.length > 64) throw new Error(`callback payload is ${payload.length} bytes; Telegram allows 64`)
  return payload
}

/**
 * Trim a value to a single display line of at most `max` characters.
 * @param text - source text.
 * @param max - character cap.
 * @returns one trimmed line, ellipsized when cut.
 */
export function oneLine(text, max = 120) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  return `${flat.slice(0, max - 1).trimEnd()}…`
}

/**
 * Render a `<label>: <value>` status line, omitting an absent value.
 * @param label - left side.
 * @param value - right side.
 * @returns the rendered line, or `''` when the value is absent.
 */
export function statusLine(label, value) {
  if (value === undefined || value === null || value === '') return ''
  return `${label}: ${value}`
}

/**
 * Render an emoji-prefixed progress line for the live task message.
 * @param status - task status.
 * @param detail - optional detail text.
 * @returns the progress line.
 */
export function progressLine(status, detail) {
  const icon = {
    QUEUED: '⏸',
    RUNNING: '⏳',
    WAITING_FOR_APPROVAL: '🔒',
    COMPLETED: '✅',
    FAILED: '⚠️',
    CANCELLED: '⏹',
  }[status] ?? '•'
  const label = {
    QUEUED: 'В очереди',
    RUNNING: 'Выполняю',
    WAITING_FOR_APPROVAL: 'Жду подтверждения',
    COMPLETED: 'Готово',
    FAILED: 'Ошибка',
    CANCELLED: 'Отменено',
  }[status] ?? status
  return detail === undefined || detail === '' ? `${icon} ${label}` : `${icon} ${label} — ${detail}`
}
