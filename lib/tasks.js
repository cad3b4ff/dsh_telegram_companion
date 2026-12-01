/**
 * Task manager: the queue that keeps the companion workspace from running
 * several writers at once.
 *
 * One task runs at a time per workspace. A new request while a task is running
 * is queued, never dropped, never duplicated. The queue is durable: a restart
 * marks interrupted work as failed rather than silently resuming something
 * that may have been half-applied to the user's files.
 *
 * @module dsh-telegram-companion/tasks
 */

import { TASK_STATUS, ACTIVE_STATUSES, FINAL_STATUSES } from './store.js'
import { oneLine } from './format.js'

/** How many finished tasks `/tasks` shows by default. */
export const RECENT_TASK_LIMIT = 10

/**
 * Create a short, human-typable task id.
 * @param number - monotone counter value.
 * @returns e.g. `t7`.
 */
export function taskId(number) {
  return `t${number}`
}

/**
 * Describe a request in one line for task listings.
 * @param prompt - the user's request text.
 * @returns a compact summary.
 */
export function summarizePrompt(prompt) {
  return oneLine(prompt, 80)
}

/**
 * The queue.
 *
 * `run` is injected by the plugin: it receives one task and performs the
 * actual agent turn, resolving when the turn has settled.
 */
export class TaskQueue {
  /**
   * @param options - store, logger and the runner callback.
   */
  constructor(options) {
    this.store = options.store
    this.logger = options.logger
    this.run = options.run
    this.onChange = options.onChange
    this.active = undefined
    this.cancelled = new Set()
    this.draining = false
  }

  /**
   * All tasks, newest first.
   * @returns a copy of the task list, newest first.
   */
  list() {
    return [...this.store.state.tasks].reverse()
  }

  /**
   * Tasks still occupying the queue or the agent.
   * @returns active tasks, oldest first.
   */
  activeTasks() {
    return this.store.state.tasks.filter(task => ACTIVE_STATUSES.includes(task.status))
  }

  /**
   * The task currently driving the agent.
   * @returns the running task, if any.
   */
  running() {
    return this.store.state.tasks.find(task => task.status === TASK_STATUS.RUNNING)
  }

  /**
   * Look up one task by id.
   * @param id - task id.
   * @returns the task, if it exists.
   */
  get(id) {
    return this.store.state.tasks.find(task => task.id === id)
  }

  /**
   * Queue one request.
   *
   * A request that is byte-identical to one already queued for the same chat is
   * treated as a duplicate and not enqueued twice; this is what stops a
   * redelivered Telegram update from running the same work again.
   *
   * @param request - the queued request.
   * @param options - `{ autostart }`: begin draining immediately (default
   *   true). Tests and batched imports pass false and call {@link drain}.
   * @returns `{ task, duplicate }`.
   */
  async enqueue(request, options = {}) {
    const created = await this.store.update((state) => {
      const duplicate = state.tasks.find(task =>
        task.chatId === request.chatId
        && task.prompt === request.prompt
        && ACTIVE_STATUSES.includes(task.status))
      if (duplicate !== undefined) return { task: duplicate, duplicate: true }

      const number = state.nextTaskNumber
      state.nextTaskNumber = number + 1
      const task = {
        id: taskId(number),
        sessionId: request.sessionId,
        chatId: request.chatId,
        telegramMessageId: request.telegramMessageId,
        prompt: request.prompt,
        summary: summarizePrompt(request.prompt),
        status: TASK_STATUS.QUEUED,
        createdAt: Date.now(),
        startedAt: undefined,
        finishedAt: undefined,
        result: undefined,
        error: undefined,
        files: [],
        progressMessageId: undefined,
        turn: undefined,
      }
      state.tasks.push(task)
      return { task, duplicate: false }
    })
    if (!created.duplicate) {
      this.logger.info(`task ${created.task.id} queued (session ${created.task.sessionId})`)
      await this.notify()
      if (options.autostart !== false) void this.drain()
    }
    return created  }

  /**
   * Record that a queued task is starting.
   * @param id - task id.
   * @returns the updated task, if it still exists and was queued.
   */
  async markRunning(id) {
    return await this.store.update((state) => {
      const task = state.tasks.find(entry => entry.id === id)
      if (task === undefined) return undefined
      if (task.status !== TASK_STATUS.QUEUED) return undefined
      task.status = TASK_STATUS.RUNNING
      task.startedAt = Date.now()
      return task
    })
  }

  /**
   * Record the turn a task was claimed into.
   * @param id - task id.
   * @param turn - the turn number reported by the harness.
   */
  async markTurn(id, turn) {
    await this.store.update((state) => {
      const task = state.tasks.find(entry => entry.id === id)
      if (task !== undefined) task.turn = turn
    })
  }

  /**
   * Record the live progress message for a task.
   * @param id - task id.
   * @param messageId - Telegram message id of the progress message.
   */
  async markProgressMessage(id, messageId) {
    await this.store.update((state) => {
      const task = state.tasks.find(entry => entry.id === id)
      if (task !== undefined) task.progressMessageId = messageId
    })
  }

