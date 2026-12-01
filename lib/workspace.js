/**
 * Telegram Companion workspace: the isolated directory the companion agent
 * works in.
 *
 * The layout keeps the agent's world separate from the user's normal Harness
 * workspace, and gives every artifact a predictable home:
 *
 * ```
 * <workspace>/
 * ├── AGENTS.md          agent instructions (picked up by dsh-agent-instructions)
 * ├── projects/
 * ├── files/
 * │   ├── incoming/      files the user sent through Telegram
 * │   └── processed/     incoming files already handled
 * ├── output/            files produced for the user (sent back over Telegram)
 * ├── memory/
 * │   ├── context.md     durable working context
 * │   └── preferences.md durable user preferences
 * ├── history/           per-session transcript mirror
 * └── temp/              scratch space, cleaned automatically
 * ```
 *
 * `AGENTS.md` is the file name the installed `dsh-agent-instructions` plugin
 * discovers as a project instruction file, so the companion agent picks the
 * instructions up through the harness's own mechanism rather than a private
 * one.
 *
 * @module dsh-telegram-companion/workspace
 */

import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeAtomic } from './store.js'
import { isFile } from './paths.js'

/** Directory names the workspace owns, in creation order. */
export const WORKSPACE_DIRECTORIES = Object.freeze([
  'projects',
  'files',
  'files/incoming',
  'files/processed',
  'output',
  'memory',
  'history',
  'temp',
])

/** Instruction file the harness discovers as a project instruction source. */
export const INSTRUCTIONS_FILE = 'AGENTS.md'

/** Durable memory documents. */
export const MEMORY_CONTEXT_FILE = 'memory/context.md'
export const MEMORY_PREFERENCES_FILE = 'memory/preferences.md'

/** Default agent instructions, written on first run and then left alone. */
const DEFAULT_INSTRUCTIONS = `# Telegram Companion

You are answering a person who is talking to you through Telegram. Everything
you write comes back to them as a chat message, so write for a phone screen:
short paragraphs, no giant tables, no wall of text.

## How to work

- Do the task. Do not describe how the task could be done and stop there.
- When the request continues an earlier one ("add logging to it", "make it
  simpler"), it refers to the work already in this workspace. Look at
  \`output/\` and \`projects/\` before asking what was meant.
- Read \`memory/context.md\` and \`memory/preferences.md\` when they exist and
  follow what they say.
- If a request is genuinely ambiguous, pick the sensible reading, do the work,
  and say which reading you took. Only ask when being wrong would be expensive.
- Verify what you produce. Run the script, open the document, check the file
  exists and is not empty.

## Where files go

- Files for the user: write them to \`output/\`. They are sent back to Telegram
  automatically when the task finishes.
- Files the user sent: they are in \`files/incoming/\`. Work on a copy; never
  overwrite the original unless the user explicitly asks you to.
- Scratch space: \`temp/\`. Anything there may be deleted at any time.
- Multi-file projects: a folder under \`projects/\`.

## Limits

- Stay inside this workspace. Never read or write outside it, and never touch
  the user's main Harness workspace, its sessions or its configuration.
- Never delete a file the user provided. Never overwrite one either, without
  being asked.
- Never print tokens, API keys, passwords or the contents of configuration
  files. If you need a secret, say which one is missing instead.
- This file, the plugin configuration and the logs are internal. Do not quote
  them back to the user.

## Reporting back

Finish with a short summary the person can read at a glance:

- what you did, in one or two lines;
- the names of the files you produced;
- anything they need to decide or do next.

The summary is the chat message. The files are attached separately, so do not
paste their full contents into the reply.
`

/** Default durable context document. */
const DEFAULT_CONTEXT = `# Companion context

Durable working notes for this Telegram Companion. Append decisions, ongoing
projects and facts that should survive a restart. Keep it short and current;
this is memory, not a log.

## Active projects

_(none yet)_

## Standing decisions

_(none yet)_
`

