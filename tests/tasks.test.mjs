import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CompanionStore, TASK_STATUS } from '../lib/store.js'
import { RECENT_TASK_LIMIT, TaskQueue, summarizePrompt, taskId } from '../lib/tasks.js'

/** A silent logger for tests. */
const logger = { info() {}, warn() {}, debug() {} }

/**
 * Build a queue over a throwaway store. Tasks are queued without autostart so
 * a test decides exactly when the queue drains.
 */
async function makeQueue(run) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'companion-tasks-')))
  const store = new CompanionStore(join(base, 'state.json'))
  await store.load()
  const queue = new TaskQueue({ store, logger, run: run ?? (async () => {}) })
  const enqueue = (request) => queue.enqueue(request, { autostart: false })
  return { base, store, queue, enqueue, cleanup: () => rm(base, { recursive: true, force: true }) }
}

/** Poll until the queue has nothing left to do. */
async function settle(queue) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (queue.activeTasks().length === 0 && !queue.draining) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('queue did not settle')
}

test('taskId renders short ids', () => {
  assert.equal(taskId(1), 't1')
  assert.equal(taskId(42), 't42')
})

test('summarizePrompt flattens and caps', () => {
  assert.equal(summarizePrompt('a\n\n b'), 'a b')
  assert.ok(summarizePrompt('x'.repeat(300)).length <= 80)
})

test('enqueue creates a QUEUED task and increments the counter', async () => {
  const { store, enqueue, cleanup } = await makeQueue()
  try {
    const { task, duplicate } = await enqueue({
      sessionId: 's1',
      chatId: 1,
      telegramMessageId: 10,
      prompt: 'Сделай отчёт',
    })
    assert.equal(duplicate, false)
    assert.equal(task.status, TASK_STATUS.QUEUED)
    assert.equal(task.id, 't1')
    assert.equal(store.state.nextTaskNumber, 2)
    assert.equal(store.state.tasks.length, 1)
  } finally {
    await cleanup()
  }
})

test('enqueue deduplicates an identical active request', async () => {
  const { queue, enqueue, cleanup } = await makeQueue()
  try {
    const first = await enqueue({ sessionId: 's1', chatId: 1, telegramMessageId: 10, prompt: 'same' })
    const second = await enqueue({ sessionId: 's1', chatId: 1, telegramMessageId: 11, prompt: 'same' })
    assert.equal(first.duplicate, false)
    assert.equal(second.duplicate, true)
    assert.equal(second.task.id, first.task.id)
    assert.equal(queue.list().length, 1)
  } finally {
    await cleanup()
  }
})

test('enqueue allows the same text again after the first finished', async () => {
  const { queue, enqueue, cleanup } = await makeQueue()
  try {
    const first = await enqueue({ sessionId: 's1', chatId: 1, telegramMessageId: 10, prompt: 'same' })
    await queue.markRunning(first.task.id)
    await queue.finish(first.task.id, { status: TASK_STATUS.COMPLETED, result: 'ok' })
    const second = await enqueue({ sessionId: 's1', chatId: 1, telegramMessageId: 11, prompt: 'same' })
    assert.equal(second.duplicate, false)
    assert.equal(queue.list().length, 2)
  } finally {
    await cleanup()
  }
})

test('different chats never deduplicate against each other', async () => {
  const { enqueue, cleanup } = await makeQueue()
  try {
    const a = await enqueue({ sessionId: 's1', chatId: 1, telegramMessageId: 10, prompt: 'same' })
    const b = await enqueue({ sessionId: 's2', chatId: 2, telegramMessageId: 11, prompt: 'same' })
    assert.equal(b.duplicate, false)
    assert.notEqual(a.task.id, b.task.id)
  } finally {
    await cleanup()
  }
})

