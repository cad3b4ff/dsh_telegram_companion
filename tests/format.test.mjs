import { test } from 'node:test'
import assert from 'node:assert/strict'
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
  statusLine,
} from '../lib/format.js'

test('escapeHtml escapes every HTML-significant character', () => {
  assert.equal(escapeHtml('a & b < c > d "e"'), 'a &amp; b &lt; c &gt; d &quot;e&quot;')
  assert.equal(escapeHtml('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;')
  assert.equal(escapeHtml(''), '')
  assert.equal(escapeHtml(undefined), '')
})

test('escapeHtml is idempotent-safe when applied twice is not expected', () => {
  // Guard against double escaping in our own code paths.
  assert.equal(escapeHtml('&'), '&amp;')
  assert.equal(escapeHtml('&amp;'), '&amp;amp;')
})

test('sanitizeText strips control characters but keeps newline and tab', () => {
  assert.equal(sanitizeText('a\u0000b\u0007c'), 'abc')
  assert.equal(sanitizeText('line1\nline2\ttabbed'), 'line1\nline2\ttabbed')
  assert.equal(sanitizeText('ok\u001b[31mred'), 'ok[31mred')
})

test('splitMessage returns the original when it fits', () => {
  assert.deepEqual(splitMessage('short'), ['short'])
  assert.deepEqual(splitMessage(''), [])
})

test('splitMessage honours the cap and never loses content', () => {
  const line = 'x'.repeat(50)
  const text = Array.from({ length: 200 }, () => line).join('\n')
  const chunks = splitMessage(text, 400)
  assert.ok(chunks.length > 1)
  for (const chunk of chunks) assert.ok(chunk.length <= 400, `chunk of ${chunk.length} exceeds 400`)
  const joined = chunks.join('\n').replace(/\n+/g, '\n')
  assert.equal(joined, text.replace(/\n+/g, '\n'))
})

test('splitMessage hard-splits a single over-long line', () => {
  const chunks = splitMessage('a'.repeat(1000), 100)
  assert.equal(chunks.length, 10)
  for (const chunk of chunks) assert.equal(chunk.length, 100)
})

test('splitEscaped never cuts an HTML entity in half', () => {
  const text = `${'&'.repeat(500)} <tag> ${'x'.repeat(500)}`
  const chunks = splitEscaped(text, 200)
  assert.ok(chunks.length > 1)
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 200)
    // Every '&' must start a complete entity.
    const entities = chunk.match(/&[a-z]*;?/g) ?? []
    for (const entity of entities) {
      assert.ok(['&amp;', '&lt;', '&gt;', '&quot;', '&'].includes(entity), `broken entity: ${entity}`)
    }
  }
})

test('splitEscaped escapes angle brackets from agent output', () => {
  const chunks = splitEscaped('<b>not markup</b>')
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0], '&lt;b&gt;not markup&lt;/b&gt;')
})

test('renderUptime formats compactly', () => {
  assert.equal(renderUptime(0), '0s')
  assert.equal(renderUptime(45), '45s')
  assert.equal(renderUptime(125), '2m 5s')
  assert.equal(renderUptime(3725), '1h 2m 5s')
  assert.equal(renderUptime(-5), '0s')
})

test('renderBytes scales units', () => {
  assert.equal(renderBytes(0), '0 B')
  assert.equal(renderBytes(512), '512 B')
  assert.equal(renderBytes(2048), '2.0 KB')
  assert.equal(renderBytes(5 * 1024 * 1024), '5.0 MB')
  assert.equal(renderBytes(-1), '0 B')
})

test('homeShorten renders home-relative paths', () => {
  assert.equal(homeShorten('/home/u/project', '/home/u'), '~/project')
  assert.equal(homeShorten('/home/u', '/home/u'), '~')
  assert.equal(homeShorten('/var/log', '/home/u'), '/var/log')
  assert.equal(homeShorten('C:\\Users\\a\\b', 'C:\\Users\\a'), '~/b')
})

test('parseBotCommand parses plain commands', () => {
  assert.deepEqual(parseBotCommand('/help'), { command: 'help', rawInput: '' })
  assert.deepEqual(parseBotCommand('/new  '), { command: 'new', rawInput: '' })
  assert.deepEqual(parseBotCommand('/agent 3'), { command: 'agent', rawInput: '3' })
})

test('parseBotCommand strips a group-chat mention', () => {
  assert.deepEqual(parseBotCommand('/status@my_bot'), { command: 'status', rawInput: '' })
  assert.deepEqual(parseBotCommand('/tasks@my_bot extra text'), { command: 'tasks', rawInput: 'extra text' })
})

test('parseBotCommand returns undefined for plain text', () => {
  assert.equal(parseBotCommand('hello'), undefined)
  assert.equal(parseBotCommand('/ leading space'), undefined)
  assert.equal(parseBotCommand(''), undefined)
})

test('parseCallback round-trips a built payload', () => {
  const token = '123e4567-e89b-12d3-a456-426614174000'
  const built = buildCallback('approve', token)
  assert.deepEqual(parseCallback(built), { verb: 'approve', token, arg: '' })

  const withArg = buildCallback('confirm', token, '7')
  assert.deepEqual(parseCallback(withArg), { verb: 'confirm', token, arg: '7' })
})

test('buildCallback refuses a payload over 64 bytes', () => {
  assert.throws(() => buildCallback('confirm', 'a'.repeat(60), '123456789'), /64/)
})

test('parseCallback rejects malformed data', () => {
  assert.equal(parseCallback(''), undefined)
  assert.equal(parseCallback('approve'), undefined)
  assert.equal(parseCallback('APPROVE:abc'), undefined)
  assert.equal(parseCallback('approve:short'), undefined)
  assert.equal(parseCallback('../../etc/passwd'), undefined)
})

test('oneLine collapses whitespace and ellipsizes', () => {
  assert.equal(oneLine('a\n\n  b\tc'), 'a b c')
  assert.equal(oneLine('x'.repeat(200), 10), 'xxxxxxxxx…')
})

test('statusLine omits empty values', () => {
  assert.equal(statusLine('a', 'b'), 'a: b')
  assert.equal(statusLine('a', ''), '')
  assert.equal(statusLine('a', undefined), '')
})

test('progressLine renders each status', () => {
  assert.match(progressLine('RUNNING', 'task t1'), /⏳/)
  assert.match(progressLine('QUEUED'), /⏸/)
  assert.match(progressLine('COMPLETED'), /✅/)
  assert.match(progressLine('FAILED'), /⚠️/)
  assert.match(progressLine('CANCELLED'), /⏹/)
  assert.match(progressLine('WAITING_FOR_APPROVAL'), /🔒/)
  assert.match(progressLine('RUNNING', 'detail'), /detail/)
})
