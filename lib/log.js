/**
 * Audit log: one JSONL line per event, one file per session.
 *
 * Only two numbers matter to the user — how much this item would/did save, and
 * whether anything errored — so every line carries those where they apply.
 *
 * Writing never throws: a full disk must not break a conversation.
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { safeName } from './marks.js'

export function createAuditLog({ dir, sessionId = 'plugin', logger = null }) {
  let ready = false
  const file = join(dir, `log-${safeName(sessionId)}.jsonl`)

  function ensure() {
    if (ready) return true
    try {
      mkdirSync(dir, { recursive: true })
      ready = true
      return true
    } catch {
      return false
    }
  }

  function write(kind, data = {}) {
    try {
      if (!ensure()) return
      const line = JSON.stringify({ ts: Date.now(), kind, ...data })
      appendFileSync(file, line + '\n', 'utf8')
    } catch {
      // never let logging break a request
    }
  }

  function warn(message, error) {
    write('error', {
      error: String(error?.message ?? error ?? message),
      where: String(message),
    })
    try {
      logger?.warn?.(`dsh-task-sweep: ${message}: ${String(error?.message ?? error)}`)
    } catch {
      // ignore
    }
  }

  return { write, warn, file }
}
