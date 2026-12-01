/**
 * Adapter for the DeepSeek Harness packages the Companion uses.
 *
 * The plugin runs inside a Harness profile, where `@deepseek-ai/*` resolves
 * from the installation. Unit and integration tests run outside a profile,
 * where those packages do not resolve at all. Importing them statically would
 * make the module impossible to load in a test, so every harness dependency is
 * resolved lazily, once, and falls back to a local implementation with the
 * same shape.
 *
 * The fallbacks are not a simulation of harness behaviour: they build the same
 * immutable message value and the same branded id string the harness builds,
 * which is all the plugin needs. Everything that actually runs an agent still
 * goes through `ctx.agents`, i.e. the real harness.
 *
 * @module dsh-telegram-companion/harness
 */

import { randomUUID } from 'node:crypto'

/** Cached resolved harness helpers. */
let cached

/**
 * Build a brand-shaped id string. The harness brands strings as opaque types at
 * compile time only; at runtime they are ordinary strings.
 * @param value - the id text.
 * @returns the same string.
 */
export function brandId(value) {
  return String(value)
}

/**
 * Local `createUserMessage` fallback, matching the harness value shape:
 * a frozen message with a fresh id, `role: 'user'` and a `source` union member.
 * @param input - content and source for the message.
 * @returns an immutable user message.
 */
function fallbackCreateUserMessage(input) {
  return Object.freeze({
    id: brandId(randomUUID()),
    role: 'user',
    content: Object.freeze([...(input.content ?? [])]),
    source: input.source,
  })
}

/**
 * Resolve the harness helpers, preferring the real packages.
 * @returns `{ createUserMessage, SessionId }`.
 */
export async function harnessHelpers() {
  if (cached !== undefined) return cached

  let createUserMessage = fallbackCreateUserMessage
  let brand = brandId

  try {
    const module = await import('@deepseek-ai/dsh-llm')
    if (typeof module.createUserMessage === 'function') createUserMessage = module.createUserMessage
  } catch {
    // Not running inside a harness profile (tests): the fallback is enough.
  }
  try {
    const module = await import('@deepseek-ai/dsh-session')
    if (typeof module.SessionId === 'function') brand = module.SessionId
  } catch {
    // Same as above.
  }

  cached = { createUserMessage, SessionId: brand }
  return cached
}

/**
 * Validate plugin configuration without a schema library.
 *
 * Every field is optional; a wrong type is reported rather than silently
 * ignored, so a typo in the profile patch surfaces at startup.
 *
 * @param raw - the configuration row handed to `apply`.
 * @returns the normalised configuration.
 * @throws when a provided field has the wrong type.
 */
export function normalizeConfig(raw) {
  const input = typeof raw === 'object' && raw !== null ? raw : {}
  const settings = {}

  const string = (key, pattern) => {
    const value = input[key]
    if (value === undefined || value === null) return
    if (typeof value !== 'string') throw new TypeError(`telegram-companion: config.${key} must be a string`)
    if (pattern !== undefined && !pattern.test(value)) {
      throw new TypeError(`telegram-companion: config.${key} has an invalid value: ${value}`)
    }
    settings[key] = value
  }
  const integer = (key, min, max) => {
    const value = input[key]
    if (value === undefined || value === null) return
    if (!Number.isSafeInteger(value)) throw new TypeError(`telegram-companion: config.${key} must be an integer`)
    if (min !== undefined && value < min) throw new TypeError(`telegram-companion: config.${key} must be >= ${min}`)
    if (max !== undefined && value > max) throw new TypeError(`telegram-companion: config.${key} must be <= ${max}`)
    settings[key] = value
  }
  const boolean = (key) => {
    const value = input[key]
    if (value === undefined || value === null) return
    if (typeof value !== 'boolean') throw new TypeError(`telegram-companion: config.${key} must be a boolean`)
    settings[key] = value
  }

  string('token')
  string('workspace')
  string('apiBase', /^https?:\/\//)
  string('logLevel')
  integer('pollTimeoutSec', 1, 50)
  integer('maxMessageChars', 200, 4096)
  integer('maxIncomingBytes', 1024)
  integer('taskTimeoutMs', 1000)
  integer('approvalTimeoutMs', 1000)
  integer('tempCleanupIntervalMs', 0)
  boolean('showToolCalls')
  boolean('streamProgress')

  const users = input.allowedUserIds
  if (users !== undefined && users !== null) {
    if (!Array.isArray(users)) throw new TypeError('telegram-companion: config.allowedUserIds must be an array of numbers')
    for (const value of users) {
      if (!Number.isSafeInteger(value) || value === 0) {
        throw new TypeError('telegram-companion: config.allowedUserIds must contain Telegram user ids')
      }
    }
    settings.allowedUserIds = [...users]
  }

  return settings
}
