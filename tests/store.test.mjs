import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CompanionStore,
  STATE_VERSION,
  TASK_STATUS,
  emptyState,
  normalizeState,
  readJson,
  writeAtomic,
} from '../lib/store.js'

/** A throwaway directory for store tests. */
async function makeDir() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'companion-store-')))
  return { base, cleanup: () => rm(base, { recursive: true, force: true }) }
}

test('emptyState has the expected shape', () => {
  const state = emptyState()
  assert.equal(state.version, STATE_VERSION)
  assert.deepEqual(state.sessions, {})
  assert.deepEqual(state.messages, {})
  assert.deepEqual(state.tasks, [])
  assert.deepEqual(state.files, [])
  assert.equal(state.nextTaskNumber, 1)
})

test('normalizeState fills a partial document', () => {
  const state = normalizeState({ version: 1, tasks: [{ id: 't1' }] })
  assert.equal(state.version, STATE_VERSION)
  assert.equal(state.tasks.length, 1)
  assert.deepEqual(state.sessions, {})
  assert.equal(state.nextTaskNumber, 1)
})

test('normalizeState tolerates garbage input', () => {
  for (const input of [undefined, null, 42, 'text', []]) {
    const state = normalizeState(input)
    assert.equal(state.version, STATE_VERSION)
  }
})

test('normalizeState refuses a newer schema version', () => {
  assert.throws(() => normalizeState({ version: STATE_VERSION + 1 }), /newer than this plugin supports/)
})

test('writeAtomic and readJson round-trip', async () => {
  const { base, cleanup } = await makeDir()
  try {
    const path = join(base, 'nested', 'state.json')
    await writeAtomic(path, '{"a":1}\n')
    assert.deepEqual(await readJson(path), { a: 1 })
  } finally {
    await cleanup()
  }
})

test('readJson returns undefined for a missing file', async () => {
  const { base, cleanup } = await makeDir()
  try {
    assert.equal(await readJson(join(base, 'absent.json')), undefined)
  } finally {
    await cleanup()
  }
})

test('readJson reports a corrupt file instead of hiding it', async () => {
  const { base, cleanup } = await makeDir()
  try {
    const path = join(base, 'broken.json')
    await writeFile(path, '{not json')
    await assert.rejects(() => readJson(path), /not valid JSON/)
  } finally {
    await cleanup()
  }
})

test('writeAtomic leaves no temporary files behind', async () => {
  const { base, cleanup } = await makeDir()
  try {
    const path = join(base, 'state.json')
    await writeAtomic(path, 'first')
    await writeAtomic(path, 'second')
    assert.equal(await readFile(path, 'utf8'), 'second')
    const { readdir } = await import('node:fs/promises')
    const entries = await readdir(base)
    assert.deepEqual(entries.filter(name => name.endsWith('.tmp')), [])
  } finally {
    await cleanup()
  }
})

test('CompanionStore persists updates and reloads them', async () => {
  const { base, cleanup } = await makeDir()
  try {
    const path = join(base, 'state.json')
    const store = new CompanionStore(path)
    await store.load()
    await store.update((state) => {
      state.activeByChat['42'] = 'session-a'
      state.sessions['session-a'] = {
        id: 'session-a',
        userId: 42,
        chatId: 42,
        title: 'Диалог 1',
        agentSessionId: undefined,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        archived: false,
      }
    })

    const reloaded = new CompanionStore(path)
    await reloaded.load()
    assert.equal(reloaded.state.activeByChat['42'], 'session-a')
    assert.equal(reloaded.state.sessions['session-a'].title, 'Диалог 1')
  } finally {
    await cleanup()
  }
})

test('CompanionStore serialises concurrent writes without losing data', async () => {
  const { base, cleanup } = await makeDir()
  try {
    const path = join(base, 'state.json')
    const store = new CompanionStore(path)
    await store.load()
    await Promise.all(Array.from({ length: 25 }, (_, index) => store.update((state) => {
      state.files.push({ path: `f${index}.txt`, direction: 'outgoing', name: `f${index}.txt`, size: index, createdAt: Date.now(), sessionId: undefined, taskId: undefined, state: 'processed' })
    })))

    const reloaded = new CompanionStore(path)
    await reloaded.load()
    assert.equal(reloaded.state.files.length, 25)
  } finally {
    await cleanup()
  }
})

test('CompanionStore.update returns the mutator result', async () => {
  const { base, cleanup } = await makeDir()
  try {
    const store = new CompanionStore(join(base, 'state.json'))
    await store.load()
    const value = await store.update((state) => {
      state.nextTaskNumber = 7
      return state.nextTaskNumber
    })
    assert.equal(value, 7)
  } finally {
    await cleanup()
  }
})

test('TASK_STATUS covers the documented vocabulary', () => {
  assert.deepEqual(
    Object.values(TASK_STATUS).sort(),
    ['CANCELLED', 'COMPLETED', 'FAILED', 'QUEUED', 'RUNNING', 'WAITING_FOR_APPROVAL'],
  )
})
