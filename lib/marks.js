/**
 * Marks: the "this item is done" boundaries recorded by finish_task.
 *
 * One JSONL line per mark, one file per session. Append-only: a mark is never
 * rewritten, so a crash leaves at worst a half-written last line that the loader
 * skips. Marks live in the plugin's own directory, NOT in the session log.
 *
 * A mark identifies results by callId alone, never by sequence number and never by a
 * content hash: seqs drift when a history is rebuilt, and the host REWRITES result
 * content during compaction (tool-result-pruner) and image offload, so a content hash
 * drifts too -- with it, every old mark stopped matching and the sweep silently did
 * nothing after the first compaction. Older files that stored callId:contentHash are
 * migrated on load by dropping the hash part.
 *
 * Two things keep the sweep honest when the model misses a boundary:
 *   - lastCallId records where the previous item ended, so the next mark only
 *     claims results produced AFTER it (a mark must never swallow earlier items);
 *   - retiring old marks keeps their keys, so results already swept stay swept.
 */

import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { sanitizeLoneSurrogates } from './text.js'

const HASH_SUFFIX = /^(.+):[0-9a-f]{8}$/

/**
 * callId:contentHash -> callId (and ptc:<messageId>:<hash> -> ptc:<messageId>).
 * Old mark files stay readable after the key format change; unmigrated keys would
 * never match again, which is exactly the failure this format change removes.
 */
export function migrateKey(key) {
  if (typeof key !== 'string' || key.length === 0) return key
  if (key.startsWith('ptc:sha:')) return key // content-addressed fallback, never a call id
  const match = HASH_SUFFIX.exec(key)
  return match === null ? key : match[1]
}

/** Filesystem-safe, collision-free fragment of a session id. */
export function safeName(id) {
  const raw = String(id ?? 'unknown')
  const clean = raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'unknown'
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 8)
  return clean + '-' + digest
}

