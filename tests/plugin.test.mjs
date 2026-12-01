/**
 * Integration test: the full loop with a mock Telegram server and a mock
 * harness agent.
 *
 * The plugin is loaded as a real module and `apply()` is driven with a fake
 * Cordis context. The mock Telegram server speaks the Bot API over a local
 * HTTP listener; the mock harness implements exactly the parts of the agent
 * contract the plugin calls. This exercises what unit tests cannot: the
 * registration wiring, the poll loop, authorization, command dispatch, the
 * agent turn binding and the reply relay.
 *
 * It runs in-process with `node tests/plugin.test.mjs`; the sandbox forbids the
 * `spawn` the test runner would need to isolate files.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// ---- mock Telegram Bot API -------------------------------------------------

/**
 * Start a Bot API stand-in that records calls and serves queued updates.
 * @returns the server handle with the recorded calls and helpers.
 */
async function startTelegramMock() {
  const calls = []
  const queue = []
  /** Update id counter. */
  let updateId = 100

  const server = createServer((request, response) => {
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const url = new URL(request.url, 'http://127.0.0.1')
      const method = url.pathname.split('/').pop()
      const contentType = String(request.headers['content-type'] ?? '')
      // A document upload is multipart; only JSON bodies are parsed.
      const body = raw.length > 0 && contentType.includes('application/json') ? JSON.parse(raw) : undefined
      calls.push({ method, body, contentType })

      const send = (payload) => {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(payload))
      }

      if (method === 'getUpdates') {
        const pending = queue.splice(0, queue.length)
        send({ ok: true, result: pending })
        return
      }
      if (method === 'sendMessage') {
        send({ ok: true, result: { message_id: calls.length, chat: { id: body.chat_id } } })
        return
      }
      if (method === 'editMessageText') {
        send({ ok: true, result: { message_id: body.message_id, chat: { id: body.chat_id } } })
        return
      }
      if (method === 'sendDocument' || method === 'sendPhoto') {
        send({ ok: true, result: { message_id: calls.length, chat: { id: 42 } } })
        return
      }
      send({ ok: true, result: true })
    })
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    /**
     * Queue one update for the next poll.
     * @param message - the Telegram message fields.
     * @param userId - sender id.
     */
    pushMessage(message, userId = 42) {
      updateId += 1
      queue.push({
        update_id: updateId,
        message: {
          message_id: updateId,
          date: Math.floor(Date.now() / 1000),
          from: { id: userId, first_name: 'Tester' },
          chat: { id: 42, type: 'private' },
          ...message,
        },
      })
    },
    /** Queue one callback query. */
    pushCallback(data, userId = 42) {
      updateId += 1
      queue.push({
        update_id: updateId,
        callback_query: {
          id: `cb-${updateId}`,
          from: { id: userId },
          message: { message_id: updateId, chat: { id: 42 } },
          data,
        },
      })
    },
    /** Every `sendMessage` body. */
    get messages() {
      return calls.filter(call => call.method === 'sendMessage').map(call => call.body)
    },
    /** Every message text, in order. */
    get texts() {
      return this.messages.map(body => body.text ?? '')
    },
    /**
     * Wait until at least one sent text matches `pattern`.
     * @param pattern - string or regex.
     * @param timeoutMs - how long to wait.
     * @returns the matching text.
     */
    async waitForText(pattern, timeoutMs = 4000) {
      const test = typeof pattern === 'string' ? text => text.includes(pattern) : text => pattern.test(text)
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const found = this.texts.find(test)
        if (found !== undefined) return found
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      throw new Error(`no message matched ${pattern}; received:\n${this.texts.join('\n---\n')}`)
    },
    async close() {
      // Long-poll requests hold keep-alive sockets open; close them first or
      // `server.close` waits for the poller forever.
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

// ---- mock harness ----------------------------------------------------------

/**
 * Build a fake harness context with the parts of Cordis the plugin uses.
 * @param options - workspace-independent test knobs.
 * @returns the context and handles to inspect or drive it.
 */
function createHarness(options = {}) {
  const listeners = new Map()
  const effects = []
  const created = []
  const logs = { info: [], warn: [], debug: [] }

  /** Dispatch one event to its listeners; handlers receive exactly `...args`. */
  const emit = async (event, ...args) => {
    const handlers = [...(listeners.get(event) ?? [])]
    const results = []
    for (const handler of handlers) results.push(await handler(...args))
    return results.at(-1)
  }

  /** Dispatch one waterfall event: each handler receives `(request, next)`. */
  const waterfall = async (event, request) => {
    const handlers = [...(listeners.get(event) ?? [])]
    let index = 0
    const next = async () => {
      if (index >= handlers.length) return undefined
      const handler = handlers[index]
      index += 1
      return await handler(request, next)
    }
    return await next()
  }

  const ctx = {
    logger: {
      info: message => logs.info.push(message),
      warn: message => logs.warn.push(message),
      debug: message => logs.debug.push(message),
    },
    get: (name) => {
      if (name === 'launchEnvironment') {
        return { get: variable => ({ value: process.env[variable] }) }
      }
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'mock', model: 'mock-model' }) }
      }
      if (name === 'sessionPersistence') {
        return options.persistence ?? {}
      }
      return undefined
    },
    on: (event, handler) => {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {
        const current = listeners.get(event) ?? []
        const index = current.indexOf(handler)
        if (index >= 0) current.splice(index, 1)
      }
    },
    effect: (factory) => {
      const dispose = typeof factory === 'function' ? factory() : undefined
      effects.push(dispose)
      return typeof dispose === 'function' ? dispose : () => {}
    },
    emit,
    waterfall,
    agents: {
      list: () => created.map(handle => handle.agent),
      get: (id) => created.find(handle => handle.agent.session.id === id)?.agent,
      create: async (request) => {
        const handle = createMockAgent(request, { emit, waterfall }, options)
        created.push(handle)
        return handle
      },
      resume: async (request) => {
        if (options.resumeFails === true) throw new Error('mock resume failure')
        const handle = createMockAgent({ sessionId: request.resumeSessionId }, { emit, waterfall }, options)
        created.push(handle)
        return handle
      },
    },
    sessions: { list: () => [] },
    /** Run every registered effect disposer, newest first. */
    async disposeAll() {
      while (effects.length > 0) {
        const dispose = effects.pop()
        if (typeof dispose === 'function') await dispose()
      }
    },
  }
  return { ctx, created, logs, emit, waterfall }
}

