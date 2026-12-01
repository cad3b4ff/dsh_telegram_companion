/**
 * Path safety for the Telegram Companion workspace.
 *
 * Every filesystem operation the plugin performs on behalf of a Telegram user
 * goes through this module. It answers one question: may this exact target be
 * touched, and does it really stay inside the workspace?
 *
 *  - only absolute paths are accepted (no cwd-relative surprises);
 *  - `..` segments are rejected before any filesystem call;
 *  - the resolved real path (symlinks followed) must stay inside the resolved
 *    workspace root, so a symlink pointing outside cannot smuggle a write;
 *  - a parent that is an existing regular file is refused (Windows reports
 *    ENOENT for `file/child`, which would otherwise read as "absent");
 *  - hidden, config and secret names are refused for outbound transfer.
 *
 * @module dsh-telegram-companion/paths
 */

import { opendir, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'

/** A refusal to touch a path, with the reason that produced it. */
export class PathSafetyError extends Error {
  /**
   * @param code - stable reason code.
   * @param message - human-readable explanation.
   */
  constructor(code, message) {
    super(message)
    this.name = 'PathSafetyError'
    this.code = code
  }
}

/**
 * Whether a path is fully qualified on this platform.
 * On Windows a bare `\` or `/` root is rejected so a path can never resolve
 * against the current drive.
 * @param path - candidate path.
 * @param platform - platform to test for; injectable for tests.
 * @returns whether the path names one fixed location.
 */
export function isFullyQualified(path, platform = process.platform) {
  if (typeof path !== 'string' || path.length === 0) return false
  if (!isAbsolute(path)) return false
  if (platform !== 'win32') return true
  const root = parse(path).root
  return root !== '\\' && root !== '/'
}

/**
 * Whether `child` is the same as, or nested inside, `parent`.
 * @param child - candidate descendant path.
 * @param parent - containing directory.
 * @returns whether the child stays inside the parent.
 */
export function isInside(child, parent) {
  const from = resolve(parent)
  const to = resolve(child)
  if (from === to) return true
  const prefix = from.endsWith(sep) ? from : `${from}${sep}`
  return to.startsWith(prefix)
}

/**
 * Reject any path that contains a `..` segment.
 * Checked on the raw string, before resolution, so traversal is refused rather
 * than silently normalised away.
 * @param path - path to inspect.
 * @returns whether the path contains a parent-directory segment.
 */
export function hasParentSegment(path) {
  if (typeof path !== 'string') return false
  return path.split(/[\\/]+/).some(segment => segment === '..')
}

/** Exact file names that must never leave the machine through Telegram. */
const FORBIDDEN_EXACT = new Set([
  '.env',
  '.credentials.yaml',
  'config.json',
  'database.json',
  'state.json',
  'telegram-companion.log',
  'agents.local.md',
])

/** Directory names that are never transferable. */
const FORBIDDEN_SEGMENTS = new Set(['config', 'logs', 'temp', '.git', 'node_modules'])

/** File extensions that are never transferable. */
const FORBIDDEN_EXTENSIONS = new Set(['.log', '.pem', '.key', '.p12', '.pfx'])

/**
 * Whether a file may be sent to a Telegram user.
 *
 * Only the part of the path *inside* the workspace is inspected, so a harmless
 * parent directory outside it (a Windows `Temp` folder, a user named `Logs`)
 * can never trip the deny-list.
 *
 * @param absolutePath - workspace-contained absolute path.
 * @param root - workspace root to cut the inspected segment from; when
 *   omitted the whole path is inspected.
 * @returns whether the file is safe to transfer.
 */
export function isTransferable(absolutePath, root) {
  if (typeof absolutePath !== 'string' || absolutePath.length === 0) return false
  const inspected = typeof root === 'string' && root.length > 0 && isInside(absolutePath, root)
    ? relative(resolve(root), resolve(absolutePath))
    : absolutePath
  const tail = inspected.split(/[\\/]+/).filter(segment => segment.length > 0)
  const name = tail.at(-1) ?? ''
  const lower = name.toLowerCase()
  if (name.length === 0) return false
  if (lower.startsWith('.')) return false
  if (FORBIDDEN_EXACT.has(lower)) return false
  const dot = lower.lastIndexOf('.')
  if (dot > 0 && FORBIDDEN_EXTENSIONS.has(lower.slice(dot))) return false
  for (const segment of tail.slice(0, -1)) {
    if (FORBIDDEN_SEGMENTS.has(segment.toLowerCase())) return false
  }
  return true
}

/**
 * Throw unless `path` is fully qualified and free of `..` segments.
 * @param path - path supplied by configuration or a caller.
 * @param label - name used in the error message.
 * @throws {PathSafetyError} when the path is relative or contains traversal.
 */
export function assertAbsoluteSafePath(path, label) {
  if (typeof path !== 'string' || path.trim().length === 0) {
    throw new PathSafetyError('empty-path', `${label} is empty`)
  }
  if (!isFullyQualified(path)) {
    throw new PathSafetyError('not-absolute', `${label} must be an absolute path: ${path}`)
  }
  if (hasParentSegment(path)) {
    throw new PathSafetyError('traversal', `${label} must not contain ".." segments: ${path}`)
  }
}

/**
 * Resolve a path to its canonical form even when its tail does not exist yet.
 *
 * Walks up to the deepest existing ancestor, canonicalises that ancestor with
 * `realpath` (so symlinks and Windows short names collapse to one spelling),
 * proves it is an enumerable directory, and re-appends the missing tail.
 *
 * @param path - absolute path that may or may not exist.
 * @returns the canonical absolute path.
 * @throws {PathSafetyError} when the path is unsafe or an ancestor is a file.
 */
export async function canonicalize(path) {
  if (!isFullyQualified(path)) {
    throw new PathSafetyError('not-absolute', `path must be absolute: ${path}`)
  }
  // Traversal must be caught here too: a caller may hand us a path that was
  // already normalised by the OS resolver, but an explicit `..` written by a
  // user must never be silently collapsed into a legitimate-looking path.
  if (hasParentSegment(path)) {
    throw new PathSafetyError('traversal', `path must not contain ".." segments: ${path}`)
  }
  const resolved = resolve(path)
  let current = resolved
  const missing = []
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const canonical = await realpath(current)
      if (missing.length > 0) {
        // Prove the resolved ancestor is an enumerable directory: Windows
        // reports ENOENT for `regular-file/child`, which would otherwise let a
        // file stand in for a directory.
        const directory = await opendir(canonical)
        await directory.close()
      } else {
        // The target itself resolved. If it exists as a non-directory, a parent
        // component written by the caller was a file, and the remaining tail
        // can never be created.
        const info = await stat(canonical)
        if (!info.isDirectory() && !info.isFile()) {
          throw new PathSafetyError('not-a-file', `path is neither a file nor a directory: ${path}`)
        }
      }
      return join(canonical, ...missing.reverse())
    } catch (error) {
      if (error instanceof PathSafetyError) throw error
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
      if (error?.code === 'ENOTDIR') {
        // A component in the middle of the path is a regular file.
        throw new PathSafetyError('not-a-directory', `a path component is not a directory: ${path}`)
      }
      const parent = dirname(current)
      if (parent === current) throw error
      missing.push(parse(current).base)
      current = parent
    }
  }
  throw new PathSafetyError('too-deep', `path nesting is too deep: ${path}`)
}

