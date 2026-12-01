import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, symlink, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PathSafetyError,
  Workspace,
  assertAbsoluteSafePath,
  canonicalize,
  hasParentSegment,
  isDirectory,
  isFile,
  isFullyQualified,
  isInside,
  isTransferable,
} from '../lib/paths.js'

/** Build a throwaway workspace root. */
async function makeRoot() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'companion-paths-')))
  const root = join(base, 'workspace')
  await mkdir(join(root, 'output'), { recursive: true })
  return { base, root, cleanup: () => rm(base, { recursive: true, force: true }) }
}

test('isFullyQualified rejects relative paths', () => {
  assert.equal(isFullyQualified('relative/path'), false)
  assert.equal(isFullyQualified('./x'), false)
  assert.equal(isFullyQualified(''), false)
  assert.equal(isFullyQualified(undefined), false)
})

test('isFullyQualified accepts absolute paths', () => {
  assert.equal(isFullyQualified(process.platform === 'win32' ? 'C:\\temp\\x' : '/tmp/x'), true)
})

test('isFullyQualified rejects a bare Windows root', () => {
  if (process.platform !== 'win32') return
  assert.equal(isFullyQualified('\\temp\\x'), false)
  assert.equal(isFullyQualified('/temp/x'), false)
  assert.equal(isFullyQualified('C:\\temp\\x'), true)
})

test('hasParentSegment detects traversal', () => {
  assert.equal(hasParentSegment('../etc/passwd'), true)
  assert.equal(hasParentSegment('a/../../b'), true)
  assert.equal(hasParentSegment('..\\windows'), true)
  assert.equal(hasParentSegment('a/b/c'), false)
  assert.equal(hasParentSegment('a/..b/c'), false)
})

test('isInside accepts the root and descendants only', () => {
  const root = process.platform === 'win32' ? 'C:\\ws' : '/ws'
  assert.equal(isInside(root, root), true)
  assert.equal(isInside(join(root, 'a'), root), true)
  assert.equal(isInside(join(root, 'a', 'b'), root), true)
  assert.equal(isInside(join(root, '..', 'etc'), root), false)
  assert.equal(isInside(process.platform === 'win32' ? 'C:\\ws2' : '/ws2', root), false)
})

test('assertAbsoluteSafePath refuses relative and traversing paths', () => {
  assert.throws(() => assertAbsoluteSafePath('relative', 'x'), PathSafetyError)
  assert.throws(() => assertAbsoluteSafePath('', 'x'), PathSafetyError)
  const absolute = process.platform === 'win32' ? 'C:\\a\\..\\b' : '/a/../b'
  assert.throws(() => assertAbsoluteSafePath(absolute, 'x'), PathSafetyError)
})

test('assertAbsoluteSafePath accepts a clean absolute path', () => {
  const absolute = process.platform === 'win32' ? 'C:\\a\\b' : '/a/b'
  assert.doesNotThrow(() => assertAbsoluteSafePath(absolute, 'x'))
})

test('canonicalize resolves a not-yet-existing tail', async () => {
  const { root, cleanup } = await makeRoot()
  try {
    const target = join(root, 'output', 'deep', 'file.txt')
    const canonical = await canonicalize(target)
    assert.ok(canonical.endsWith('file.txt'))
    assert.ok(canonical.startsWith(await realpath(root)))
  } finally {
    await cleanup()
  }
})

test('canonicalize refuses traversal without touching the filesystem', async () => {
  const { root, cleanup } = await makeRoot()
  try {
    // The raw string is what a caller supplies; `join` would normalise the
    // segments away before the check could see them, so it is built by hand.
    const separator = process.platform === 'win32' ? '\\' : '/'
    const traversing = `${root}${separator}..${separator}..${separator}etc${separator}passwd`
    await assert.rejects(() => canonicalize(traversing), PathSafetyError)
  } finally {
    await cleanup()
  }
})