test('drain runs queued tasks one at a time, in order', async () => {
  const order = []
  let concurrent = 0
  let maxConcurrent = 0
  const state = await makeQueue()
  const { queue, enqueue } = state
  queue.run = async (task) => {
    concurrent += 1
    maxConcurrent = Math.max(maxConcurrent, concurrent)
    order.push(task.id)
    await new Promise(resolve => setTimeout(resolve, 5))
    concurrent -= 1
    await queue.finish(task.id, { status: TASK_STATUS.COMPLETED, result: 'done' })
  }
  try {
    await enqueue({ sessionId: 's1', chatId: 1, telegramMessageId: 1, prompt: 'first' })
    await enqueue({ sessionId: 's1', chatId: 1, telegramMessageId: 2, prompt: 'second' })
    await enqueue({ sessionId: 's1', chatId: 1, telegramMessageId: 3, prompt: 'third' })
    await queue.drain()
    await settle(queue)

    assert.equal(maxConcurrent, 1, 'only one task may drive the agent at a time')
    assert.deepEqual(order, ['t1', 't2', 't3'])
    assert.equal(queue.list().length, 3)
    for (const task of queue.list()) assert.equal(task.status, TASK_STATUS.COMPLETED)
  } finally {
    await state.cleanup()
  }
})

test('a throwing runner marks the task FAILED and continues the queue', async () => {
  const state = await makeQueue()
  const { queue, enqueue } = state
  queue.run = async (task) => {
    if (task.id === 't1') throw new Error('boom')
    await queue.finish(task.id, { status: TASK_STATUS.COMPLETED, result: 'ok' })
  }
  try {
    await enqueue({ sessionId: 's1', chatId: 1, telegramMessageId: 1, prompt: 'a' })
    await enqueue({ sessionId: 's1', chatId: 1, telegramMessageId: 2, prompt: 'b' })
    await queue.drain()
    await settle(queue)
    const tasks = queue.list()
    assert.equal(tasks.find(task => task.id === 't1').status, TASK_STATUS.FAILED)
    assert.match(tasks.find(task => task.id === 't1').error, /boom/)
    assert.equal(tasks.find(task => task.id === 't2').status, TASK_STATUS.COMPLETED)
  } finally {
    await state.cleanup()
  }
})

test('requestCancel cancels a queued task immediately', async () => {
  const { queue, enqueue, cleanup } = await makeQueue()
  try {
    const { task } = await enqueue({ sessionId: 's1', chatId: 1, telegramMessageId: 1, prompt: 'x' })
    const result = await queue.requestCancel(task.id)
    assert.equal(result.cancelTurn, false)
    assert.equal(queue.get(task.id).status, TASK_STATUS.CANCELLED)
  } finally {
    await cleanup()
  }
})

test('requestCancel asks the caller to cancel a running turn', async () => {
  const { queue, enqueue, cleanup } = await makeQueue()
  try {
    const { task } = await enqueue({ sessionId: 's1', chatId: 1, telegramMessageId: 1, prompt: 'x' })
    await queue.markRunning(task.id)
    const result = await queue.requestCancel(task.id)
    assert.equal(result.cancelTurn, true)
    assert.equal(queue.wasCancelled(task.id), true)
  } finally {
    await cleanup()
  }
})

test('requestCancel on an unknown task is safe', async () => {
  const { queue, cleanup } = await makeQueue()
  try {
    const result = await queue.requestCancel('t999')
    assert.equal(result.task, undefined)
    assert.equal(result.cancelTurn, false)
  } finally {
    await cleanup()
  }
})

test('markRunning only moves a QUEUED task', async () => {
  const { queue, enqueue, cleanup } = await makeQueue()
  try {
    const { task } = await enqueue({ sessionId: 's1', chatId: 1, telegramMessageId: 1, prompt: 'x' })
    assert.notEqual(await queue.markRunning(task.id), undefined)
    assert.equal(await queue.markRunning(task.id), undefined)
  } finally {
    await cleanup()
  }
})

