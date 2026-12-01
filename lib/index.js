/**
 * Telegram Companion — a dedicated DeepSeek Harness agent you can talk to
 * through Telegram.
 *
 * Unlike a remote control for existing conversations, this plugin owns exactly
 * one thing: its own agent session, created in its own workspace. The user's
 * normal Harness session is never read, resumed or written to. Every request
 * from Telegram becomes a turn of the companion session, whose files land in
 * the companion workspace and whose reply comes back as a Telegram message.
 *
 * The plugin is a Cordis function plugin: `apply(ctx, config)` registers
 * effects that the harness tears down on unload, so the poller, the timers and
 * the agent session all end with the plugin.
 *
 * @module dsh-telegram-companion
 */

import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'

import { TelegramApiError, TelegramClient, DOCUMENT_LIMIT, PHOTO_LIMIT, DEFAULT_API_BASE } from './client.js'
import {
  buildCallback,
  escapeHtml,
  homeShorten,
  oneLine,
  parseBotCommand,
  parseCallback,
  progressLine,
  renderBytes,
  renderUptime,
  sanitizeText,
  splitEscaped,
  splitMessage,
} from './format.js'
import { CompanionStore, TASK_STATUS } from './store.js'
import { CompanionWorkspace, writeIncomingFile } from './workspace.js'
import { Workspace as SafeWorkspace } from './paths.js'
import { TaskQueue } from './tasks.js'
import { harnessHelpers, normalizeConfig } from './harness.js'

/** Stable Loader identity used by patch diagnostics. */
export const name = 'telegram-companion'

/** Services the companion needs. */
export const inject = ['agents', 'sessions']

/** Default long-poll timeout in seconds (Telegram accepts up to 50). */
const DEFAULT_POLL_TIMEOUT_SEC = 50

/** Default per-message character cap before splitting. */
const DEFAULT_MAX_MESSAGE_CHARS = 4000

/** Default maximum accepted incoming file size (20 MB, Telegram's bot download cap). */
const DEFAULT_MAX_INCOMING_BYTES = 20 * 1024 * 1024

/** Default maximum time to wait for one agent turn. */
const DEFAULT_TASK_TIMEOUT_MS = 30 * 60 * 1000

/** Default maximum wait for a button answer. */
const DEFAULT_APPROVAL_TIMEOUT_MS = 10 * 60 * 1000

/** Backoff ceiling for the poll loop. */
const MAX_BACKOFF_MS = 30_000

/** How often the progress message may be edited, in milliseconds. */
const PROGRESS_MIN_INTERVAL_MS = 2500

/** Environment variable names this plugin reads. */
export const ENV = Object.freeze({
  token: 'TELEGRAM_BOT_TOKEN',
  allowedUserIds: 'TELEGRAM_ALLOWED_USER_IDS',
  workspace: 'TELEGRAM_COMPANION_WORKSPACE',
  logLevel: 'TELEGRAM_COMPANION_LOG_LEVEL',
})

/** The bot's command menu, published through `setMyCommands`. */
const BOT_COMMANDS = Object.freeze([
  { command: 'start', description: 'Начать работу и краткая справка' },
  { command: 'help', description: 'Все команды и возможности' },
  { command: 'status', description: 'Состояние агента и очередь' },
  { command: 'new', description: 'Новая сессия диалога' },
  { command: 'reset', description: 'Сбросить текущий контекст' },
  { command: 'workspace', description: 'Показать рабочую область' },
  { command: 'files', description: 'Файлы, созданные агентом' },
  { command: 'tasks', description: 'Текущие и недавние задачи' },
  { command: 'stop', description: 'Остановить текущую задачу' },
  { command: 'memory', description: 'Показать сохранённую память' },
  { command: 'clear_memory', description: 'Очистить память' },
  { command: 'ping', description: 'Проверить связь' },
])

/**
 * Configuration schema.
 *
 * Validation lives in `normalizeConfig` rather than a schema object, so the
 * plugin carries no dependency on a schema library; the fields and defaults
 * are documented in the README and `.env.example`.
 *
 * @param raw - the configuration row handed to `apply`.
 * @returns the normalised configuration.
 */
export { normalizeConfig }

/**
 * Resolve one environment variable through the launcher snapshot when present.
 * @param ctx - the plugin context.
 * @param variable - exact variable name.
 * @returns the resolved value, or `undefined` when no layer supplies it.
 */
function readEnvironment(ctx, variable) {
  const snapshot = ctx.get('launchEnvironment')
  const resolved = snapshot?.get?.(variable)?.value
  if (resolved !== undefined && resolved !== '') return resolved
  return process.env[variable]
}

/**
 * Parse the comma-separated allowed-user list.
 * @param raw - raw environment value.
 * @returns the parsed user ids.
 */
function parseUserIds(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) return []
  return raw
    .split(',')
    .map(part => Number(part.trim()))
    .filter(value => Number.isSafeInteger(value) && value !== 0)
}