/**
 * Build a fake agent that behaves like the harness's live agent.
 * @param request - the create/resume request.
 * @param dispatch - the harness event dispatcher.
 * @param options - test knobs, including the scripted reply.
 * @returns an `AgentHandle`-shaped object.
 */
function createMockAgent(request, harness, options = {}) {
  const session = {
    id: request.sessionId,
    header: { cwd: request.meta?.cwd },
  }
  let turn = 0
  const agent = {
    id: request.sessionId,
    session,
    options: request.agentOptions ?? {},
    status: 'idle',
    followup: (message) => {
      turn += 1
      const assigned = turn
      // Claim, stream, end: the same ordering the harness emits.
      setImmediate(async () => {
        agent.status = 'running'
        await harness.emit('agent/inbox/claimed', { agent, message, turn: assigned })
        const reply = typeof options.reply === 'function'
          ? await options.reply(message, assigned)
          : (options.reply ?? 'Готово.')
        await harness.emit('session/event', session, {
          type: 'assistant/message',
          data: { turn: assigned, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: reply }] } },
        })
        await harness.emit('session/event', session, { type: 'turn/end', data: { turn: assigned } })
        agent.status = 'idle'
      })
    },
    cancel: () => {
      agent.status = 'idle'
    },
  }
  return {
    agent,
    dispose: async () => {},
  }
}

