/**
 * Minimal Telegram Bot API client over the global `fetch`.
 *
 * Covers the subset the Companion needs: long-polling `getUpdates`,
 * `sendMessage` with inline keyboards, message editing, chat actions,
 * callback answers, the command menu, and file transfer in both directions
 * (`getFile` + download, `sendDocument`/`sendPhoto`).
 *
 * No third-party runtime dependencies; the harness's Node.js provides `fetch`,
 * `FormData` and `Blob`.
 *
 * @module dsh-telegram-companion/client
 */

/** Telegram's documented limit for one message text, in characters. */
export const TEXT_LIMIT = 4096

/** Telegram's documented limit for one document upload, in bytes. */
export const DOCUMENT_LIMIT = 50 * 1024 * 1024

/** Telegram's documented limit for one photo upload, in bytes. */
export const PHOTO_LIMIT = 10 * 1024 * 1024

/** Default Bot API origin. */
export const DEFAULT_API_BASE = 'https://api.telegram.org'

/** A Telegram API error with the API's numeric error code when supplied. */
export class TelegramApiError extends Error {
  /**
   * @param message - human-readable failure.
   * @param code - the `error_code` field from the API response, when present.
   * @param retryAfterSec - `parameters.retry_after` for rate limiting, when present.
   */
  constructor(message, code, retryAfterSec) {
    super(message)
    this.name = 'TelegramApiError'
    this.code = code
    this.retryAfterSec = retryAfterSec
  }

  /** Whether this failure is worth retrying. */
  get retryable() {
    if (this.code === 429) return true
    if (this.code !== undefined && this.code >= 500) return true
    if (this.code === undefined) return true
    return false
  }
}

/** Describe a thrown transport failure without trusting its string coercion. */
function describeFailure(error) {
  if (error instanceof Error) {
    const cause = error.cause
    return cause instanceof Error ? `${error.message} (${cause.message})` : error.message
  }
  return String(error)
}

/** A sleep that resolves early when the abort signal fires. */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  })
}

/**
 * Long-polling Telegram bot client.
 * One instance per bot token; safe to share across handlers.
 */
export class TelegramClient {
  /**
   * @param token - the bot token (`123456:ABC-DEF...`).
   * @param apiBase - API base URL; defaults to the public endpoint. Overridable
   *   for proxies and tests.
   */
  constructor(token, apiBase = DEFAULT_API_BASE) {
    this.token = token
    this.baseUrl = apiBase.replace(/\/+$/, '')
  }

  /**
   * Build the full method URL for one API call.
   * @param method - Bot API method name.
   * @returns the absolute request URL.
   */
  url(method) {
    return `${this.baseUrl}/bot${this.token}/${method}`
  }

  /**
   * Perform one JSON API call and unwrap the `{ ok, result }` envelope.
   * @param method - Bot API method name.
   * @param body - JSON body; omitted for a GET call.
   * @param signal - optional abort.
   * @returns the `result` payload.
   * @throws {TelegramApiError} on any transport or API failure.
   */
  async call(method, body, signal) {
    const init = { method: body === undefined ? 'GET' : 'POST' }
    if (body !== undefined) {
      init.headers = { 'content-type': 'application/json' }
      init.body = JSON.stringify(body)
    }
    if (signal !== undefined) init.signal = signal

    let response
    try {
      response = await fetch(this.url(method), init)
    } catch (error) {
      if (signal !== undefined && signal.aborted) throw error
      throw new TelegramApiError(`telegram request ${method} failed: ${describeFailure(error)}`, undefined)
    }

    const text = await response.text()
    let payload
    try {
      payload = JSON.parse(text)
    } catch {
      throw new TelegramApiError(
        `telegram ${method} returned non-JSON (HTTP ${response.status}): ${text.slice(0, 200)}`,
        response.status,
      )
    }
    if (payload === null || typeof payload !== 'object') {
      throw new TelegramApiError(`telegram ${method} returned an unexpected body (HTTP ${response.status})`, response.status)
    }
    if (payload.ok !== true) {
      const description = typeof payload.description === 'string' ? payload.description : 'unknown error'
      const retryAfter = payload.parameters?.retry_after
      throw new TelegramApiError(
        `telegram ${method} error${payload.error_code === undefined ? '' : ` ${payload.error_code}`}: ${description}`,
        typeof payload.error_code === 'number' ? payload.error_code : response.status,
        typeof retryAfter === 'number' ? retryAfter : undefined,
      )
    }
    return payload.result
  }