test('finish is idempotent for a terminal task', async () => {
  const { queue, enqueue, cleanup } = await makeQueue()
  try {
    const { task } = await enqueue({ sessionId: 's1', chatId: 1, telegramMessageId: 1, prompt: 'x' })
    await queue.markRunning(task.id)
    const first = await queue.finish(task.id, { status: TASK_STATUS.COMPLETED, result: 'one' })
    const second = await queue.finish(task.id, { status: TASK_STATUS.FAILED, error: 'two' })
    assert.equal(first.status, TASK_STATUS.COMPLETED)
    assert.equal(second.status, TASK_STATUS.COMPLETED)
    assert.equal(queue.get(task.id).result, 'one')
  } finally {
    await cleanup()
  }
})

test('recoverAfterRestart fails interrupted work but keeps queued work', async () => {
  const { queue, enqueue, cleanup } = await makeQueue()
  try {
    const a = await enqueue({ sessionId: 's1', chatId: 1, telegramMessageId: 1, prompt: 'ran' })
    await queue.markRunning(a.task.id)
    const b = await enqueue({ sessionId: 's1', chatId: 1, telegramMessageId: 2, prompt: 'queued' })

    const interrupted = await queue.recoverAfterRestart()
    assert.equal(interrupted.length, 1)
    assert.equal(queue.get(a.task.id).status, TASK_STATUS.FAILED)
    assert.match(queue.get(a.task.id).error, /not resumed automatically/)
    assert.equal(queue.get(b.task.id).status, TASK_STATUS.QUEUED)
  } finally {
    await cleanup()
  }
})

test('recoverAfterRestart fails a task waiting for approval too', async () => {
  const { queue, enqueue, cleanup } = await makeQueue()
  try {
    const { task } = await enqueue({ sessionId: 's1', chatId: 1, telegramMessageId: 1, prompt: 'x' })
    await queue.markRunning(task.id)
    await queue.markWaiting(task.id)
    assert.equal(queue.get(task.id).status, TASK_STATUS.WAITING_FOR_APPROVAL)
    await queue.recoverAfterRestart()
    assert.equal(queue.get(task.id).status, TASK_STATUS.FAILED)
  } finally {
    await cleanup()
  }
})

test('activeTasks and running report queue state', async () => {
  const { queue, enqueue, cleanup } = await makeQueue()
  try {
    const { task } = await enqueue({ sessionId: 's1', chatId: 1, telegramMessageId: 1, prompt: 'x' })
    assert.equal(queue.activeTasks().length, 1)
    assert.equal(queue.running(), undefined)
    await queue.markRunning(task.id)
    assert.equal(queue.running().id, task.id)
    await queue.finish(task.id, { status: TASK_STATUS.COMPLETED })
    assert.equal(queue.activeTasks().length, 0)
    assert.equal(queue.running(), undefined)
  } finally {
    await cleanup()
  }
})

test('list is newest first', async () => {
  const { queue, enqueue, cleanup } = await makeQueue()
  try {
    await enqueue({ sessionId: 's1', chatId: 1, telegramMessageId: 1, prompt: 'a' })
    await enqueue({ sessionId: 's1', chatId: 1, telegramMessageId: 2, prompt: 'b' })
    assert.deepEqual(queue.list().map(task => task.id), ['t2', 't1'])
  } finally {
    await cleanup()
  }
})

test('markTurn and markProgressMessage persist task metadata', async () => {
  const { queue, enqueue, cleanup } = await makeQueue()
  try {
    const { task } = await enqueue({ sessionId: 's1', chatId: 1, telegramMessageId: 1, prompt: 'x' })
    await queue.markTurn(task.id, 3)
    await queue.markProgressMessage(task.id, 777)
    const stored = queue.get(task.id)
    assert.equal(stored.turn, 3)
    assert.equal(stored.progressMessageId, 777)
  } finally {
    await cleanup()
  }
})

test('RECENT_TASK_LIMIT is a sane default', () => {
  assert.ok(RECENT_TASK_LIMIT >= 5 && RECENT_TASK_LIMIT <= 50)
})