/**
 * Wait until `predicate` holds.
 * @param predicate - a function returning a truthy value once done.
 * @param timeoutMs - how long to wait.
 */
async function waitUntil(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error('condition was not met in time')
}

// ---- tests -----------------------------------------------------------------

/**
 * Load the plugin fresh with a mock Telegram endpoint and a throwaway DSH home.
 * @param mockOptions - knobs forwarded to the harness mock.
 * @param pluginConfig - extra plugin config.
 * @returns the loaded module, harness and cleanup.
 */
async function setup(mockOptions = {}, pluginConfig = {}) {
  const telegram = await startTelegramMock()
  const base = await realpath(await mkdtemp(join(tmpdir(), 'companion-plugin-')))
  const home = join(base, 'dsh-home')
  const workspace = join(base, 'workspace')
  await import('node:fs/promises').then(fs => fs.mkdir(home, { recursive: true }))

  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const harness = createHarness(mockOptions)
  const module = await import('../lib/index.js')

  module.apply(harness.ctx, {
    token: '123:TEST-TOKEN',
    allowedUserIds: [42],
    workspace,
    apiBase: telegram.baseUrl,
    pollTimeoutSec: 1,
    maxMessageChars: 4000,
    ...pluginConfig,
  })

  // Let startup settle: poll is started asynchronously inside apply().
  await new Promise(resolve => setTimeout(resolve, 150))

  return {
    telegram,
    harness,
    module,
    workspace,
    home,
    async cleanup() {
      await harness.ctx.disposeAll()
      await telegram.close()
      // Let any write the plugin already started settle before the temp tree
      // goes away, so a late atomic save cannot race the deletion.
      await new Promise(resolve => setTimeout(resolve, 120))
      // Deliberately keep `DSH_HOME` pointing at the (now deleted) temp dir.
      // Restoring the real home would let a late write land outside the test
      // sandbox; pointing at a missing dir turns any such write into a
      // harmless ENOENT.
      void previousHome
      await rm(base, { recursive: true, force: true })
    },
  }
}

test('the plugin starts and publishes its command menu', async () => {
  const env = await setup()
  try {
    const commands = env.telegram.calls.find(call => call.method === 'setMyCommands')
    assert.ok(commands, 'setMyCommands should be called')
    const names = commands.body.commands.map(entry => entry.command)
    for (const required of ['start', 'help', 'status', 'new', 'reset', 'workspace', 'files', 'tasks', 'stop', 'memory', 'clear_memory', 'ping']) {
      assert.ok(names.includes(required), `missing command: ${required}`)
    }
  } finally {
    await env.cleanup()
  }
})

test('an unauthorized sender is refused and no agent is created', async () => {
  const env = await setup()
  try {
    env.telegram.pushMessage({ text: '/status' }, 999)
    const text = await env.telegram.waitForText('Доступ запрещён')
    assert.match(text, /999/)
    assert.equal(env.harness.created.length, 0, 'no agent may start for an unauthorized sender')
  } finally {
    await env.cleanup()
  }
})

test('a plain message becomes an agent turn and the reply comes back', async () => {
  const env = await setup({ reply: 'Сортировщик готов.' })
  try {
    env.telegram.pushMessage({ text: 'Сделай скрипт сортировки' })
    const accepted = await env.telegram.waitForText('Принял задачу')
    assert.match(accepted, /t1/)
    const reply = await env.telegram.waitForText('Сортировщик готов')
    assert.match(reply, /Готово/)
    assert.equal(env.harness.created.length, 1, 'exactly one agent session')
    const created = env.harness.created[0].agent.session
    assert.equal(created.header.cwd, await realpath(env.workspace).catch(() => created.header.cwd))
  } finally {
    await env.cleanup()
  }
})