/** Describe a thrown value without trusting its string coercion. */
function describeError(error) {
  if (error instanceof Error) return error.message
  try {
    return String(error)
  } catch {
    return '<unprintable error>'
  }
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
 * Extract the readable text of one assistant message.
 * @param message - the assistant message event payload.
 * @param reasoningMaxChars - cap for the reasoning summary; 0 disables it.
 * @returns the visible text with an optional reasoning summary.
 */
function assistantText(message, reasoningMaxChars = 0) {
  const parts = []
  // rc.5 session events carry the AssistantMessage under data.message; keep
  // accepting a direct message as well for older hosts and lightweight tests.
  const payload = message?.message ?? message
  for (const block of payload?.content ?? []) {
    if (block.type === 'text') parts.push(block.text)
    else if (block.type === 'reasoning' && reasoningMaxChars > 0) {
      const first = String(block.text ?? '').split('\n')[0].trim()
      if (first.length > 0) {
        parts.push(`💭 ${first.length > reasoningMaxChars ? `${first.slice(0, reasoningMaxChars)}…` : first}`)
      }
    }
  }
  return parts.join('\n\n').trim()
}

/**
 * Render a workspace-relative file list as an HTML block.
 * @param files - entries with a relative path and size.
 * @returns the rendered lines.
 */
function renderFileList(files) {
  return files
    .map(file => `• <code>${escapeHtml(file.path)}</code> — ${renderBytes(file.size)}`)
    .join('\n')
}

/**
 * Guess a MIME type from a file extension.
 * @param fileName - file name.
 * @returns the guessed MIME type.
 */
function guessMimeType(fileName) {
  const lower = fileName.toLowerCase()
  const dot = lower.lastIndexOf('.')
  const extension = dot >= 0 ? lower.slice(dot) : ''
  return {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.pdf': 'application/pdf',
    '.zip': 'application/zip',
    '.json': 'application/json',
    '.txt': 'text/plain',
    '.md': 'text/markdown',
    '.csv': 'text/csv',
    '.py': 'text/x-python',
    '.js': 'text/javascript',
    '.ts': 'text/typescript',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  }[extension] ?? 'application/octet-stream'
}

/**
 * The plugin entry point.
 * @param ctx - host context.
 * @param config - configuration row.
 */
export function apply(ctx, config) {
  const settings = normalizeConfig(config)

  // Harness helpers (message construction, branded ids) resolve lazily: inside
  // a profile they come from the installed packages, in tests from the local
  // fallback. They are filled by `start()` before any message is built.
  let helpers = { createUserMessage: undefined, SessionId: undefined }

  // ---- configuration ----
  const token = (typeof settings.token === 'string' && settings.token.length > 0
    ? settings.token
    : readEnvironment(ctx, ENV.token)) ?? ''
  if (String(token).trim().length === 0) {
    throw new Error(
      `telegram-companion: no bot token — set config.token or ${ENV.token} in the environment DeepSeek Harness is launched from`,
    )
  }

  const configuredUsers = Array.isArray(settings.allowedUserIds) && settings.allowedUserIds.length > 0
    ? settings.allowedUserIds
    : parseUserIds(readEnvironment(ctx, ENV.allowedUserIds))
  // An empty allowlist denies everyone: the bot is a shell into the machine, so
  // a missing configuration must fail closed, not open.
  const allowedUserIds = new Set(configuredUsers)

  const apiBase = typeof settings.apiBase === 'string' && settings.apiBase.length > 0
    ? settings.apiBase
    : DEFAULT_API_BASE
  const pollTimeoutSec = settings.pollTimeoutSec ?? DEFAULT_POLL_TIMEOUT_SEC
  const maxMessageChars = settings.maxMessageChars ?? DEFAULT_MAX_MESSAGE_CHARS
  const maxIncomingBytes = settings.maxIncomingBytes ?? DEFAULT_MAX_INCOMING_BYTES
  const taskTimeoutMs = settings.taskTimeoutMs ?? DEFAULT_TASK_TIMEOUT_MS
  const approvalTimeoutMs = settings.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS
  const showToolCalls = settings.showToolCalls ?? true
  const streamProgress = settings.streamProgress ?? true
  const tempCleanupIntervalMs = settings.tempCleanupIntervalMs ?? 6 * 60 * 60 * 1000
  const logLevel = settings.logLevel ?? readEnvironment(ctx, ENV.logLevel) ?? 'info'

  const configuredWorkspace = typeof settings.workspace === 'string' && settings.workspace.length > 0
    ? settings.workspace
    : readEnvironment(ctx, ENV.workspace)

  const client = new TelegramClient(String(token).trim(), apiBase)
  const abort = new AbortController()

  const log = {
    debug: (message) => { if (logLevel === 'debug') ctx.logger.info(`telegram-companion: ${message}`) },
    info: (message) => ctx.logger.info(`telegram-companion: ${message}`),
    warn: (message) => ctx.logger.warn(`telegram-companion: ${message}`),
  }

  /** Resolve the harness home the same way the rest of the harness does. */
  const harnessHome = () => process.env.DSH_HOME ?? join(homedir(), '.dsh')

  // ---- mutable runtime state ----
  let workspace
  let safeWorkspace
  let store
  let queue
  let agent
  let agentHandle
  let activeSessionId
  const pendingApprovals = new Map()
  const pendingConfirmations = new Map()
  let lastProgressAt = 0
  let stopping = false

  /** Pending replies, keyed by agent session id then message id. */
  const replies = new Map()

  // ---- teardown ----
  ctx.effect(() => () => {
    stopping = true
    abort.abort()
    for (const entry of pendingApprovals.values()) entry.settle('cancelled')
    pendingApprovals.clear()
    pendingConfirmations.clear()
  }, 'telegram-companion.lifecycle')

  ctx.effect(() => () => {
    // Dispose the agent so its session flushes and the workspace stops changing.
    const handle = agentHandle
    agentHandle = undefined
    agent = undefined
    if (handle !== undefined) {
      void handle.dispose().catch((error) => ctx.logger.warn(`telegram-companion: disposing the agent failed: ${describeError(error)}`))
    }
  }, 'telegram-companion.agent')

  // ---- startup ----
  const ready = start()

  /**
   * Initialise the workspace, store, queue and agent session.
   * @returns completion once the companion can accept messages.
   */
  async function start() {
    helpers = await harnessHelpers()
    const configured = configuredWorkspace !== undefined && configuredWorkspace.length > 0
      ? configuredWorkspace
      : join(harnessHome(), 'telegram-companion', 'workspace')

    safeWorkspace = await SafeWorkspace.open(configured)
    workspace = await CompanionWorkspace.ensure(safeWorkspace.root)

    store = new CompanionStore(join(harnessHome(), 'telegram-companion', 'state.json'))
    await store.load()

    queue = new TaskQueue({
      store,
      logger: log,
      onChange: async () => { await refreshProgress() },
      run: async (task) => { await runTask(task) },
    })
    await queue.recoverAfterRestart()

    log.info(`workspace ${workspace.root}`)
    log.info(`authorized users: ${allowedUserIds.size === 0 ? 'none (everyone is denied)' : [...allowedUserIds].join(', ')}`)

    if (allowedUserIds.size === 0) {
      log.warn(`no authorized users configured — set ${ENV.allowedUserIds} or config.allowedUserIds; every request will be refused`)
    }

    // Background housekeeping: temp cleanup.
    if (tempCleanupIntervalMs > 0) {
      const timer = setInterval(() => {
        void workspace.clearTemp().then(
          (removed) => { if (removed > 0) log.debug(`cleared ${removed} temp entries`) },
          (error) => log.warn(`temp cleanup failed: ${describeError(error)}`),
        )
      }, tempCleanupIntervalMs)
      timer.unref?.()
      ctx.effect(() => () => clearInterval(timer), 'telegram-companion.tempCleanup')
    }

    void client.setMyCommands(BOT_COMMANDS).catch((error) => {
      log.warn(`setMyCommands failed: ${describeError(error)}`)
    })

    void poll().catch((error) => {
      log.warn(`poll loop stopped: ${describeError(error)}`)
    })

    // Resume anything that was queued before the restart.
    void queue.drain().catch((error) => log.warn(`queue drain failed: ${describeError(error)}`))
  }

  // ---- sessions ----

  /**
   * Resolve the active session for a chat, creating one on first contact.
   * @param chatId - the Telegram chat.
   * @param userId - the Telegram user.
   * @returns the session record.
   */
  async function ensureSession(chatId, userId) {
    const current = store.state.activeByChat[String(chatId)]
    if (current !== undefined) {
      const session = store.state.sessions[current]
      if (session !== undefined && !session.archived) return session
    }
    return await createSession(chatId, userId)
  }

  /**
   * Create a new session for a chat and make it active.
   * @param chatId - the Telegram chat.
   * @param userId - the Telegram user.
   * @param title - optional title.
   * @returns the created session.
   */
  async function createSession(chatId, userId, title) {
    const created = await store.update((state) => {
      const id = randomUUID()
      const now = Date.now()
      const count = Object.values(state.sessions).filter(session => session.chatId === chatId).length + 1
      const session = {
        id,
        userId,
        chatId,
        title: title !== undefined && title.length > 0 ? title : `Диалог ${count}`,
        agentSessionId: undefined,
        createdAt: now,
        updatedAt: now,
        archived: false,
      }
      state.sessions[id] = session
      state.messages[id] = []
      state.activeByChat[String(chatId)] = id
      return session
    })
    log.info(`new session ${created.id} for chat ${chatId}`)
    return created
  }

  /**
   * Append one message to the session mirror.
   * @param sessionId - owning session.
   * @param message - message fields.
   */
  async function appendMessage(sessionId, message) {
    await store.update((state) => {
      const list = state.messages[sessionId] ?? (state.messages[sessionId] = [])
      const seq = list.length === 0 ? 1 : list[list.length - 1].seq + 1
      list.push({
        sessionId,
        seq,
        telegramMessageId: message.telegramMessageId,
        role: message.role,
        text: sanitizeText(message.text),
        createdAt: Date.now(),
        taskId: message.taskId,
      })
      const session = state.sessions[sessionId]
      if (session !== undefined) session.updatedAt = Date.now()
      // Keep the mirror bounded: the harness session log is the full record.
      if (list.length > 400) list.splice(0, list.length - 400)
    })
  }

  // ---- agent ----

  /**
   * Resolve or create the companion agent.
   *
   * The agent is created through the harness factory with the companion
   * workspace as its `cwd`, so its tools are scoped to that directory and it
   * can never reach the user's normal workspace.
   *
   * @param session - the companion session that needs an agent.
   * @returns the live agent.
   */
  async function ensureAgent(session) {
    if (agent !== undefined && activeSessionId === session.id) return agent

    // Dispose a previous agent before switching sessions.
    if (agentHandle !== undefined) {
      const previous = agentHandle
      agentHandle = undefined
      agent = undefined
      await previous.dispose().catch((error) => log.warn(`disposing previous agent failed: ${describeError(error)}`))
    }

    const selection = ctx.get('agentDefaultModel')?.currentSelection?.() ?? {}
    const agentOptions = {}
    if (selection.provider !== undefined && selection.model !== undefined) {
      agentOptions.provider = selection.provider
      agentOptions.model = selection.model
      if (selection.reasoningEffort !== undefined) agentOptions.reasoningEffort = selection.reasoningEffort
    }

    const resumed = await resumeAgent(session, agentOptions)
    if (resumed !== undefined) {
      agent = resumed
      activeSessionId = session.id
      return agent
    }

    const sessionId = helpers.SessionId(`telegram-companion-${session.id}`)
    const handle = await ctx.agents.create({
      sessionId,
      meta: { cwd: workspace.root },
      agentOptions,
    })
    agentHandle = handle
    agent = handle.agent
    activeSessionId = session.id
    await store.update((state) => {
      const record = state.sessions[session.id]
      if (record !== undefined) record.agentSessionId = sessionId
    })
    log.info(`agent session ${sessionId} created for companion session ${session.id}`)
    return agent
  }

  /**
   * Try to resume the persisted agent session recorded for a companion session.
   * @param session - the companion session.
   * @param agentOptions - model route to apply.
   * @returns the live agent, or `undefined` when there is nothing to resume.
   */
  async function resumeAgent(session, agentOptions) {
    if (session.agentSessionId === undefined) return undefined
    if (ctx.get('sessionPersistence') === undefined) return undefined
    try {
      const handle = await ctx.agents.resume({
        resumeSessionId: helpers.SessionId(session.agentSessionId),
        agentOptions,
      })
      agentHandle = handle
      log.info(`agent session ${session.agentSessionId} resumed for companion session ${session.id}`)
      return handle.agent
    } catch (error) {
      log.warn(`resuming ${session.agentSessionId} failed, starting fresh: ${describeError(error)}`)
      await store.update((state) => {
        const record = state.sessions[session.id]
        if (record !== undefined) record.agentSessionId = undefined
      })
      return undefined
    }
  }

  // ---- sending ----

    /**
   * Send pre-rendered HTML, splitting without breaking entities.
   * @param chatId - destination chat.
   * @param html - HTML markup already escaped.
   * @param options - extra send options.
   */
  async function sendHtml(chatId, html, options = {}) {
    for (const chunk of splitMessage(html, maxMessageChars)) {
      await client.sendMessage(chatId, chunk, options)
    }
  }

  // ---- progress ----

  /**
   * Update the live progress message of the running task, throttled.
   *
   * One edited message per task rather than a stream of new ones keeps the chat
   * readable and stays well inside Telegram's rate limits.
   *
   * @param options - `{ force }` to bypass the throttle.
   */
  async function refreshProgress(options = {}) {
    if (!streamProgress) return
    const running = queue?.running()
    if (running === undefined) return
    const now = Date.now()
    if (options.force !== true && now - lastProgressAt < PROGRESS_MIN_INTERVAL_MS) return
    lastProgressAt = now

    const elapsed = Math.round((now - (running.startedAt ?? running.createdAt)) / 1000)
    const html = [
      '🤖 <b>Telegram Companion</b>',
      '',
      progressLine(running.status, `задача <code>${running.id}</code> · ${renderUptime(elapsed)}`),
      `<i>${escapeHtml(running.summary)}</i>`,
    ].join('\n')

    try {
      if (running.progressMessageId === undefined) {
        const sent = await client.sendMessage(running.chatId, html)
        await queue.markProgressMessage(running.id, sent.message_id)
      } else {
        await client.editMessageText(running.chatId, running.progressMessageId, html)
      }
    } catch (error) {
      log.debug(`progress update failed: ${describeError(error)}`)
    }
  }

  // ---- task execution ----

  /**
   * Run one task: send the prompt to the agent and wait for the turn to settle.
   * @param task - the task to run.
   */
  async function runTask(task) {
    const session = store.state.sessions[task.sessionId]
    if (session === undefined) {
      await queue.finish(task.id, {
        status: TASK_STATUS.FAILED,
        error: 'the session this task belonged to no longer exists',
      })
      return
    }

    let activeAgent
    try {
      activeAgent = await ensureAgent(session)
    } catch (error) {
      await queue.finish(task.id, {
        status: TASK_STATUS.FAILED,
        error: `cannot start the companion agent: ${describeError(error)}`,
      })
      return
    }

    const prompt = await composePrompt(task, session)
    const message = helpers.createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: prompt }],
    })

    await appendMessage(session.id, {
      role: 'user',
      text: task.prompt,
      telegramMessageId: task.telegramMessageId,
      taskId: task.id,
    })

    const turn = await awaitTurn(activeAgent, message, task)
    if (turn === undefined) return

    await finishFromTurn(task, session, turn)
  }

  /**
   * Build the exact prompt sent to the agent for one task.
   *
   * The user's words are the request; the surrounding lines tell the agent what
   * it is looking at (received files, the workspace layout) without turning the
   * message into a template the agent has to decode.
   *
   * @param task - the task being run.
   * @param session - owning session.
   * @returns the composed prompt.
   */
  async function composePrompt(task, session) {
    const parts = []
    const attachments = store.state.files.filter(file =>
      file.direction === 'incoming' && file.taskId === task.id && file.state === 'received')
    if (attachments.length > 0) {
      parts.push('Файлы, приложенные к этому запросу (лежат в рабочей области):')
      for (const file of attachments) parts.push(`- ${file.path} (${renderBytes(file.size)})`)
      parts.push('')
    }
    parts.push(task.prompt)
    parts.push('')
    parts.push(`Рабочая область: ${workspace.root}`)
    parts.push('Файлы для пользователя сохраняй в output/ — они будут отправлены в Telegram автоматически.')
    return parts.join('\n')
  }

  /**
   * Send one message to the agent and wait for its turn to settle.
   *
   * The reply is accumulated from `session/event` and bound to this turn, so a
   * turn the user started in the desktop UI cannot leak into the Telegram reply.
   *
   * @param activeAgent - the live agent.
   * @param message - the user message to send.
   * @param task - the owning task, used for cancellation and timeouts.
   * @returns the settled turn, or `undefined` when the task was cancelled.
   */
  async function awaitTurn(activeAgent, message, task) {
    const sessionId = activeAgent.session.id
    const { promise, resolve } = Promise.withResolvers()
    const entry = {
      chatId: task.chatId,
      taskId: task.id,
      buffer: [],
      messageId: message.id,
      turn: undefined,
      settled: false,
      resolve,
    }
    let byMessage = replies.get(sessionId)
    if (byMessage === undefined) {
      byMessage = new Map()
      replies.set(sessionId, byMessage)
    }
    byMessage.set(message.id, entry)

    const timer = setTimeout(() => {
      if (entry.settled) return
      entry.buffer.push(`⚠️ Задача выполняется дольше ${Math.round(taskTimeoutMs / 60000)} мин; показываю промежуточный результат.`)
      settleEntry(sessionId, entry)
    }, taskTimeoutMs)
    timer.unref?.()

    try {
      activeAgent.followup(message)
    } catch (error) {
      clearTimeout(timer)
      byMessage.delete(message.id)
      throw error
    }
    void client.sendChatAction(task.chatId, 'typing').catch(() => {})

    const result = await promise
    clearTimeout(timer)
    byMessage.delete(message.id)
    if (byMessage.size === 0) replies.delete(sessionId)
    return result
  }

  /**
   * Settle one pending reply entry and hand its buffer to the waiter.
   * @param sessionId - the agent session.
   * @param entry - the pending entry.
   */
  function settleEntry(sessionId, entry) {
    if (entry.settled) return
    entry.settled = true
    const text = entry.buffer.join('\n\n').trim()
    entry.resolve({ text, turn: entry.turn })
  }

  /**
   * Finish a task from its settled turn: persist, mirror and report.
   * @param task - the finished task.
   * @param session - owning session.
   * @param turn - the settled turn result.
   */
  async function finishFromTurn(task, session, turn) {
    if (queue.wasCancelled(task.id)) {
      await queue.finish(task.id, { status: TASK_STATUS.CANCELLED, result: turn.text })
      await sendHtml(task.chatId, '⏹ Задача остановлена.')
      return
    }

    const produced = await collectProducedFiles(task)
    if (turn.text.length > 0) {
      await appendMessage(session.id, {
        role: 'assistant',
        text: turn.text,
        telegramMessageId: undefined,
        taskId: task.id,
      })
    }

    const failed = /⚠️\s*\*?\*?agent error/i.test(turn.text)
    await queue.finish(task.id, {
      status: failed ? TASK_STATUS.FAILED : TASK_STATUS.COMPLETED,
      result: turn.text,
      files: produced.map(file => file.path),
    })

    await deliverResult(task, turn.text, produced)
  }

  /**
   * Collect the files a task produced.
   *
   * Only files inside the workspace and on the transferable list are returned;
   * secrets, logs and configuration are excluded by the path layer.
   *
   * @param task - the finished task.
   * @returns the transferable produced files.
   */
  async function collectProducedFiles(task) {
    const since = (task.startedAt ?? task.createdAt) - 2000
    const found = []
    for (const file of await workspace.listFiles(workspace.outputDirectory)) {
      if (file.modifiedAt < since) continue
      if (!safeWorkspace.transferable(file.path)) {
        log.debug(`refusing to transfer ${file.name}`)
        continue
      }
      found.push({ path: safeWorkspace.relative(file.path), absolute: file.path, size: file.size, name: file.name })
    }
    return found
  }

  /**
   * Send the task result: the summary text, then each produced file.
   * @param task - the finished task.
   * @param text - the agent's reply.
   * @param files - produced files.
   */
  async function deliverResult(task, text, files) {
    const header = `✅ <b>Готово</b> · задача <code>${task.id}</code>`

    if (text.length > 0) {
      await sendHtml(task.chatId, `${header}\n\n${escapeHtml(text)}`)
    } else {
      await sendHtml(task.chatId, `${header}\n\n<i>Агент завершил работу без текстового ответа.</i>`)
    }

    if (files.length === 0) return

    const list = files.map(file => `📎 <code>${escapeHtml(file.path)}</code> — ${renderBytes(file.size)}`).join('\n')
    await sendHtml(task.chatId, `Файлы:\n${list}`)

    for (const file of files) {
      await sendFile(task.chatId, file)
    }
  }

  /**
   * Upload one workspace file to a chat.
   * @param chatId - destination chat.
   * @param file - the file descriptor.
   */
  async function sendFile(chatId, file) {
    try {
      const bytes = await readFile(file.absolute)
      if (bytes.length > DOCUMENT_LIMIT) {
        await sendHtml(chatId, `⚠️ <code>${escapeHtml(file.path)}</code> больше 50 МБ и не может быть отправлен в Telegram.`)
        return
      }
      const isImage = /\.(png|jpe?g|webp)$/i.test(file.name) && bytes.length <= PHOTO_LIMIT
      const method = isImage ? 'sendPhoto' : 'sendDocument'
      await client.uploadFile(method, chatId, {
        bytes,
        fileName: file.name,
        mimeType: guessMimeType(file.name),
      }, `<code>${escapeHtml(file.path)}</code>`)
      await store.update((state) => {
        state.files.push({
          path: file.path,
          direction: 'outgoing',
          name: file.name,
          size: bytes.length,
          createdAt: Date.now(),
          sessionId: undefined,
          taskId: undefined,
          state: 'processed',
        })
      })
    } catch (error) {
      log.warn(`sending ${file.path} failed: ${describeError(error)}`)
      await sendHtml(chatId, `⚠️ Не удалось отправить <code>${escapeHtml(file.path)}</code>: ${escapeHtml(describeError(error))}`)
    }
  }

  // ---- incoming files ----

  /**
   * Pick the file reference out of a Telegram message.
   * @param message - incoming message.
   * @returns the file reference and a name, or `undefined`.
   */
  function attachmentOf(message) {
    if (message.document !== undefined) {
      return { ref: message.document, name: message.document.file_name ?? 'document' }
    }
    if (Array.isArray(message.photo) && message.photo.length > 0) {
      return { ref: message.photo[message.photo.length - 1], name: `photo-${Date.now()}.jpg` }
    }
    if (message.audio !== undefined) return { ref: message.audio, name: message.audio.file_name ?? 'audio' }
    if (message.voice !== undefined) return { ref: message.voice, name: `voice-${Date.now()}.ogg` }
    if (message.video !== undefined) return { ref: message.video, name: message.video.file_name ?? 'video.mp4' }
    return undefined
  }

  /**
   * Download one incoming file into the workspace.
   * @param chatId - the chat that sent it.
   * @param session - the owning session.
   * @param attachment - the Telegram file reference and name.
   * @param taskId - the task the file belongs to.
   * @returns the stored file record, or `undefined` when refused.
   */
  async function receiveFile(chatId, session, attachment, taskId) {
    const { ref, name } = attachment
    const declaredSize = Number(ref.file_size ?? 0)
    if (declaredSize > maxIncomingBytes) {
      await sendHtml(chatId, `⚠️ Файл <code>${escapeHtml(name)}</code> больше допустимых ${renderBytes(maxIncomingBytes)}.`)
      return undefined
    }

    const info = await client.getFile(ref.file_id)
    if (typeof info?.file_path !== 'string') {
      await sendHtml(chatId, `⚠️ Telegram не отдал путь к файлу <code>${escapeHtml(name)}</code>.`)
      return undefined
    }
    const bytes = await client.downloadFile(info.file_path)
    if (bytes.length > maxIncomingBytes) {
      await sendHtml(chatId, `⚠️ Файл <code>${escapeHtml(name)}</code> больше допустимых ${renderBytes(maxIncomingBytes)}.`)
      return undefined
    }

    const target = await writeIncomingFile(workspace.incomingDirectory, name, bytes)
    const relativePath = safeWorkspace.relative(target)
    const record = await store.update((state) => {
      const entry = {
        path: relativePath,
        direction: 'incoming',
        name,
        size: bytes.length,
        createdAt: Date.now(),
        sessionId: session.id,
        taskId,
        state: 'received',
      }
      state.files.push(entry)
      return entry
    })
    log.info(`received ${name} (${renderBytes(bytes.length)}) into ${relativePath}`)
    return record
  }

  // ---- Telegram polling ----

  /**
   * Long-poll the Telegram API until the plugin unloads.
   */
  async function poll() {
    let offset = 0
    let backoffMs = 1000
    while (!abort.signal.aborted && !stopping) {
      try {
        const updates = await client.getUpdates(offset, pollTimeoutSec, abort.signal)
        backoffMs = 1000
        const seen = new Set()
        for (const update of updates ?? []) {
          if (update.update_id >= offset) offset = update.update_id + 1
          // A redelivered update must never run the same request twice.
          if (seen.has(update.update_id)) continue
          seen.add(update.update_id)
          void handleUpdate(update).catch((error) => log.warn(`update ${update.update_id} failed: ${describeError(error)}`))
        }
      } catch (error) {
        if (abort.signal.aborted || stopping) return
        if (error instanceof TelegramApiError && error.code === 409) {
          log.warn('409 Conflict — another getUpdates instance is polling; this poller stops')
          return
        }
        log.warn(`getUpdates failed: ${describeError(error)}; retrying in ${backoffMs}ms`)
        await sleep(backoffMs, abort.signal)
        backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS)
      }
    }
  }

  /**
   * Handle one update; never throws to the poll loop.
   * @param update - the Telegram update.
   */
  async function handleUpdate(update) {
    await ready
    if (update.callback_query !== undefined) {
      await handleCallback(update.callback_query)
      return
    }
    const message = update.message
    if (message === undefined) return

    const userId = message.from?.id
    const chatId = message.chat?.id
    if (chatId === undefined) return

    if (!isAuthorized(userId, chatId)) {
      await refuse(chatId, userId, message.text)
      return
    }
    // Private chats only: a bot that answers in a group leaks the user's work.
    if (message.chat.type !== 'private') {
      await client.sendMessage(chatId, 'Этот бот работает только в личном чате.').catch(() => {})
      return
    }

    try {
      await handleMessage(message, userId)
    } catch (error) {
      log.warn(`handling a message from ${userId} failed: ${describeError(error)}`)
      await sendHtml(chatId, `⚠️ Ошибка обработки: ${escapeHtml(describeError(error))}`).catch(() => {})
    }
  }

  /**
   * Whether a sender may use the bot.
   * @param userId - Telegram user id.
   * @param chatId - Telegram chat id.
   * @returns whether the sender is authorized.
   */
  function isAuthorized(userId, chatId) {
    if (allowedUserIds.size === 0) return false
    // The user id is the identity. It is only absent for a channel post, where
    // there is no user to authorize; nothing is accepted there.
    if (userId !== undefined) return allowedUserIds.has(userId)
    return false
  }

  /**
   * Refuse an unauthorized sender, revealing nothing about the bot's state.
   * @param chatId - the chat to answer.
   * @param userId - the sender.
   * @param text - the message text, used only to decide whether to answer.
   */
  async function refuse(chatId, userId, text) {
    log.warn(`refused ${userId ?? 'unknown user'} in chat ${chatId}`)
    if (typeof text !== 'string' || !text.trimStart().startsWith('/')) return
    await client.sendMessage(
      chatId,
      `Доступ запрещён.\n\nВаш User ID: <code>${escapeHtml(String(userId ?? chatId))}</code>\n`
      + 'Добавьте его в <code>TELEGRAM_ALLOWED_USER_IDS</code> и перезапустите DeepSeek Harness.',
    ).catch(() => {})
  }

  /**
   * Dispatch one authorized message.
   * @param message - the incoming message.
   * @param userId - the authorized sender.
   */
  async function handleMessage(message, userId) {
    const chatId = message.chat.id
    const text = typeof message.text === 'string' ? message.text : (message.caption ?? '')

    const attachment = attachmentOf(message)
    if (attachment !== undefined) {
      await handleIncomingFile(message, userId, attachment, text)
      return
    }

    if (typeof message.text !== 'string' || message.text.trim().length === 0) {
      await sendHtml(chatId, 'Пустое сообщение. Напишите запрос текстом или приложите файл.')
      return
    }

    const parsed = parseBotCommand(message.text)
    if (parsed !== undefined) {
      await handleCommand(chatId, userId, parsed.command, parsed.rawInput)
      return
    }

    await submitRequest(chatId, userId, message.text.trim(), message.message_id)
  }

  /**
   * Handle a message that carries a file.
   *
   * A caption is the request; without one the file is still accepted and the
   * agent is told what arrived, so the user never has to repeat the upload.
   *
   * @param message - the incoming message.
   * @param userId - the authorized sender.
   * @param attachment - the file reference.
   * @param caption - the message caption.
   */
  async function handleIncomingFile(message, userId, attachment, caption) {
    const chatId = message.chat.id
    const session = await ensureSession(chatId, userId)
    const prompt = caption.trim().length > 0
      ? caption.trim()
      : `Я отправил файл «${attachment.name}». Посмотри его и скажи, что можно с ним сделать.`

    // Reserve the task first so the file record can name it.
    const { task } = await queue.enqueue({
      sessionId: session.id,
      chatId,
      telegramMessageId: message.message_id,
      prompt,
    }, { autostart: false })

    let record
    try {
      record = await receiveFile(chatId, session, attachment, task.id)
    } catch (error) {
      await queue.finish(task.id, {
        status: TASK_STATUS.FAILED,
        error: `не удалось получить файл: ${describeError(error)}`,
      })
      await sendHtml(chatId, `⚠️ Не удалось получить файл: ${escapeHtml(describeError(error))}`)
      return
    }
    if (record === undefined) {
      await queue.finish(task.id, { status: TASK_STATUS.FAILED, error: 'файл отклонён' })
      return
    }

    await appendMessage(session.id, {
      role: 'user',
      text: `${prompt}\n[файл: ${record.path}, ${renderBytes(record.size)}]`,
      telegramMessageId: message.message_id,
      taskId: task.id,
    })

    await sendHtml(chatId, `📥 Получен файл <code>${escapeHtml(record.path)}</code> (${renderBytes(record.size)}).\n\n${escapeHtml(prompt)}`)
    void queue.drain().catch((error) => log.warn(`queue drain failed: ${describeError(error)}`))
  }

  /**
   * Queue one plain request.
   * @param chatId - requesting chat.
   * @param userId - requesting user.
   * @param prompt - the request text.
   * @param telegramMessageId - the originating message id.
   */
  async function submitRequest(chatId, userId, prompt, telegramMessageId) {
    const session = await ensureSession(chatId, userId)
    const { task, duplicate } = await queue.enqueue({
      sessionId: session.id,
      chatId,
      telegramMessageId,
      prompt,
    }, { autostart: false })
    if (duplicate) {
      log.debug(`duplicate request ignored for task ${task.id}`)
      return
    }

    const ahead = queue.activeTasks().filter(entry => entry.id !== task.id).length
    if (ahead > 0) {
      await sendHtml(chatId, `⏸ Задача <code>${task.id}</code> поставлена в очередь (впереди: ${ahead}).`)
    } else {
      await sendHtml(chatId, `⏳ Принял задачу <code>${task.id}</code>.`)
    }
    void queue.drain().catch((error) => log.warn(`queue drain failed: ${describeError(error)}`))
  }

  // ---- callbacks ----

  /**
   * Handle one inline-button press.
   * @param query - the callback query.
   */
  async function handleCallback(query) {
    const userId = query.from?.id
    const chatId = query.message?.chat.id
    if (chatId === undefined || !isAuthorized(userId, chatId)) {
      await client.answerCallbackQuery(query.id, 'нет доступа').catch(() => {})
      return
    }

    const parsed = parseCallback(query.data ?? '')
    if (parsed === undefined) {
      await client.answerCallbackQuery(query.id, 'кнопка устарела').catch(() => {})
      return
    }

    if (parsed.verb === 'approve' || parsed.verb === 'reject') {
      const entry = pendingApprovals.get(parsed.token)
      if (entry === undefined) {
        await client.answerCallbackQuery(query.id, 'запрос уже закрыт').catch(() => {})
        return
      }
      pendingApprovals.delete(parsed.token)
      entry.clearTimer()
      const approve = parsed.verb === 'approve'
      await client.answerCallbackQuery(query.id, approve ? 'разрешено' : 'отклонено').catch(() => {})
      entry.settle(approve ? 'allowed-once' : 'rejected')
      if (query.message !== undefined) {
        await client.editMessageText(
          chatId,
          query.message.message_id,
          `${entry.text}\n\n${approve ? '✅ <b>Разрешено</b> (однократно).' : '❌ <b>Отклонено</b>.'}`,
          { replyMarkup: { inline_keyboard: [] } },
        ).catch(() => {})
      }
      const running = queue?.running()
      if (running !== undefined) await queue.markResumed(running.id)
      return
    }

    if (parsed.verb === 'confirm' || parsed.verb === 'cancel') {
      const entry = pendingConfirmations.get(parsed.token)
      if (entry === undefined) {
        await client.answerCallbackQuery(query.id, 'подтверждение устарело').catch(() => {})
        return
      }
      pendingConfirmations.delete(parsed.token)
      entry.clearTimer()
      const confirmed = parsed.verb === 'confirm'
      await client.answerCallbackQuery(query.id, confirmed ? 'подтверждено' : 'отменено').catch(() => {})
      if (query.message !== undefined) {
        await client.editMessageText(
          chatId,
          query.message.message_id,
          `${entry.text}\n\n${confirmed ? '✅ <b>Подтверждено</b>.' : '❌ <b>Отменено</b>.'}`,
          { replyMarkup: { inline_keyboard: [] } },
        ).catch(() => {})
      }
      if (confirmed) await entry.run().catch((error) => log.warn(`confirmed action failed: ${describeError(error)}`))
      return
    }

    await client.answerCallbackQuery(query.id, 'неизвестное действие').catch(() => {})
  }

  /**
   * Ask for confirmation of a dangerous action.
   *
   * The token binds the buttons to this exact action, so a keyboard left over
   * from an earlier prompt cannot confirm a later one.
   *
   * @param chatId - chat to ask in.
   * @param text - what is being confirmed.
   * @param run - the action to perform on confirmation.
   */
  async function askConfirmation(chatId, text, run) {
    const token = randomUUID()
    const rendered = escapeHtml(text)
    const timer = setTimeout(() => {
      pendingConfirmations.delete(token)
    }, approvalTimeoutMs)
    timer.unref?.()
    pendingConfirmations.set(token, { text: rendered, run, clearTimer: () => clearTimeout(timer) })
    const keyboard = {
      inline_keyboard: [[
        { text: '✅ Подтвердить', callback_data: buildCallback('confirm', token) },
        { text: '❌ Отмена', callback_data: buildCallback('cancel', token) },
      ]],
    }
    await client.sendMessage(chatId, `⚠️ <b>Подтверждение</b>\n\n${rendered}`, { replyMarkup: keyboard })
  }

  // ---- commands ----

  /**
   * Dispatch one bot command.
   * @param chatId - the chat.
   * @param userId - the sender.
   * @param command - lowercase command name.
   * @param rawInput - text after the command.
   */
  async function handleCommand(chatId, userId, command, rawInput) {
    switch (command) {
      case 'start':
      case 'help':
        await sendHtml(chatId, helpCard())
        return
      case 'ping': {
        const started = Date.now()
        await sendHtml(chatId, `🏓 Понг. Ответ за ${Date.now() - started} мс.\nАгент: ${agent === undefined ? 'не запущен' : 'готов'}`)
        return
      }
      case 'status':
        await sendHtml(chatId, statusCard(chatId))
        return
      case 'new': {
        const session = await createSession(chatId, userId)
        agent = undefined
        await sendHtml(chatId, `🆕 Новая сессия: <b>${escapeHtml(session.title)}</b>.\nПредыдущая история сохранена.`)
        return
      }
      case 'reset': {
        await askConfirmation(
          chatId,
          'Сбросить контекст текущего диалога? История сохранится, но агент начнёт с чистого листа.',
          async () => {
            const session = await ensureSession(chatId, userId)
            await store.update((state) => {
              const record = state.sessions[session.id]
              if (record !== undefined) record.agentSessionId = undefined
            })
            agent = undefined
            if (agentHandle !== undefined) {
              const previous = agentHandle
              agentHandle = undefined
              await previous.dispose().catch(() => {})
            }
            await sendHtml(chatId, '🧹 Контекст сброшен. Файлы рабочей области не тронуты.')
          },
        )
        return
      }
      case 'workspace': {
        const counts = await workspaceSummary()
        await sendHtml(chatId, [
          '📁 <b>Рабочая область</b>',
          '',
          `<code>${escapeHtml(homeShorten(workspace.root, homedir()))}</code>`,
          '',
          `Файлов в output: ${counts.output}`,
          `Получено файлов: ${counts.incoming}`,
          `Проектов: ${counts.projects}`,
        ].join('\n'))
        return
      }
      case 'files': {
        const files = (await workspace.listFiles(workspace.outputDirectory))
          .filter(file => safeWorkspace.transferable(file.path))
          .slice(0, 20)
        if (files.length === 0) {
          await sendHtml(chatId, '📂 В <code>output/</code> пока нет файлов.')
          return
        }
        const entries = files.map(file => ({ path: safeWorkspace.relative(file.path), size: file.size }))
        await sendHtml(chatId, `📂 <b>Файлы в output/</b>\n\n${renderFileList(entries)}`)
        return
      }
      case 'tasks':
        await sendHtml(chatId, tasksCard())
        return
      case 'stop': {
        const running = queue.running()
        if (running === undefined) {
          const queued = queue.activeTasks()
          if (queued.length === 0) {
            await sendHtml(chatId, 'Нечего останавливать: очередь пуста.')
            return
          }
          for (const task of queued) await queue.requestCancel(task.id)
          await sendHtml(chatId, `⏹ Отменено задач в очереди: ${queued.length}.`)
          return
        }
        await queue.requestCancel(running.id)
        if (agent !== undefined) agent.cancel({ kind: 'user' })
        await sendHtml(chatId, `⏹ Останавливаю задачу <code>${running.id}</code>.`)
        return
      }
      case 'memory': {
        const memory = await workspace.describeMemory()
        await sendHtml(chatId, [
          '🧠 <b>Память Companion</b>',
          '',
          '<b>context.md</b>',
          `<pre>${escapeHtml(oneLine(memory.context, 700))}</pre>`,
          '<b>preferences.md</b>',
          `<pre>${escapeHtml(oneLine(memory.preferences, 700))}</pre>`,
        ].join('\n'))
        return
      }
      case 'clear_memory': {
        await askConfirmation(
          chatId,
          'Очистить память Companion? Файлы рабочей области останутся на месте.',
          async () => {
            await workspace.clearMemory()
            await sendHtml(chatId, '🧠 Память очищена и восстановлена к значениям по умолчанию.')
          },
        )
        return
      }
      default:
        await sendHtml(chatId, `Неизвестная команда <code>/${escapeHtml(command)}</code>. Список: /help`)
    }
  }

  /**
   * Render the `/help` card.
   * @returns the HTML card.
   */
  function helpCard() {
    return [
      '🤖 <b>Telegram Companion</b>',
      '',
      'Пишите обычным текстом — это запрос к агенту DeepSeek Harness в отдельной рабочей области. Прикрепляйте файлы: подпись к файлу станет заданием.',
      '',
      '<b>Команды</b>',
      '/status — состояние агента и очередь',
      '/new — новая сессия диалога',
      '/reset — сбросить контекст',
      '/workspace — рабочая область',
      '/files — файлы, созданные агентом',
      '/tasks — текущие и недавние задачи',
      '/stop — остановить задачу',
      '/memory — сохранённая память',
      '/clear_memory — очистить память',
      '/ping — проверить связь',
      '/help — эта справка',
      '',
      'Готовые файлы агент сохраняет в <code>output/</code> и присылает их сюда автоматически.',
    ].join('\n')
  }

  /**
   * Render the `/status` card.
   * @param chatId - the requesting chat.
   * @returns the HTML card.
   */
  function statusCard(chatId) {
    const running = queue.running()
    const active = queue.activeTasks()
    const sessionId = store.state.activeByChat[String(chatId)]
    const session = sessionId === undefined ? undefined : store.state.sessions[sessionId]
    return [
      '📊 <b>Состояние</b>',
      '',
      `Агент: ${agent === undefined ? 'не запущен' : escapeHtml(agent.status ?? 'idle')}`,
      `Сессия: ${session === undefined ? '—' : escapeHtml(session.title)}`,
      `В работе: ${running === undefined ? 'нет' : `<code>${running.id}</code>`}`,
      `В очереди: ${active.filter(task => task.status === TASK_STATUS.QUEUED).length}`,
      `Harness: ${agent === undefined ? 'ожидает' : 'подключён'}`,
      `Uptime: ${renderUptime(process.uptime())}`,
    ].join('\n')
  }

  /**
   * Render the `/tasks` card.
   * @returns the HTML card.
   */
  function tasksCard() {
    const tasks = queue.list().slice(0, 10)
    if (tasks.length === 0) return '📋 Задач пока нет.'
    const lines = ['📋 <b>Задачи</b>', '']
    for (const task of tasks) {
      const icon = {
        QUEUED: '⏸',
        RUNNING: '⏳',
        WAITING_FOR_APPROVAL: '🔒',
        COMPLETED: '✅',
        FAILED: '⚠️',
        CANCELLED: '⏹',
      }[task.status] ?? '•'
      const when = new Date(task.createdAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
      lines.push(`${icon} <code>${task.id}</code> ${when} — ${escapeHtml(oneLine(task.summary, 60))}`)
      if (task.files.length > 0) lines.push(`   📎 ${task.files.length} файл(ов)`)
    }
    return lines.join('\n')
  }

  /**
   * Count the workspace's main collections.
   * @returns counts for the `/workspace` card.
   */
  async function workspaceSummary() {
    const output = await workspace.listFiles(workspace.outputDirectory)
    const incoming = await workspace.listFiles(workspace.incomingDirectory)
    let projects = []
    try {
      const { readdir } = await import('node:fs/promises')
      projects = (await readdir(join(workspace.root, 'projects'), { withFileTypes: true }))
        .filter(entry => entry.isDirectory())
    } catch {
      projects = []
    }
    return { output: output.length, incoming: incoming.length, projects: projects.length }
  }

  // ---- harness events ----

  // Assistant output for the turn our message created. Bound by turn number so
  // a turn the user started in the desktop UI never leaks into a Telegram reply.
  ctx.on('session/event', (session, event) => {
    const byMessage = replies.get(session.id)
    if (byMessage === undefined) return
    if (event.type === 'assistant/message') {
      const text = assistantText(event.data.message, 0)
      if (text.length === 0) return
      for (const entry of byMessage.values()) {
        if (entry.turn !== undefined && entry.turn === event.data.turn) entry.buffer.push(text)
      }
      return
    }
    if (event.type === 'turn/end') {
      for (const entry of [...byMessage.values()]) {
        if (entry.turn === event.data.turn) settleEntry(session.id, entry)
      }
      return
    }
    if (event.type === 'tool/call' && showToolCalls) {
      for (const entry of byMessage.values()) {
        if (entry.turn !== undefined && entry.turn === event.data.turn) {
          log.debug(`tool ${event.data.name}`)
        }
      }
    }
  })

  // Our follow-up's message id is claimed into a turn; remember which one.
  ctx.on('agent/inbox/claimed', (payload) => {
    const byMessage = replies.get(payload.agent.session.id)
    if (byMessage === undefined) return
    const entry = byMessage.get(payload.message.id)
    if (entry === undefined) return
    entry.turn = payload.turn
    if (entry.taskId !== undefined) void queue.markTurn(entry.taskId, payload.turn).catch(() => {})
  })

  // A discarded follow-up never gets a turn; settle it instead of waiting.
  ctx.on('agent/inbox/discarded', (payload) => {
    const byMessage = replies.get(payload.agent.session.id)
    const entry = byMessage?.get(payload.message.id)
    if (entry === undefined) return
    entry.buffer.push('⚠️ Сообщение было отброшено до обработки агентом.')
    settleEntry(payload.agent.session.id, entry)
  })

  // Terminal agent failures land in the buffer so the user sees the reason.
  ctx.on('agent/error', (payload) => {
    const byMessage = replies.get(payload.agent.session.id)
    if (byMessage === undefined) return
    for (const entry of byMessage.values()) {
      if (entry.turn === payload.turn) {
        entry.buffer.push(`⚠️ agent error: ${describeError(payload.error)}`)
      }
    }
  })

  // Idle is a fallback: `turn/end` normally settles the reply first.
  ctx.on('agent/status', (payload) => {
    const byMessage = replies.get(payload.agent.session.id)
    if (byMessage === undefined) return
    if (payload.status === 'idle') {
      for (const entry of [...byMessage.values()]) settleEntry(payload.agent.session.id, entry)
    }
  })

  ctx.on('agent/disposed', (payload) => {
    const byMessage = replies.get(payload.agent.session.id)
    if (byMessage === undefined) return
    for (const entry of byMessage.values()) {
      entry.buffer.push('⚠️ Агент был остановлен во время выполнения задачи.')
      settleEntry(payload.agent.session.id, entry)
    }
  })

  // ---- approvals ----

  // Approvals go through the harness's own seam: the Web UI and Telegram both
  // see the request and the first answer wins. Telegram is never a second,
  // parallel approval system.
  ctx.on('approval/request', (request, next) => {
    if (allowedUserIds.size === 0) return next()
    if (request.signal !== undefined && request.signal.aborted) return Promise.resolve('cancelled')

    const chatId = [...allowedUserIds][0]
    const token = randomUUID()
    const { promise, resolve } = Promise.withResolvers()
    let settled = false
    const settle = (outcome) => {
      if (settled) return
      settled = true
      resolve(outcome)
    }

    const text = [
      '🔒 <b>Требуется подтверждение</b>',
      `Инструмент: <code>${escapeHtml(request.toolName)}</code>`,
      request.reason !== undefined && request.reason !== ''
        ? `Причина: ${escapeHtml(request.reason)}`
        : 'Причина: не указана',
    ].join('\n')

    const timer = setTimeout(() => {
      settle('cancelled')
      const entry = pendingApprovals.get(token)
      pendingApprovals.delete(token)
      if (entry !== undefined && entry.messageId !== undefined) {
        void client.editMessageText(chatId, entry.messageId, `${entry.text}\n\n⏹ <b>Отменено</b> (нет ответа).`, {
          replyMarkup: { inline_keyboard: [] },
        }).catch(() => {})
      }
    }, approvalTimeoutMs)
    timer.unref?.()

    const entry = {
      settle,
      text,
      messageId: undefined,
      clearTimer: () => clearTimeout(timer),
    }
    pendingApprovals.set(token, entry)

    if (request.signal !== undefined) {
      request.signal.addEventListener('abort', () => {
        settle('cancelled')
        pendingApprovals.delete(token)
        clearTimeout(timer)
      }, { once: true })
    }

    void (async () => {
      try {
        const keyboard = {
          inline_keyboard: [[
            { text: '✅ Разрешить', callback_data: buildCallback('approve', token) },
            { text: '❌ Отклонить', callback_data: buildCallback('reject', token) },
          ]],
        }
        const sent = await client.sendMessage(chatId, text, { replyMarkup: keyboard })
        entry.messageId = sent.message_id
        // Reflect the approval on the running task.
        const running = queue?.running()
        if (running !== undefined) await queue.markWaiting(running.id)
      } catch (error) {
        log.warn(`forwarding approval failed, leaving it to the Web UI: ${describeError(error)}`)
        pendingApprovals.delete(token)
        clearTimeout(timer)
        // Delegate to the rest of the chain; a chain that answers nothing is a
        // fail-closed `unavailable`, never an undefined outcome.
        void Promise.resolve(next()).then(
          outcome => settle(outcome ?? 'unavailable'),
          () => settle('unavailable'),
        )
      }
    })()

    // The Web UI answer also settles this request; the first answer wins.
    // `undefined` and `'unavailable'` both mean "the rest of the chain answered
    // nothing", which is not an answer: Telegram stays the live channel.
    void Promise.resolve(next()).then((outcome) => {
      if (outcome === undefined || outcome === 'unavailable') return
      if (settled) return
      settle(outcome)
      pendingApprovals.delete(token)
      clearTimeout(timer)
      const running = queue?.running()
      if (running !== undefined) void queue.markResumed(running.id).catch(() => {})
    }, () => settle('unavailable'))

    return promise
  }, true)

  log.info(`bot active (${allowedUserIds.size} authorized user(s))`)
}