/** Default preferences document. */
const DEFAULT_PREFERENCES = `# User preferences

How this person wants to be worked with. Update it when they state a
preference; never store secrets here.

## Language and tone

- Reply in the language the user writes in.

## Documents

_(nothing recorded yet)_

## Code

_(nothing recorded yet)_
`

/**
 * Whether a path exists at all.
 * @param path - absolute path.
 * @returns whether it exists.
 */
async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/**
 * Write a file only when it does not exist yet, so user edits are preserved.
 * @param path - absolute target path.
 * @param content - default content.
 * @returns whether the file was created.
 */
async function ensureFile(path, content) {
  if (await exists(path)) return false
  await writeAtomic(path, content)
  return true
}

/**
 * The companion workspace, bound to one canonical root.
 */
export class CompanionWorkspace {
  /**
   * @param root - canonical absolute workspace root.
   */
  constructor(root) {
    this.root = root
  }

  /**
   * Create the workspace structure if it is missing.
   *
   * Idempotent: existing directories and user-edited files are left untouched,
   * so restarting the plugin never overwrites the agent's instructions or the
   * accumulated memory.
   *
   * @param root - canonical absolute workspace root.
   * @returns the workspace.
   */
  static async ensure(root) {
    const workspace = new CompanionWorkspace(root)
    await mkdir(root, { recursive: true })
    for (const directory of WORKSPACE_DIRECTORIES) {
      await mkdir(join(root, directory), { recursive: true })
    }
    await ensureFile(join(root, INSTRUCTIONS_FILE), DEFAULT_INSTRUCTIONS)
    await ensureFile(join(root, MEMORY_CONTEXT_FILE), DEFAULT_CONTEXT)
    await ensureFile(join(root, MEMORY_PREFERENCES_FILE), DEFAULT_PREFERENCES)
    return workspace
  }

  /** Absolute path of the instruction file. */
  get instructionsPath() {
    return join(this.root, INSTRUCTIONS_FILE)
  }

  /** Absolute path of the directory holding files produced for the user. */
  get outputDirectory() {
    return join(this.root, 'output')
  }

  /** Absolute path of the directory holding received files. */
  get incomingDirectory() {
    return join(this.root, 'files', 'incoming')
  }

  /** Absolute path of the directory holding processed received files. */
  get processedDirectory() {
    return join(this.root, 'files', 'processed')
  }

  /** Absolute path of the temporary directory. */
  get tempDirectory() {
    return join(this.root, 'temp')
  }

  /** Absolute path of the history directory. */
  get historyDirectory() {
    return join(this.root, 'history')
  }

  /**
   * Read a memory document, returning `''` when it does not exist.
   * @param relativePath - `memory/context.md` or `memory/preferences.md`.
   * @returns the document text.
   */
  async readMemory(relativePath) {
    const path = join(this.root, relativePath)
    if (!(await isFile(path))) return ''
    return await readFile(path, 'utf8')
  }

  /**
   * Replace a memory document.
   * @param relativePath - `memory/context.md` or `memory/preferences.md`.
   * @param content - new document text.
   */
  async writeMemory(relativePath, content) {
    await writeAtomic(join(this.root, relativePath), content)
  }

  /**
   * Clear the durable memory, restoring the default documents.
   * @returns the paths that were reset.
   */
  async clearMemory() {
    await writeAtomic(join(this.root, MEMORY_CONTEXT_FILE), DEFAULT_CONTEXT)
    await writeAtomic(join(this.root, MEMORY_PREFERENCES_FILE), DEFAULT_PREFERENCES)
    return [MEMORY_CONTEXT_FILE, MEMORY_PREFERENCES_FILE]
  }

  /**
   * Render a short description of the memory documents.
   * @returns `{ context, preferences }` texts.
   */
  async describeMemory() {
    return {
      context: await this.readMemory(MEMORY_CONTEXT_FILE),
      preferences: await this.readMemory(MEMORY_PREFERENCES_FILE),
    }
  }