  /**
   * Perform one API call, retrying transient failures with backoff.
   *
   * Only rate limits (429), server errors (5xx) and transport failures are
   * retried; a rejected token or a malformed request fails immediately so the
   * caller sees the real cause.
   *
   * @param method - Bot API method name.
   * @param body - JSON body, or a factory returning one (rebuilt per attempt).
   * @param signal - optional abort.
   * @param attempts - maximum attempts (default 3).
   * @returns the `result` payload.
   */
  async callWithRetry(method, body, signal, attempts = 3) {
    let lastError
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const resolvedBody = typeof body === 'function' ? body() : body
        return await this.call(method, resolvedBody, signal)
      } catch (error) {
        lastError = error
        if (signal !== undefined && signal.aborted) throw error
        if (!(error instanceof TelegramApiError) || !error.retryable || attempt === attempts) throw error
        const waitMs = error.retryAfterSec !== undefined
          ? error.retryAfterSec * 1000
          : Math.min(1000 * 2 ** (attempt - 1), 8000)
        await sleep(waitMs, signal)
      }
    }
    throw lastError
  }

  /**
   * Long-poll `getUpdates`.
   * @param offset - first update id to return; pass the last consumed id + 1.
   * @param timeoutSec - long-poll seconds (Telegram accepts up to 50).
   * @param signal - optional abort; the underlying fetch rejects on abort.
   * @returns the updates available within the timeout.
   */
  async getUpdates(offset, timeoutSec = 50, signal) {
    const query = new URLSearchParams({
      timeout: String(timeoutSec),
      allowed_updates: JSON.stringify(['message', 'callback_query']),
    })
    if (offset > 0) query.set('offset', String(offset))
    return await this.call(`getUpdates?${query.toString()}`, undefined, signal)
  }

  /**
   * Send one text message to a chat, optionally with an inline keyboard.
   * @param chatId - destination chat.
   * @param text - message body (HTML parse mode by default).
   * @param options - parse mode, keyboard and reply target.
   * @param signal - optional abort.
   * @returns the accepted message identity.
   */
  async sendMessage(chatId, text, options = {}, signal) {
    const body = {
      chat_id: chatId,
      text,
      parse_mode: options.parseMode === undefined ? 'HTML' : options.parseMode,
      disable_web_page_preview: options.disableWebPagePreview ?? true,
      ...options.replyMarkup === undefined ? {} : { reply_markup: options.replyMarkup },
      ...options.replyToMessageId === undefined ? {} : { reply_to_message_id: options.replyToMessageId },
    }
    return await this.callWithRetry('sendMessage', body, signal)
  }

  /**
   * Replace the text of a previously sent message.
   * @param chatId - chat holding the message.
   * @param messageId - message to edit.
   * @param text - new body.
   * @param options - parse mode and keyboard overrides.
   * @param signal - optional abort.
   * @returns the edited message, or `undefined` when Telegram reports no change.
   */
  async editMessageText(chatId, messageId, text, options = {}, signal) {
    const body = {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: options.parseMode === undefined ? 'HTML' : options.parseMode,
      disable_web_page_preview: options.disableWebPagePreview ?? true,
      ...options.replyMarkup === undefined ? {} : { reply_markup: options.replyMarkup },
    }
    try {
      return await this.callWithRetry('editMessageText', body, signal)
    } catch (error) {
      // "message is not modified" is not a failure for a progress updater.
      if (error instanceof TelegramApiError && /not modified/i.test(error.message)) return undefined
      throw error
    }
  }

  /**
   * Remove or replace the inline keyboard of a message without changing its text.
   * @param chatId - chat holding the message.
   * @param messageId - message to update.
   * @param replyMarkup - new keyboard, or `undefined` to remove it.
   * @param signal - optional abort.
   */
  async editMessageReplyMarkup(chatId, messageId, replyMarkup, signal) {
    return await this.callWithRetry('editMessageReplyMarkup', {
      chat_id: chatId,
      message_id: messageId,
      ...replyMarkup === undefined ? {} : { reply_markup: replyMarkup },
    }, signal)
  }

  /**
   * Show a chat-action indicator (e.g. `typing`) while work is pending.
   * Failures are the caller's to ignore: the indicator is cosmetic.
   * @param chatId - destination chat.
   * @param action - indicator to show.
   * @param signal - optional abort.
   */
  async sendChatAction(chatId, action, signal) {
    await this.call('sendChatAction', { chat_id: chatId, action }, signal)
  }

  /**
   * Acknowledge a callback-query button press (required to stop its spinner).
   * @param callbackQueryId - the callback query id.
   * @param text - optional toast text.
   * @param signal - optional abort.
   */
  async answerCallbackQuery(callbackQueryId, text, signal) {
    await this.call('answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      ...text === undefined ? {} : { text },
    }, signal)
  }

  /**
   * Publish the bot's command menu.
   * @param commands - ordered menu entries.
   * @param signal - optional abort.
   */
  async setMyCommands(commands, signal) {
    await this.call('setMyCommands', {
      commands: commands.map(({ command, description }) => ({ command, description })),
    }, signal)
  }

  /**
   * Read the download descriptor for one file.
   * @param fileId - Telegram file id.
   * @param signal - optional abort.
   * @returns the file path and size Telegram reports.
   */
  async getFile(fileId, signal) {
    return await this.callWithRetry('getFile', { file_id: fileId }, signal)
  }

  /**
   * Download one file's bytes.
   * @param filePath - `file_path` from {@link getFile}.
   * @param signal - optional abort.
   * @returns the file content.
   * @throws {TelegramApiError} when the download fails.
   */
  async downloadFile(filePath, signal) {
    let response
    try {
      response = await fetch(`${this.baseUrl}/file/bot${this.token}/${filePath}`, { signal })
    } catch (error) {
      if (signal !== undefined && signal.aborted) throw error
      throw new TelegramApiError(`telegram file download failed: ${describeFailure(error)}`, undefined)
    }
    if (!response.ok) {
      throw new TelegramApiError(`telegram file download failed (HTTP ${response.status})`, response.status)
    }
    return new Uint8Array(await response.arrayBuffer())
  }

  /**
   * Upload one file.
   * @param method - `sendDocument` or `sendPhoto`.
   * @param chatId - destination chat.
   * @param file - `{ bytes, fileName, mimeType }`.
   * @param caption - optional caption (HTML parse mode).
   * @param signal - optional abort.
   * @returns the accepted message identity.
   */
  async uploadFile(method, chatId, file, caption, signal) {
    // The form is rebuilt per attempt: a FormData body cannot be re-sent.
    const build = () => {
      const form = new FormData()
      form.append('chat_id', String(chatId))
      const field = method === 'sendPhoto' ? 'photo' : 'document'
      form.append(field, new Blob([file.bytes], { type: file.mimeType }), file.fileName)
      if (caption !== undefined && caption.length > 0) {
        form.append('caption', caption)
        form.append('parse_mode', 'HTML')
      }
      return form
    }
    let lastError
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const response = await fetch(this.url(method), { method: 'POST', body: build(), signal })
        const text = await response.text()
        let payload
        try {
          payload = JSON.parse(text)
        } catch {
          throw new TelegramApiError(`telegram ${method} returned non-JSON (HTTP ${response.status})`, response.status)
        }
        if (payload?.ok !== true) {
          throw new TelegramApiError(
            `telegram ${method} error: ${payload?.description ?? 'unknown'}`,
            typeof payload?.error_code === 'number' ? payload.error_code : response.status,
            typeof payload?.parameters?.retry_after === 'number' ? payload.parameters.retry_after : undefined,
          )
        }
        return payload.result
      } catch (error) {
        lastError = error
        if (signal !== undefined && signal.aborted) throw error
        if (!(error instanceof TelegramApiError) || !error.retryable || attempt === 3) throw error
        await sleep(error.retryAfterSec !== undefined ? error.retryAfterSec * 1000 : 1000 * 2 ** (attempt - 1), signal)
      }
    }
    throw lastError
  }
}
