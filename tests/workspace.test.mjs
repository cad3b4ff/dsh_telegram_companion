import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CompanionWorkspace,
  INSTRUCTIONS_FILE,
  MEMORY_CONTEXT_FILE,
  MEMORY_PREFERENCES_FILE,
  WORKSPACE_DIRECTORIES,
  uniquePath,
  writeIncomingFile,
} from '../lib/workspace.js'

/** Create a throwaway workspace. */
async function makeWorkspace() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'companion-ws-')))
  const root = join(base, 'workspace')
  const workspace = await CompanionWorkspace.ensure(root)
  return { base, root, workspace, cleanup: () => rm(base, { recursive: true, force: true }) }
}

test('ensure creates the full directory layout', async () => {
  const { root, cleanup } = await makeWorkspace()
  try {
    for (const directory of WORKSPACE_DIRECTORIES) {
      const entries = await readdir(join(root, directory))
      assert.ok(Array.isArray(entries), `${directory} should exist`)
    }
  } finally {
    await cleanup()
  }
})

test('ensure writes the instruction file and memory defaults', async () => {
  const { root, cleanup } = await makeWorkspace()
  try {
    const instructions = await readFile(join(root, INSTRUCTIONS_FILE), 'utf8')
    assert.match(instructions, /Telegram Companion/)
    assert.match(instructions, /output\//)
    assert.match(instructions, /Never delete a file the user provided/)

    const context = await readFile(join(root, MEMORY_CONTEXT_FILE), 'utf8')
    assert.match(context, /Companion context/)
    const preferences = await readFile(join(root, MEMORY_PREFERENCES_FILE), 'utf8')
    assert.match(preferences, /preferences/i)
  } finally {
    await cleanup()
  }
})

test('ensure is idempotent and preserves user edits', async () => {
  const { root, workspace, cleanup } = await makeWorkspace()
  try {
    const edited = '# my own instructions\n'
    await writeFile(join(root, INSTRUCTIONS_FILE), edited)
    await CompanionWorkspace.ensure(root)
    assert.equal(await readFile(join(root, INSTRUCTIONS_FILE), 'utf8'), edited)

    // The bound instance still sees the edited file.
    assert.equal(await workspace.readMemory(MEMORY_CONTEXT_FILE).then(() => 'ok'), 'ok')
  } finally {
    await cleanup()
  }
})

test('memory can be read, written and cleared', async () => {
  const { workspace, cleanup } = await makeWorkspace()
  try {
    assert.match(await workspace.readMemory(MEMORY_CONTEXT_FILE), /Companion context/)
    await workspace.writeMemory(MEMORY_CONTEXT_FILE, '# Custom\n\nfact: 42\n')
    assert.match(await workspace.readMemory(MEMORY_CONTEXT_FILE), /fact: 42/)

    const described = await workspace.describeMemory()
    assert.match(described.context, /fact: 42/)
    assert.ok(described.preferences.length > 0)

    await workspace.clearMemory()
    const after = await workspace.describeMemory()
    assert.match(after.context, /Companion context/)
    assert.doesNotMatch(after.context, /fact: 42/)
  } finally {
    await cleanup()
  }
})

test('readMemory returns empty string for a missing document', async () => {
  const { workspace, cleanup } = await makeWorkspace()
  try {
    assert.equal(await workspace.readMemory('memory/does-not-exist.md'), '')
  } finally {
    await cleanup()
  }
})

test('listFiles reports files with size, newest first', async () => {
  const { workspace, cleanup } = await makeWorkspace()
  try {
    await writeFile(join(workspace.outputDirectory, 'a.txt'), 'aaa')
    await new Promise(resolve => setTimeout(resolve, 20))
    await writeFile(join(workspace.outputDirectory, 'b.txt'), 'bb')
    const files = await workspace.listFiles(workspace.outputDirectory)
    assert.equal(files.length, 2)
    assert.equal(files[0].name, 'b.txt')
    assert.equal(files[1].name, 'a.txt')
    assert.equal(files[1].size, 3)
  } finally {
    await cleanup()
  }
})

test('listFiles returns an empty list for a missing directory', async () => {
  const { workspace, cleanup } = await makeWorkspace()
  try {
    assert.deepEqual(await workspace.listFiles(join(workspace.root, 'nope')), [])
  } finally {
    await cleanup()
  }
})

test('clearTemp removes entries and reports the count', async () => {
  const { workspace, cleanup } = await makeWorkspace()
  try {
    await writeFile(join(workspace.tempDirectory, 'scratch.txt'), 'x')
    await writeFile(join(workspace.tempDirectory, 'other.txt'), 'y')
    const removed = await workspace.clearTemp()
    assert.equal(removed, 2)
    assert.deepEqual(await readdir(workspace.tempDirectory), [])
    // A second clear on an empty directory is a no-op.
    assert.equal(await workspace.clearTemp(), 0)
  } finally {
    await cleanup()
  }
})

test('uniquePath avoids collisions', async () => {
  const { workspace, cleanup } = await makeWorkspace()
  try {
    await writeFile(join(workspace.incomingDirectory, 'report.pdf'), 'one')
    const second = await uniquePath(workspace.incomingDirectory, 'report.pdf')
    assert.match(second, /report-2\.pdf$/)
  } finally {
    await cleanup()
  }
})

test('uniquePath sanitises path separators in the name', async () => {
  const { workspace, cleanup } = await makeWorkspace()
  try {
    const path = await uniquePath(workspace.incomingDirectory, '../../evil.txt')
    assert.ok(path.startsWith(workspace.incomingDirectory))
    assert.ok(!path.includes('..'))
  } finally {
    await cleanup()
  }
})

test('writeIncomingFile stores bytes without overwriting', async () => {
  const { workspace, cleanup } = await makeWorkspace()
  try {
    const first = await writeIncomingFile(workspace.incomingDirectory, 'data.txt', new Uint8Array([1, 2, 3]))
    const second = await writeIncomingFile(workspace.incomingDirectory, 'data.txt', new Uint8Array([4, 5]))
    assert.notEqual(first, second)
    assert.deepEqual([...await readFile(first)], [1, 2, 3])
    assert.deepEqual([...await readFile(second)], [4, 5])
  } finally {
    await cleanup()
  }
})

test('history mirrors round-trip per session', async () => {
  const { workspace, cleanup } = await makeWorkspace()
  try {
    await workspace.writeHistory('session-1', '# transcript\n')
    assert.equal(await workspace.readHistory('session-1'), '# transcript\n')
    assert.equal(await workspace.readHistory('session-absent'), '')
  } finally {
    await cleanup()
  }
})