  /**
   * Mark a task as waiting for an approval.
   * @param id - task id.
   */
  async markWaiting(id) {
    const changed = await this.store.update((state) => {
      const task = state.tasks.find(entry => entry.id === id)
      if (task === undefined) return false
      if (!ACTIVE_STATUSES.includes(task.status)) return false
      task.status = TASK_STATUS.WAITING_FOR_APPROVAL
      return true
    })
    if (changed) await this.notify()
    return changed
  }

  /**
   * Mark a task back as running after an approval settled.
   * @param id - task id.
   */
  async markResumed(id) {
    const changed = await this.store.update((state) => {
      const task = state.tasks.find(entry => entry.id === id)
      if (task === undefined) return false
      if (task.status !== TASK_STATUS.WAITING_FOR_APPROVAL) return false
      task.status = TASK_STATUS.RUNNING
      return true
    })
    if (changed) await this.notify()
    return changed
  }

  /**
   * Finish one task.
   * @param id - task id.
   * @param outcome - result, error and produced files.
   * @returns the finished task, or `undefined` when it no longer exists.
   */
  async finish(id, outcome) {
    const finished = await this.store.update((state) => {
      const task = state.tasks.find(entry => entry.id === id)
      if (task === undefined) return undefined
      if (FINAL_STATUSES.includes(task.status)) return task
      task.status = outcome.status
      task.finishedAt = Date.now()
      task.result = outcome.result
      task.error = outcome.error
      task.files = outcome.files ?? []
      return task
    })
    if (finished !== undefined) {
      this.logger.info(`task ${id} ${finished.status.toLowerCase()}`)
      await this.notify()
      void this.drain()
    }
    return finished
  }

  /**
   * Request cancellation of one task.
   *
   * A queued task is cancelled immediately. A running task is recorded and its
   * agent turn is cancelled by the caller; the task settles when the turn ends.
   *
   * @param id - task id.
   * @returns the task and whether the caller must cancel the agent turn.
   */
  async requestCancel(id) {
    const task = this.get(id)
    if (task === undefined) return { task: undefined, cancelTurn: false }
    if (FINAL_STATUSES.includes(task.status)) return { task, cancelTurn: false }
    this.cancelled.add(id)
    if (task.status === TASK_STATUS.QUEUED) {
      await this.finish(id, { status: TASK_STATUS.CANCELLED })
      return { task, cancelTurn: false }
    }
    return { task, cancelTurn: true }
  }

  /**
   * Whether a task was asked to stop.
   * @param id - task id.
   * @returns whether cancellation was requested.
   */
  wasCancelled(id) {
    return this.cancelled.has(id)
  }

  /**
   * Forget a cancellation marker once the task settled.
   * @param id - task id.
   */
  clearCancellation(id) {
    this.cancelled.delete(id)
  }

  /**
   * Run the queue until it is empty.
   *
   * Only one drain loop drives the agent: a second call while a task is running
   * returns immediately and the loop picks the new task up when it finishes.
   */
  async drain() {
    if (this.draining) return
    this.draining = true
    try {
      for (;;) {
        const next = this.store.state.tasks.find(task => task.status === TASK_STATUS.QUEUED)
        if (next === undefined) break
        const started = await this.markRunning(next.id)
        if (started === undefined) continue
        this.active = started
        await this.notify()
        try {
          await this.run(started)
        } catch (error) {
          await this.finish(started.id, {
            status: TASK_STATUS.FAILED,
            error: error instanceof Error ? error.message : String(error),
          })
        } finally {
          this.active = undefined
          this.clearCancellation(started.id)
        }
      }
    } finally {
      this.draining = false
    }
  }

  /**
   * Recover tasks left behind by a restart.
   *
   * A task that was running or waiting when the process died cannot be resumed
   * safely — its work may already be half applied — so it is failed with an
   * explanation. Queued tasks stay queued and run again.
   *
   * @returns the tasks that were interrupted.
   */
  async recoverAfterRestart() {
    const interrupted = await this.store.update((state) => {
      const affected = []
      for (const task of state.tasks) {
        if (task.status === TASK_STATUS.RUNNING || task.status === TASK_STATUS.WAITING_FOR_APPROVAL) {
          task.status = TASK_STATUS.FAILED
          task.finishedAt = Date.now()
          task.error = 'Companion stopped while this task was running; it was not resumed automatically.'
          affected.push(task)
        }
      }
      return affected
    })
    if (interrupted.length > 0) {
      this.logger.warn(`${interrupted.length} task(s) were interrupted by a restart`)
      await this.notify()
    }
    return interrupted
  }

  /**
   * Fire the change listener, containing its failures.
   * @returns completion of the listener.
   */
  async notify() {
    if (this.onChange === undefined) return
    try {
      await this.onChange()
    } catch (error) {
      this.logger.warn(`task change listener failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