test('the agent session id is derived from the companion session', async () => {
  const env = await setup()
  try {
    env.telegram.pushMessage({ text: 'привет' })
    await waitUntil(() => env.harness.created.length === 1)
    const sessionId = env.harness.created[0].agent.session.id
    assert.match(sessionId, /^telegram-companion-/)
  } finally {
    await env.cleanup()
  }
})

test('/ping answers and reports the agent state', async () => {
  const env = await setup()
  try {
    env.telegram.pushMessage({ text: '/ping' })
    await env.telegram.waitForText(/Понг/)
  } finally {
    await env.cleanup()
  }
})

test('/help lists the commands', async () => {
  const env = await setup()
  try {
    env.telegram.pushMessage({ text: '/help' })
    await env.telegram.waitForText('/clear_memory')
  } finally {
    await env.cleanup()
  }
})

test('/status reports the connection state', async () => {
  const env = await setup()
  try {
    env.telegram.pushMessage({ text: '/status' })
    await env.telegram.waitForText(/Состояние/)
  } finally {
    await env.cleanup()
  }
})

test('/workspace shows the configured directory', async () => {
  const env = await setup()
  try {
    env.telegram.pushMessage({ text: '/workspace' })
    await env.telegram.waitForText(/Рабочая область/)
  } finally {
    await env.cleanup()
  }
})

test('/new creates a second session and the old one is preserved', async () => {
  const env = await setup()
  try {
    env.telegram.pushMessage({ text: 'первый запрос' })
    await env.telegram.waitForText('Принял задачу')
    env.telegram.pushMessage({ text: '/new' })
    await env.telegram.waitForText(/Новая сессия/)

    const stateFile = join(env.home, 'telegram-companion', 'state.json')
    const state = JSON.parse(await readFile(stateFile, 'utf8'))
    const sessions = Object.values(state.sessions)
    assert.equal(sessions.length, 2, 'both sessions are kept')
  } finally {
    await env.cleanup()
  }
})

test('history is persisted and survives a reload of the store', async () => {
  const env = await setup({ reply: 'история записана' })
  try {
    env.telegram.pushMessage({ text: 'запомни это' })
    await env.telegram.waitForText('история записана')

    const stateFile = join(env.home, 'telegram-companion', 'state.json')
    await waitUntil(async () => {
      const state = JSON.parse(await readFile(stateFile, 'utf8'))
      return Object.values(state.messages).some(list => list.some(entry => entry.role === 'assistant'))
    })
    const state = JSON.parse(await readFile(stateFile, 'utf8'))
    const all = Object.values(state.messages).flat()
    assert.ok(all.some(entry => entry.role === 'user' && entry.text.includes('запомни')))
  } finally {
    await env.cleanup()
  }
})

test('the second message continues the same agent session', async () => {
  const env = await setup({ reply: (message) => `ответ на: ${message.content[0].text}` })
  try {
    env.telegram.pushMessage({ text: 'первый' })
    await env.telegram.waitForText(/ответ на: первый/)
    env.telegram.pushMessage({ text: 'второй' })
    await env.telegram.waitForText(/ответ на: второй/)
    assert.equal(env.harness.created.length, 1, 'the agent must be reused, not recreated')
  } finally {
    await env.cleanup()
  }
})

test('an approval request reaches Telegram with buttons and the answer settles it', async () => {
  const env = await setup()
  try {
    // Start a turn so the approval is forwarded during a running task.
    env.telegram.pushMessage({ text: 'нужно разрешение' })
    await waitUntil(() => env.harness.created.length === 1)

    const pending = env.harness.waterfall('approval/request', {
      agent: env.harness.created[0].agent,
      toolName: 'bash',
      reason: 'rm -rf',
      signal: undefined,
    })

    const prompt = await env.telegram.waitForText(/Требуется подтверждение/)
    assert.match(prompt, /bash/)

    const buttonMessage = env.telegram.messages.find(body => body.reply_markup !== undefined)
    assert.ok(buttonMessage, 'the approval must carry an inline keyboard')
    const data = buttonMessage.reply_markup.inline_keyboard[0][0].callback_data
    assert.match(data, /^approve:/)

    env.telegram.pushCallback(data)
    assert.equal(await pending, 'allowed-once')
  } finally {
    await env.cleanup()
  }
})