test('canonicalize refuses a path whose ancestor is a regular file', async () => {
  const { root, cleanup } = await makeRoot()
  try {
    const file = join(root, 'output', 'plain.txt')
    await writeFile(file, 'x')
    await assert.rejects(() => canonicalize(join(file, 'child', 'x.txt')))
  } finally {
    await cleanup()
  }
})

test('Workspace.resolveInside accepts nested files', async () => {
  const { root, cleanup } = await makeRoot()
  try {
    const workspace = await Workspace.open(root)
    const resolved = await workspace.resolveInside('output/report.md')
    assert.ok(resolved.startsWith(workspace.root))
    assert.equal(workspace.relative(resolved), 'output/report.md')
  } finally {
    await cleanup()
  }
})

test('Workspace.resolveInside refuses ../ traversal', async () => {
  const { root, cleanup } = await makeRoot()
  try {
    const workspace = await Workspace.open(root)
    await assert.rejects(() => workspace.resolveInside('../outside.txt'), PathSafetyError)
    await assert.rejects(() => workspace.resolveInside('output/../../outside.txt'), PathSafetyError)
  } finally {
    await cleanup()
  }
})

test('Workspace.resolveInside refuses an absolute path outside the root', async () => {
  const { base, root, cleanup } = await makeRoot()
  try {
    const workspace = await Workspace.open(root)
    await assert.rejects(() => workspace.resolveInside(join(base, 'outside.txt')), PathSafetyError)
  } finally {
    await cleanup()
  }
})

test('Workspace.resolveInside refuses a symlink pointing outside', async () => {
  const { base, root, cleanup } = await makeRoot()
  try {
    const outside = join(base, 'secret.txt')
    await writeFile(outside, 'secret')
    const link = join(root, 'output', 'link.txt')
    try {
      await symlink(outside, link)
    } catch {
      return // symlink creation needs elevation on some Windows setups
    }
    const workspace = await Workspace.open(root)
    await assert.rejects(() => workspace.resolveInside('output/link.txt'), PathSafetyError)
  } finally {
    await cleanup()
  }
})

test('Workspace.open refuses a relative workspace path', async () => {
  await assert.rejects(() => Workspace.open('relative/dir'), PathSafetyError)
})

test('isTransferable blocks secrets, logs and config', () => {
  const slash = '/'
  const p = (name) => `${slash}ws${slash}output${slash}${name}`
  assert.equal(isTransferable(p('report.md')), true)
  assert.equal(isTransferable(p('notes.txt')), true)
  assert.equal(isTransferable(p('.env')), false)
  assert.equal(isTransferable(p('config.json')), false)
  assert.equal(isTransferable(p('state.json')), false)
  assert.equal(isTransferable(p('app.log')), false)
  assert.equal(isTransferable(p('server.pem')), false)
  assert.equal(isTransferable(p('id.key')), false)
})

test('isTransferable blocks files inside config, logs and temp directories', () => {
  const slash = '/'
  assert.equal(isTransferable(`${slash}ws${slash}config${slash}a.txt`), false)
  assert.equal(isTransferable(`${slash}ws${slash}logs${slash}a.txt`), false)
  assert.equal(isTransferable(`${slash}ws${slash}temp${slash}a.txt`), false)
  assert.equal(isTransferable(`${slash}ws${slash}output${slash}a.txt`), true)
})

test('Workspace.transferable combines containment and the deny-list', async () => {
  const { root, cleanup } = await makeRoot()
  try {
    const workspace = await Workspace.open(root)
    assert.equal(workspace.transferable(join(workspace.root, 'output', 'ok.txt')), true)
    assert.equal(workspace.transferable(join(workspace.root, 'output', '.env')), false)
  } finally {
    await cleanup()
  }
})

test('isFile and isDirectory report real state', async () => {
  const { root, cleanup } = await makeRoot()
  try {
    const file = join(root, 'output', 'f.txt')
    await writeFile(file, 'x')
    assert.equal(await isFile(file), true)
    assert.equal(await isDirectory(file), false)
    assert.equal(await isDirectory(join(root, 'output')), true)
    assert.equal(await isFile(join(root, 'output', 'missing.txt')), false)
  } finally {
    await cleanup()
  }
})
