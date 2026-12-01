/**
 * Durable JSON store for the Telegram Companion.
 *
 * The harness already persists the agent's own conversation as a session log;
 * this store holds what the harness does not model: Telegram sessions, the
 * message mirror used to rebuild context after a restart, the task queue,
 * transferred files and the long-term memory documents.
 *
 * Writes use the crash-safe protocol the harness itself uses: a same-directory
 * temporary file, `fsync`, then `rename` over the target. Rename is an atomic
 * replace on POSIX and on Windows, so a torn write can never leave a
 * half-written state file behind.
 *
 * @module dsh-telegram-companion/store
 */

import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

/** Schema version of the persisted state document. */
export const STATE_VERSION = 1

/** Task lifecycle states, mirroring the product vocabulary. */
export const TASK_STATUS = Object.freeze({
  QUEUED: 'QUEUED',
  RUNNING: 'RUNNING',
  WAITING_FOR_APPROVAL: 'WAITING_FOR_APPROVAL',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
})

/** Statuses that still occupy the queue or the agent. */
export const ACTIVE_STATUSES = Object.freeze([
  TASK_STATUS.QUEUED,
  TASK_STATUS.RUNNING,
  TASK_STATUS.WAITING_FOR_APPROVAL,
])

/** Terminal statuses. */
export const FINAL_STATUSES = Object.freeze([
  TASK_STATUS.COMPLETED,
  TASK_STATUS.FAILED,
  TASK_STATUS.CANCELLED,
])

/**
 * Durably replace one file with new content.
 * @param path - absolute target path.
 * @param data - full new content.
 */
export async function writeAtomic(path, data) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`)
  try {
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(data, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

/**
 * Read and parse a JSON file, returning `undefined` when it is absent.
 * A corrupt file is reported to the caller instead of being silently replaced.
 * @param path - absolute path.
 * @returns the parsed value, or `undefined` when the file does not exist.
 * @throws when the file exists but is not valid JSON.
 */
export async function readJson(path) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Whether a value is a plain object record.
 * @param value - any value.
 * @returns whether it is a non-array object.
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Create an empty state document.
 *
 * Shape:
 *  - `activeByChat`: chat id → active session id;
 *  - `sessions`: session id → Telegram session record;
 *  - `messages`: session id → mirrored message list;
 *  - `tasks`: task list, newest last;
 *  - `files`: transferred-file records, newest last;
 *  - `nextTaskNumber`: monotone counter for short task ids;
 *  - `ui`: per-chat durable UI state (update cursor, pending confirmations).
 *
 * @returns a fresh state.
 */
export function emptyState() {
  return {
    version: STATE_VERSION,
    activeByChat: {},
    sessions: {},
    messages: {},
    tasks: [],
    files: [],
    nextTaskNumber: 1,
    ui: {},
  }
}

/**
 * Bring a loaded document up to the current schema, rejecting an unknown
 * future version rather than silently discarding fields.
 * @param value - parsed document, possibly partial.
 * @returns a complete state.
 * @throws when the document version is newer than this build understands.
 */
export function normalizeState(value) {
  if (!isRecord(value)) return emptyState()
  const version = Number(value.version ?? 0)
  if (version > STATE_VERSION) {
    throw new Error(`state file version ${version} is newer than this plugin supports (${STATE_VERSION})`)
  }
  const base = emptyState()
  return {
    version: STATE_VERSION,
    activeByChat: isRecord(value.activeByChat) ? value.activeByChat : base.activeByChat,
    sessions: isRecord(value.sessions) ? value.sessions : base.sessions,
    messages: isRecord(value.messages) ? value.messages : base.messages,
    tasks: Array.isArray(value.tasks) ? value.tasks : base.tasks,
    files: Array.isArray(value.files) ? value.files : base.files,
    nextTaskNumber: Number.isSafeInteger(value.nextTaskNumber) ? value.nextTaskNumber : 1,
    ui: isRecord(value.ui) ? value.ui : base.ui,
  }
}

/**
 * The durable store: owns the state document and serialises every write.
 *
 * All mutations run through {@link update}, which applies the change to the
 * in-memory document and awaits one atomic save, so two concurrent tasks can
 * never interleave into a partially applied state.
 */
export class CompanionStore {
  /**
   * @param path - absolute path of the state file.
   */
  constructor(path) {
    this.path = path
    this.state = emptyState()
    this.writeTail = Promise.resolve()
    this.dirty = false
  }

  /**
   * Load the state document from disk.
   * @returns the loaded state.
   * @throws when the file exists but cannot be parsed.
   */
  async load() {
    this.state = normalizeState(await readJson(this.path))
    return this.state
  }

  /**
   * Apply one mutation and persist the result.
   * @param mutate - receives the live state; mutate it in place.
   * @returns whatever the mutator returned.
   */
  async update(mutate) {
    const result = mutate(this.state)
    await this.save()
    return result
  }

  /**
   * Persist the current state, serialising concurrent saves.
   * @returns completion once this state is durable.
   */
  async save() {
    this.dirty = true
    const run = this.writeTail.then(async () => {
      if (!this.dirty) return
      this.dirty = false
      await writeAtomic(this.path, `${JSON.stringify(this.state, null, 2)}\n`)
    })
    // A failed save must not poison later writes, but the caller still sees it.
    this.writeTail = run.catch(() => {})
    await run
  }
}