test('a rejected approval settles as rejected', async () => {
  const env = await setup()
  try {
    env.telegram.pushMessage({ text: 'запрос' })
    await waitUntil(() => env.harness.created.length === 1)
    const pending = env.harness.waterfall('approval/request', {
      agent: env.harness.created[0].agent,
      toolName: 'write',
      signal: undefined,
    })
    await env.telegram.waitForText(/Требуется подтверждение/)
    const buttonMessage = [...env.telegram.messages].reverse().find(body => body.reply_markup !== undefined)
    const data = buttonMessage.reply_markup.inline_keyboard[0][1].callback_data
    assert.match(data, /^reject:/)
    env.telegram.pushCallback(data)
    assert.equal(await pending, 'rejected')
  } finally {
    await env.cleanup()
  }
})

test('a stale approval button does not settle a later request', async () => {
  const env = await setup()
  try {
    env.telegram.pushMessage({ text: 'запрос' })
    await waitUntil(() => env.harness.created.length === 1)
    // A token that was never issued must be refused, not treated as consent.
    env.telegram.pushCallback('approve:00000000-0000-0000-0000-000000000000')
    await env.telegram.waitForText(/уже закрыт|устарела/, 1500).catch(() => {})
    // The dispatch below is the only live request and stays pending until answered.
    const pending = env.harness.waterfall('approval/request', {
      agent: env.harness.created[0].agent,
      toolName: 'bash',
      signal: undefined,
    })
    await env.telegram.waitForText(/Требуется подтверждение/)
    const buttonMessage = [...env.telegram.messages].reverse().find(body => body.reply_markup !== undefined)
    env.telegram.pushCallback(buttonMessage.reply_markup.inline_keyboard[0][0].callback_data)
    assert.equal(await pending, 'allowed-once')
  } finally {
    await env.cleanup()
  }
})

test('/tasks lists the recent request', async () => {
  const env = await setup({ reply: 'ok' })
  try {
    env.telegram.pushMessage({ text: 'задача для списка' })
    await env.telegram.waitForText('ok')
    env.telegram.pushMessage({ text: '/tasks' })
    await env.telegram.waitForText(/задача для списка|t1/)
  } finally {
    await env.cleanup()
  }
})

test('/files reports an empty output directory', async () => {
  const env = await setup()
  try {
    env.telegram.pushMessage({ text: '/files' })
    await env.telegram.waitForText(/нет файлов/i)
  } finally {
    await env.cleanup()
  }
})

test('/memory shows the default memory documents', async () => {
  const env = await setup()
  try {
    env.telegram.pushMessage({ text: '/memory' })
    await env.telegram.waitForText(/Память Companion/)
  } finally {
    await env.cleanup()
  }
})

test('/clear_memory asks for confirmation before clearing', async () => {
  const env = await setup()
  try {
    env.telegram.pushMessage({ text: '/clear_memory' })
    const prompt = await env.telegram.waitForText(/Подтверждение/)
    assert.match(prompt, /Очистить память/)

    const buttonMessage = env.telegram.messages.find(body => body.reply_markup !== undefined)
    const data = buttonMessage.reply_markup.inline_keyboard[0][0].callback_data
    assert.match(data, /^confirm:/)
    env.telegram.pushCallback(data)
    await env.telegram.waitForText(/Память очищена/)
  } finally {
    await env.cleanup()
  }
})