/** A workspace root with every operation it permits. */
export class Workspace {
  /**
   * @param root - canonical absolute workspace root.
   */
  constructor(root) {
    this.root = root
  }

  /**
   * Create a workspace bound to one configured directory.
   * @param configured - configured directory (absolute, `..`-free).
   * @returns the workspace rooted at the canonical form of that directory.
   * @throws {PathSafetyError} when the configured path is unsafe.
   */
  static async open(configured) {
    assertAbsoluteSafePath(configured, 'TELEGRAM_COMPANION_WORKSPACE')
    return new Workspace(await canonicalize(configured))
  }

  /**
   * Resolve a caller-supplied path to a canonical absolute path inside the
   * workspace, or refuse it.
   *
   * Accepts absolute paths and workspace-relative spellings; a relative path is
   * never resolved against the process cwd.
   *
   * @param input - absolute or workspace-relative path.
   * @returns the canonical absolute path (may not exist yet).
   * @throws {PathSafetyError} when the path escapes the workspace.
   */
  async resolveInside(input) {
    if (typeof input !== 'string' || input.trim().length === 0) {
      throw new PathSafetyError('empty-path', 'path is empty')
    }
    if (hasParentSegment(input)) {
      throw new PathSafetyError('traversal', `path must not contain ".." segments: ${input}`)
    }
    const absolute = isFullyQualified(input) ? input : join(this.root, input)
    const canonical = await canonicalize(absolute)
    if (!isInside(canonical, this.root)) {
      throw new PathSafetyError(
        'outside-workspace',
        `path escapes the workspace: ${input} resolves to ${canonical}`,
      )
    }
    return canonical
  }

  /**
   * Path relative to the workspace root, using forward slashes, for display.
   * @param absolutePath - path known to be inside the workspace.
   * @returns the workspace-relative spelling.
   */
  relative(absolutePath) {
    return relative(this.root, absolutePath).split(sep).join('/')
  }

  /**
   * Whether a path may be sent to a Telegram user.
   * @param absolutePath - path known to be inside the workspace.
   * @returns whether the transfer is allowed.
   */
  transferable(absolutePath) {
    if (!isInside(absolutePath, this.root)) return false
    return isTransferable(absolutePath, this.root)
  }
}

/**
 * Whether a path currently exists as a regular file.
 * @param path - absolute path.
 * @returns whether it is a file.
 */
export async function isFile(path) {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

/**
 * Whether a path currently exists as a directory.
 * @param path - absolute path.
 * @returns whether it is a directory.
 */
export async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}