  /**
   * List a directory's files, newest first, without recursing.
   * @param directory - absolute directory path.
   * @returns file entries with their absolute path, name, size and mtime.
   */
  async listFiles(directory) {
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    const files = []
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const path = join(directory, entry.name)
      try {
        const info = await stat(path)
        files.push({ path, name: entry.name, size: info.size, modifiedAt: info.mtimeMs })
      } catch {
        // A file that vanished mid-listing is simply not listed.
      }
    }
    files.sort((left, right) => right.modifiedAt - left.modifiedAt)
    return files
  }

  /**
   * Remove everything inside the temporary directory.
   * @returns the number of entries removed.
   */
  async clearTemp() {
    let entries = []
    try {
      entries = await readdir(this.tempDirectory)
    } catch (error) {
      if (error?.code === 'ENOENT') return 0
      throw error
    }
    let removed = 0
    for (const entry of entries) {
      await rm(join(this.tempDirectory, entry), { recursive: true, force: true })
      removed += 1
    }
    return removed
  }

  /**
   * Write a transcript mirror for one session.
   * @param sessionId - session whose transcript is written.
   * @param text - rendered transcript.
   */
  async writeHistory(sessionId, text) {
    await writeAtomic(join(this.historyDirectory, `${sessionId}.md`), text)
  }

  /**
   * Read a session's transcript mirror, if one exists.
   * @param sessionId - session whose transcript is read.
   * @returns the transcript, or `''`.
   */
  async readHistory(sessionId) {
    const path = join(this.historyDirectory, `${sessionId}.md`)
    if (!(await isFile(path))) return ''
    return await readFile(path, 'utf8')
  }
}

/**
 * Build a unique file name inside a directory, keeping the original extension.
 * @param directory - target directory.
 * @param desiredName - preferred file name.
 * @returns an absolute path that does not collide with an existing file.
 */
export async function uniquePath(directory, desiredName) {
  const cleaned = sanitizeFileName(desiredName)
  const dot = cleaned.lastIndexOf('.')
  const stem = dot > 0 ? cleaned.slice(0, dot) : cleaned
  const extension = dot > 0 ? cleaned.slice(dot) : ''
  let candidate = join(directory, cleaned)
  for (let index = 2; index < 1000; index += 1) {
    if (!(await exists(candidate))) return candidate
    candidate = join(directory, `${stem}-${index}${extension}`)
  }
  return join(directory, `${stem}-${Date.now()}${extension}`)
}

/**
 * Turn an arbitrary supplied name into a safe single path segment.
 *
 * Separators and Windows-reserved characters become `_`, parent-directory
 * sequences are neutralised, and leading dots are stripped so a received file
 * can never masquerade as a hidden or traversing name.
 *
 * @param desiredName - the name the sender provided.
 * @returns one safe file name.
 */
export function sanitizeFileName(desiredName) {
  let name = String(desiredName ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .trim()
  // Collapse any run of two or more dots: `..` must never survive as a segment.
  name = name.replace(/\.{2,}/g, '.')
  // A leading dot would make the file hidden and is never a legitimate upload.
  name = name.replace(/^[._]+/, '')
  // Trailing dots and spaces are invalid on Windows.
  name = name.replace(/[. ]+$/, '')
  if (name.length === 0) return 'file'
  if (name.length > 120) {
    const dot = name.lastIndexOf('.')
    const extension = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : ''
    name = `${name.slice(0, 120 - extension.length)}${extension}`
  }
  return name
}

/**
 * Write a buffer into a directory under a unique name.
 * @param directory - target directory.
 * @param desiredName - preferred file name.
 * @param bytes - file content.
 * @returns the absolute path written.
 */
export async function writeIncomingFile(directory, desiredName, bytes) {
  await mkdir(directory, { recursive: true })
  const target = await uniquePath(directory, desiredName)
  await writeFile(target, bytes)
  return target
}