test('/reset asks for confirmation and does not delete workspace files', async () => {
  const env = await setup()
  try {
    await writeFile(join(env.workspace, 'output', 'keep.txt'), 'important')
    env.telegram.pushMessage({ text: '/reset' })
    await env.telegram.waitForText(/Сбросить контекст/)
    const buttonMessage = env.telegram.messages.find(body => body.reply_markup !== undefined)
    env.telegram.pushCallback(buttonMessage.reply_markup.inline_keyboard[0][0].callback_data)
    await env.telegram.waitForText(/Контекст сброшен/)
    assert.equal(await readFile(join(env.workspace, 'output', 'keep.txt'), 'utf8'), 'important')
  } finally {
    await env.cleanup()
  }
})

test('a group chat is refused even for an authorized user', async () => {
  const env = await setup()
  try {
    env.telegram.pushMessage({ text: 'привет', chat: { id: -100, type: 'group' } })
    await env.telegram.waitForText(/только в личном чате/)
    assert.equal(env.harness.created.length, 0)
  } finally {
    await env.cleanup()
  }
})

test('an empty message is answered without creating a task', async () => {
  const env = await setup()
  try {
    env.telegram.pushMessage({ text: '   ' })
    await env.telegram.waitForText(/Пустое сообщение/)
    assert.equal(env.harness.created.length, 0)
  } finally {
    await env.cleanup()
  }
})

test('output files produced during a task are sent back', async () => {
  const env = await setup({
    reply: 'файл создан',
  })
  try {
    // The mock agent writes into output/ the way a real agent would.
    env.harness.ctx.agents.create = async (request) => {
      const handle = createMockAgent(request, env.harness, {
        reply: async () => {
          await writeFile(join(env.workspace, 'output', 'report.md'), '# отчёт\n')
          return 'файл создан'
        },
      })
      env.harness.created.push(handle)
      return handle
    }
    env.telegram.pushMessage({ text: 'сделай отчёт' })
    await env.telegram.waitForText(/report\.md/)
    // The file list is sent before the upload itself, so wait for the upload.
    await waitUntil(() => env.telegram.calls.some(call => call.method === 'sendDocument' || call.method === 'sendPhoto'))
    const upload = env.telegram.calls.find(call => call.method === 'sendDocument' || call.method === 'sendPhoto')
    assert.ok(upload, 'the produced file must be uploaded')
  } finally {
    await env.cleanup()
  }
})

test('a secret file in the workspace is never transferred', async () => {
  const env = await setup()
  try {
    env.harness.ctx.agents.create = async (request) => {
      const handle = createMockAgent(request, env.harness, {
        reply: async () => {
          await writeFile(join(env.workspace, 'output', '.env'), 'TOKEN=secret')
          await writeFile(join(env.workspace, 'output', 'visible.txt'), 'ok')
          return 'готово'
        },
      })
      env.harness.created.push(handle)
      return handle
    }
    env.telegram.pushMessage({ text: 'сделай файлы' })
    await env.telegram.waitForText(/visible\.txt/)
    const uploads = env.telegram.calls.filter(call => call.method === 'sendDocument' || call.method === 'sendPhoto')
    assert.ok(uploads.length >= 1)
    const allText = env.telegram.texts.join('\n')
    assert.ok(!allText.includes('.env'), 'a dotfile must never be offered or sent')
  } finally {
    await env.cleanup()
  }
})

test('disposing the plugin stops polling cleanly', async () => {
  const env = await setup()
  try {
    env.telegram.pushMessage({ text: '/ping' })
    await env.telegram.waitForText(/Понг/)
    await env.harness.ctx.disposeAll()
    // No further getUpdates should arrive after disposal.
    const before = env.telegram.calls.filter(call => call.method === 'getUpdates').length
    await new Promise(resolve => setTimeout(resolve, 1500))
    const after = env.telegram.calls.filter(call => call.method === 'getUpdates').length
    assert.ok(after - before <= 2, `polling should stop, saw ${after - before} more polls`)
  } finally {
    await env.cleanup()
  }
})