export function createMarkStore({ dir, maxMarksPerSession = 2000, onError = () => {} }) {
  const bySession = new Map()
  const retired = new Map()
  // Keys of keep:true marks that fell out of memory: never swept, never re-claimed.
  const protectedKeys = new Map()
  let loaded = false

  const fileOf = (sessionId) => join(dir, 'marks-' + safeName(sessionId) + '.jsonl')

  // --- snooze (0.2.5) ----------------------------------------------------------------
  // "I will need this later; do not nag me for N turns." A single small JSON value per
  // session, NOT a marks line: a snooze carries no resultKeys, is overwritten rather than
  // appended, and ends on its own. It lives beside the marks so it shares their lifetime
  // (same directory, same session key) and survives a restart.
  const snoozed = new Map()
  const snoozeFile = (sessionId) => join(dir, 'snooze-' + safeName(sessionId) + '.json')

  function readSnooze(sessionId) {
    const id = String(sessionId ?? '')
    if (snoozed.has(id)) return snoozed.get(id)
    let turns = 0
    try {
      const raw = JSON.parse(readFileSync(snoozeFile(id), 'utf8'))
      if (raw && raw.v === 1 && Number.isFinite(raw.turns)) turns = Math.max(0, Math.trunc(raw.turns))
    } catch {
      turns = 0
    }
    snoozed.set(id, turns)
    return turns
  }

  function writeSnooze(sessionId, turns) {
    const id = String(sessionId ?? '')
    const left = Math.max(0, Math.trunc(Number(turns) || 0))
    snoozed.set(id, left)
    try {
      if (left > 0) {
        mkdirSync(dir, { recursive: true })
        writeFileSync(snoozeFile(id), JSON.stringify({ v: 1, sessionId: id, turns: left, at: Date.now() }))
      } else {
        try { unlinkSync(snoozeFile(id)) } catch { /* already gone */ }
      }
    } catch (error) {
      onError(error)
    }
    return left
  }

  /** Turns still silenced (read-only: never ticks). */
  function snoozeTurns(sessionId) {
    return readSnooze(sessionId)
  }

  /** Ask for silence: N turns, clamped by the caller against the configured ceiling. */
  function setSnooze(sessionId, turns) {
    return writeSnooze(sessionId, turns)
  }

  /** Spend one turn of silence. Called once per request that could have nudged. */
  function consumeSnooze(sessionId) {
    const left = readSnooze(sessionId)
    return left > 0 ? writeSnooze(sessionId, left - 1) : 0
  }

  function load() {
    if (loaded) return
    loaded = true
    try {
      mkdirSync(dir, { recursive: true })
    } catch (error) {
      onError(error)
      return
    }
    let names = []
    try {
      names = readdirSync(dir)
    } catch (error) {
      onError(error)
      return
    }
    for (const name of names) {
      if (!name.startsWith('marks-') || !name.endsWith('.jsonl')) continue
      let text = ''
      try {
        text = readFileSync(join(dir, name), 'utf8')
      } catch (error) {
        onError(error)
        continue
      }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        let record
        try {
          record = JSON.parse(line)
        } catch {
          continue // a half-written last line from a crash: skip, never fail
        }
        if (record?.v !== 1 || typeof record.sessionId !== 'string' || !Array.isArray(record.resultKeys)) continue
        const list = bySession.get(record.sessionId) ?? []
        // A mark file written before 0.2.3 can hold a summary that was cut in the middle
        // of a surrogate pair. Repair it on the way in: this summary is written straight
        // back into the history, and one lone surrogate there made every later request of
        // that session fail with 400. Healing here means an old session recovers on load
        // instead of needing a hand-edited log file.
        const summary = typeof record.summary === 'string'
          ? sanitizeLoneSurrogates(record.summary)
          : record.summary
        list.push({ ...record, summary, resultKeys: record.resultKeys.map(migrateKey) })
        bySession.set(record.sessionId, list)
      }
    }
    for (const list of bySession.values()) list.sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
    // The cap must also hold across a restart, or 'evict the oldest' silently stops
    // meaning anything after a reload.
    for (const [sessionId, list] of bySession) {
      if (list.length <= maxMarksPerSession) continue
      const keepCount = maxMarksPerSession
      const drop = list.slice(0, list.length - keepCount)
      const rest = list.slice(list.length - keepCount)
      for (const evicted of drop) retire(sessionId, evicted)
      bySession.set(sessionId, rest)
    }
  }

  /**
   * Move one evicted mark's keys into the retained set so its results stay swept.
   * A keep:true mark is NEVER retired: 'the user asked to keep this evidence' must
   * not flip into 'this must be swept' just because the mark was pushed out of memory.
   */
  function retire(sessionId, evicted) {
    if (evicted?.keep === true) {
      // 'keep this evidence' must survive the mark leaving memory: remember the keys
      // as protected so a later mark can neither re-claim nor sweep them.
      const keep = protectedKeys.get(sessionId) ?? new Set()
      for (const key of evicted.resultKeys ?? []) keep.add(key)
      protectedKeys.set(sessionId, keep)
      return
    }
    const gone = retired.get(sessionId) ?? new Set()
    for (const key of evicted?.resultKeys ?? []) gone.add(key)
    retired.set(sessionId, gone)
  }

  /** Oldest-first marks for one session (every mark, never just the newest). */
  function list(sessionId) {
    load()
    return bySession.get(sessionId) ?? []
  }

  function latest(sessionId) {
    const all = list(sessionId)
    return all.length === 0 ? null : all[all.length - 1]
  }

  /** Every result key any mark of this session already claimed, retired ones included. */
  function claimedKeys(sessionId) {
    const claimed = new Set()
    for (const mark of list(sessionId)) for (const key of mark.resultKeys) claimed.add(key)
    const gone = retired.get(sessionId)
    if (gone !== undefined) for (const key of gone) claimed.add(key)
    const kept = protectedKeys.get(sessionId)
    if (kept !== undefined) for (const key of kept) claimed.add(key)
    return claimed
  }

  /** Keys whose mark was evicted from memory: they stay swept, without a summary. */
  function retiredKeys(sessionId) {
    load()
    return retired.get(sessionId) ?? new Set()
  }

  /** Where the previous item ended: the call id of its last claimed result. */
  function boundary(sessionId) {
    const mark = latest(sessionId)
    const last = mark?.lastCallId
    return typeof last === 'string' && last.length > 0 ? last : null
  }

  function add(mark) {
    load()
    const forSession = bySession.get(mark.sessionId) ?? []
    forSession.push(mark)
    while (forSession.length > maxMarksPerSession) {
      retire(mark.sessionId, forSession.shift())
    }
    bySession.set(mark.sessionId, forSession)
    try {
      mkdirSync(dir, { recursive: true })
      appendFileSync(fileOf(mark.sessionId), JSON.stringify(mark) + '\n', 'utf8')
    } catch (error) {
      onError(error)
    }
    return mark
  }

  return {
    dir, list, latest, claimedKeys, retiredKeys,
    protectedKeys: (sessionId) => protectedKeys.get(sessionId) ?? new Set(),
    boundary, add, load, snoozeTurns, setSnooze, consumeSnooze,
  }
}