/**
 * Session-scoped state shared by every feature module.
 *
 * One runtime per apply(): the mark store, the audit logs, the reasoning frontier, the
 * pending cache and the pure derivations over them. Feature modules receive this object
 * and never reach for module-level state, so two mounts cannot share a cache.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { createAuditLog } from './log.js'
import { createMarkStore } from './marks.js'
import { VERSION, SECTION_NAME, CONTEXT_NAME, TOOL, LEGACY_TOOL_NAMES, defaultLogDir } from './meta.js'
import {
  claimWindow,
  contentBytes,
  DEFAULTS,
  pendingResults,
  planRewrite,
  reminderText,
  resolveConfig,
  toolNamesByCallId,
} from './rewrite.js'

const SAFE_SESSION_ID = /^[A-Za-z0-9._-]+$/

/**
 * Stable, collision-free path fragment for a session id. Ids made of safe characters
 * (UUIDs, plain names) are unchanged so existing spill folders and reasoning frontiers
 * stay reachable; any other id gets a short content hash after its sanitized text.
 */
function sessionSlug(id) {
  const raw = String(id ?? 'unknown')
  if (SAFE_SESSION_ID.test(raw) && raw.length > 0 && raw.length <= 80) return raw
  const clean = raw.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'unknown'
  return clean + '-' + createHash('sha256').update(raw).digest('hex').slice(0, 8)
}

export function createRuntime(ctx, config) {
  const cfg = resolveConfig(config)
  const dir = cfg.logDir.length > 0 ? cfg.logDir : defaultLogDir()

  // 0.3.0: the three fold channels are declared .volatile() so the settings page can flip
  // them without a restart. cordis hands a volatile field over as a live ref, and
  // resolveConfig only sees it at mount, so the raw config decides at request time.
  const channelOn = (value, fallback) => {
    if (value === undefined || value === null) return fallback
    const live = typeof value.get === 'function' ? value.get() : value
    return live !== false
  }
  /** Read the three channel switches as they stand for THIS request. */
  const channelsNow = () => ({
    foldReasoning: channelOn(config?.foldReasoning, cfg.foldReasoning),
    foldToolOutput: channelOn(config?.foldToolOutput, cfg.foldToolOutput),
    foldToolArgs: channelOn(config?.foldToolArgs, cfg.foldToolArgs),
  })

  const pluginLog = createAuditLog({ dir, sessionId: 'plugin', logger: ctx?.logger })
  pluginLog.write('mounted', {
    version: VERSION,
    mode: cfg.mode,
    logDir: dir,
    keepRecentImages: cfg.keepRecentImages,
    keepRecentResults: cfg.keepRecentResults,
    minBytes: cfg.minBytes,
    cleanLargeText: cfg.cleanLargeText,
    largeBytes: cfg.largeBytes,
    protectTools: cfg.protectTools,
    promptSection: SECTION_NAME,
    promptContext: CONTEXT_NAME,
    remindMinResults: cfg.remindMinResults,
    remindMinBytes: cfg.remindMinBytes,
    smallBatchBytes: cfg.smallBatchBytes,
    spill: cfg.spill,
  })

  const store = createMarkStore({
    dir,
    maxMarksPerSession: cfg.maxMarksPerSession,
    onError: (error) => pluginLog.warn('mark store', error),
  })
  try {
    store.load()
  } catch (error) {
    pluginLog.warn('mark store load', error)
  }

  const sessionLogs = new Map()
  // 0.2.1: one small number per session -- how many leading assistant turns stay unfolded so the
  // oldest part of the prompt never changes again. Off the frontier, a fold would rewrite the
  // prefix from the first turn and throw the whole prompt cache away in a single request.
  const reasoningFrontiers = new Map()

  function reasoningStatePath(sessionId) {
    return join(dir, 'reasoning-' + sessionSlug(sessionId) + '.json')
  }

  function reasoningFrontierOf(sessionId) {
    const cached = reasoningFrontiers.get(sessionId)
    if (cached !== undefined) return cached
    let value = null
    try {
      const raw = JSON.parse(readFileSync(reasoningStatePath(sessionId), 'utf8'))
      if (Number.isInteger(raw?.frontier) && raw.frontier >= 0) value = raw.frontier
    } catch {
      // No state yet: the first dispatch computes the edge and persists it below.
    }
    if (value !== null) reasoningFrontiers.set(sessionId, value)
    return value
  }

  function rememberReasoningFrontier(sessionId, frontier) {
    if (!Number.isInteger(frontier) || frontier < 0) return
    if (reasoningFrontiers.get(sessionId) === frontier) return
    reasoningFrontiers.set(sessionId, frontier)
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(reasoningStatePath(sessionId), JSON.stringify({ v: 1, sessionId, frontier }, null, 1), 'utf8')
    } catch {
      // A missing frontier only costs cache: the next dispatch computes it again.
    }
  }

  function logFor(sessionId) {
    let found = sessionLogs.get(sessionId)
    if (found === undefined) {
      found = createAuditLog({ dir, sessionId, logger: ctx?.logger })
      sessionLogs.set(sessionId, found)
      if (sessionLogs.size > 64) sessionLogs.delete(sessionLogs.keys().next().value)
    }
    return found
  }

  // 0.1.18 (P2): before an item's results leave the request, their text goes to disk and the
  // receipt prints where. "要原文就重读 / 重跑" becomes "read this file"; re-running the tool
  // stays the fallback. Every failure is fail-open: no spill, no locator, the fold unchanged.
  function spillDir(sessionId) {
    return join(dir, 'spill', sessionSlug(sessionId))
  }

  function pruneSpill(sessionId) {
    const folder = spillDir(sessionId)
    const keep = Math.max(1, cfg.spillKeepFiles)
    let names = []
    try {
      names = readdirSync(folder).filter((name) => name.endsWith('.json'))
    } catch {
      return
    }
    if (names.length <= keep) return
    const rows = []
    for (const name of names) {
      try { rows.push({ name, mtime: statSync(join(folder, name)).mtimeMs }) } catch { /* ignore */ }
    }
    rows.sort((a, b) => a.mtime - b.mtime)
    for (const row of rows.slice(0, Math.max(0, rows.length - keep))) {
      try { unlinkSync(join(folder, row.name)) } catch { /* best effort */ }
    }
  }

  /**
  * The argument bodies of the calls whose results are being folded right now.
  *
  * Same call ids the tool channel just claimed, so the spill stays one coherent record of the
  * item: what the tools returned AND what the program said. Bounded by the same budget as the
  * results, because a spilled file nobody can open is not a read-back path.
  */
  function foldedCallBodies(entries, messages, cfg) {
    if (cfg.foldToolArgs === false) return []
    const wanted = new Set()
    for (const entry of entries) if (typeof entry?.callId === 'string') wanted.add(entry.callId)
    const out = []
    let total = 0
    for (const message of messages) {
      if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
      for (const block of message.content) {
        if (block?.type !== 'tool-call' || !wanted.has(block.id)) continue
        const name = String(block.name)
        if (!(cfg.foldToolArgsFor ?? DEFAULTS.foldToolArgsFor).includes(name)) continue
        const text = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? null)
        if (total > 0 && total + text.length > cfg.spillMaxBytes) return out
        total += text.length
        out.push({ callId: block.id, name: block.name, arguments: text })
      }
    }
    return out
  }

  function spillFold(sessionId, summary, entries, messages, at) {
    if (cfg.spill !== true) return null
    if (!Array.isArray(entries) || entries.length === 0) return null
    try {
      const kept = []
      let total = 0
      for (const entry of entries) {
        // Same trap as the receipt discount: entry.index is the index in the SCAN list, which
        // may be shifted when a flat receipt was dropped. Measured live: the spill held the
        // runtime-context snapshot instead of the folded result.
        const at = entry.originalIndex ?? entry.index
        const message = Array.isArray(messages) ? messages[at] : undefined
        if (!message) continue
        const text = contentText(message)
        if (total > 0 && total + text.length > cfg.spillMaxBytes) break
        total += text.length
        kept.push({
          key: entry.key,
          callId: entry.callId ?? null,
          bytes: entry.bytes,
          images: entry.images,
          imageIds: (Array.isArray(message.content) ? message.content : [])
          .filter((block) => block?.type === 'image')
          .map((block) => block?.attachment?.attachmentId ?? null)
          .filter((id) => typeof id === 'string'),
          text,
        })
      }
      // 0.2.7: the same fold replaces these calls' bodies out of every later request, so their
      // originals are spilled next to the results. The model can then re-read an old program
      // with one read of this file instead of re-deriving it. A calls-only item still spills:
      // results can all be under minBytes while the programs are tens of KB.
      const calls = foldedCallBodies(entries, messages, cfg)
      if (kept.length === 0 && calls.length === 0) return null
      const folder = spillDir(sessionId)
      mkdirSync(folder, { recursive: true })
      const path = join(folder, String(at) + '.json')
      const payload = { v: 1, sessionId, summary, at, results: kept }
      if (calls.length > 0) payload.calls = calls
      writeFileSync(path, JSON.stringify(payload, null, 1), 'utf8')
      pruneSpill(sessionId)
      return path
    } catch (error) {
      pluginLog.warn('spill fold', error)
      return null
    }
  }

  // -------------------------------------------------------------------------
  // What a fold_step right now would clean: the same planning code the rewrite
  // uses, in observe mode. Nothing is claimed, so asking is free and repeatable.
  // -------------------------------------------------------------------------
  /**
  * What the NEXT request will actually remove -- not what one mark alone would.
  *
  * 0.1.9 previewed with a synthetic mark holding only this call's keys, so the number
  * shown to the model (and written to the log) came from a smaller set than the sweep,
  * which sees every mark of the session. keepRecentImages makes the two diverge as soon
  * as a newer item arrives: an older screenshot that item one was allowed to keep is
  * released by item two, and only the all-marks calculation knows that. Measured on a
  * live session, one item reported 111,717 B while the sweep that followed removed
  * 122,506 B. Passing every mark plus this one makes preview and sweep the same sum.
  */
  function previewSweep(messages, sessionId, mark) {
    if (mark === null || typeof mark !== 'object') return null
    if (!Array.isArray(mark.resultKeys) || mark.resultKeys.length === 0) return null
    try {
      return planRewrite(messages, [...store.list(sessionId), mark], { ...cfg, ...channelsNow() }, { mode: 'observe' }).stats
    } catch (error) {
      pluginLog.warn('preview sweep', error)
      return null
    }
  }

  function resultsSinceHumanTurn(messages) {
    let count = 0
    const list = Array.isArray(messages) ? messages : []
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const message = list[index]
      if (!message) continue
      // 0.1.16: only a GENUINE user message starts the item. Every request under Deep PTC
      // ends with a user-role runtime-context snapshot, so breaking on any 'user' role made
      // this counter return 0 forever. Measured right after a restart: boundaryLost was
      // true and not one nudge could fire -- 0.1.15's "fold once to re-anchor" line was
      // dead code in production. claimWindow draws the line the same way (a mid-item user
      // notice must not cut an item in half); keep the two consistent.
      if (message.role === 'user' && message.source?.kind === 'user') break
      if (message.role === 'tool') count += 1
    }
    return count
  }

  // 0.1.16: the fold's own receipt comes back in the NEXT request inside a tool result.
  // In Deep PTC it is the nested fold_step dispatch printed into the run_code result, so
  // it used to count as one pending result: every fold was immediately followed by
  // "本项 1 条待折". Measured in a real window, 50 of 117 nudges were exactly that and 62%
  // of folds had nothing to fold. A receipt is never work to fold.
  //
  // The decision is STRUCTURAL, not arithmetic: the receipt is stripped out and whatever
  // else travelled in the same result decides. Nothing but the receipt (only the dispatch
  // scaffolding is left) means this result is not pending work at all -- it counts neither
  // as a result nor as bytes. Real output travelling with the receipt stays work, and only
  // the receipt text itself is discounted. A result whose remainder would fold to nothing
  // (below the same minBytes a sweep needs) is not worth another fold either: that is
  // exactly what produced folds with no effect.
  //
  // Neither the message nor its call is dropped here, and folding still applies to it.
  const pendingReceipts = new Map()

  function rememberReceipt(sessionId, receipt) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    if (typeof receipt !== 'string' || receipt.length === 0) return
    const list = pendingReceipts.get(sessionId) ?? []
    list.push(receipt)
    // Measured in the replay harness: one shot is not enough. The receipt is a tool result
    // that stays in the request until it is folded, so the SECOND request after a fold counted
    // it again ("2 条/543B" instead of "1 条/300B"). Keep a ring of recent receipts and strip
    // every one of them on every request; the ring bounds the memory.
    while (list.length > 8) list.shift()
    pendingReceipts.set(sessionId, list)
    if (pendingReceipts.size > 128) pendingReceipts.delete(pendingReceipts.keys().next().value)
  }

  // Flat hosts print the receipt raw; inside a PTC dispatch it is JSON-escaped.
  function receiptForm(body, receipt) {
    if (body.includes(receipt)) return receipt
    const escaped = JSON.stringify(receipt).slice(1, -1)
    return escaped.length > 0 && body.includes(escaped) ? escaped : null
  }

  function adjustForOwnReceipt(counts, messages, sessionId, entries) {
    if (counts === null || typeof counts !== 'object') return counts
    const receipts = typeof sessionId === 'string' ? pendingReceipts.get(sessionId) : undefined
    if (!Array.isArray(receipts) || receipts.length === 0) return counts
    const list = Array.isArray(messages) ? messages : []
    const counted = new Set(Array.isArray(entries)
    ? entries.map((entry) => entry.originalIndex ?? entry.index)
    : [])
    const open = receipts.slice()
    const used = []
    let results = counts.results
    let bytes = counts.bytes
    for (let index = list.length - 1; index >= 0 && index >= list.length - 8; index -= 1) {
      const message = list[index]
      if (message?.role !== 'tool') continue
      let body = contentText(message)
      if (body.length === 0) continue
      let stripped = 0
      for (const receipt of open.slice()) {
        const form = receiptForm(body, receipt)
        if (form === null) continue
        body = body.split(form).join('')
        open.splice(open.indexOf(receipt), 1)
        used.push(receipt)
        stripped += contentBytes([{ type: 'text', text: form }])
      }
      if (stripped === 0) continue
      // Only a result the scan actually counted may have its numbers withdrawn: one it
      // never counted contributes nothing to counts, so there is nothing to adjust.
      if (!counted.has(index)) continue
      const leftover = contentBytes([{ type: 'text', text: body }])
      if (leftover < cfg.minBytes) {
        results = Math.max(0, results - 1)
        bytes = Math.max(0, bytes - contentBytes(message.content))
      } else {
        bytes = Math.max(0, bytes - stripped)
      }
    }
    if (used.length === 0) return counts
    // Receipts are never consumed: the message that carried one stays in the request until it
    // is folded, so every later request has to discount it again.
    return { ...counts, results, bytes }
  }

  // Returns the list to SCAN plus a map from scan index back to the original index whenever
  // anything was dropped. 0.1.16 measured why the map is required: a dropped receipt shifts
  // every later index by one, so "did the scan count THIS message?" was answered against the
  // wrong entry and the receipt discount was silently skipped -- a live nudge said
  // "1 条/603B" for a receipt that was alone in its result.
  function withoutOwnReceipts(messages) {
    if (!Array.isArray(messages)) return { messages, indexMap: null }
    let drop = null
    try {
      const names = toolNamesByCallId(messages)
      for (const [id, name] of names) {
        if (name !== TOOL && !LEGACY_TOOL_NAMES.includes(name)) continue
        if (drop === null) drop = new Set()
        drop.add(id)
      }
    } catch {
      drop = null
    }
    const filtered = []
    const indexMap = []
    messages.forEach((message, index) => {
      let keep = true
      if (message?.role === 'tool') {
        const id = message.toolCallId ?? message.tool_call_id ?? message.callId
        if (drop !== null && typeof id === 'string' && drop.has(id)) keep = false
      }
      // Flat hosts expose the receipt as the result of a fold_step call; the tool-name
      // drop above removes it whatever warning prefix its text carries. Deep PTC hides
      // the receipt inside a run_code payload, so adjustForOwnReceipt discounts that case
      // instead (that result may also carry real output).
      if (!keep) return
      filtered.push(message)
      indexMap.push(index)
    })
    if (filtered.length === messages.length) return { messages, indexMap: null }
    return { messages: filtered, indexMap }
  }

  function pendingOf(messages, sessionId, options = {}) {
    // 0.1.15: a fold used to count its own receipt as one pending result, so every fold
    // was followed by a nudge to fold again ("本项 1 条/500B 待折").
    const cleaned = withoutOwnReceipts(messages)
    const scan = cleaned.messages
    const pending = pendingResults(scan, {
      previousBoundary: store.boundary(sessionId),
      claimed: store.claimedKeys(sessionId),
      // 0.2.5: what counts as pending depends on foldErrors. Without this the counter and
      // the planner disagree again -- exactly the 0.2.4 bug, reintroduced by a config key.
      foldErrors: cfg.foldErrors,
      ignoreUserBoundary: options.ignoreUserBoundary === true,
      // 0.1.12: the mark anchors the item across user interjections (see claimWindow).
      crossUserMessages: options.ignoreUserBoundary === true ? false : cfg.crossUserMessages,
    })
    if (pending.boundaryLost) {
      return { boundaryLost: true, pending, entries: [], stats: null }
    }
    const keys = pending.entries.map((entry) => entry.key)
    // The scan ran on the filtered list, so its indexes are not message indexes. Carry the
    // original one along: the receipt discount needs to know whether THIS message was counted.
    const entries = cleaned.indexMap === null
    ? pending.entries
    : pending.entries.map((entry) => ({ ...entry, originalIndex: cleaned.indexMap[entry.index] }))
    // 0.2.5: failed results can join the fold now, so they need the same index repair.
    if (Array.isArray(pending.errors) && cleaned.indexMap !== null) {
      pending.errors = pending.errors.map((entry) => ({ ...entry, originalIndex: cleaned.indexMap[entry.index] }))
    }
    const probe = { v: 1, sessionId, at: 0, summary: '', keep: false, resultKeys: keys }
    return { boundaryLost: false, pending, entries, stats: previewSweep(messages, sessionId, probe) }
  }

  /**
  * What to remember for the runtime-context reminder.
  *
  * Two different questions, measured separately:
  *   - how much unclosed work does this item have (every result, however small)
  *   - how much of it would a sweep actually remove (minBytes / cleanLargeText apply)
  *
  * The reminder must use the FIRST number. Measured failure: a probe agent ran five
  * steps in one item and the reminder never appeared, because every result was small
  * enough that nothing was sweepable -- the exact case where a reminder is needed.
  */
  function pendingCounts(found) {
    return {
      results: found.pending.results,
      bytes: found.pending.bytes,
      images: found.pending.images,
      // Kept apart from the pending work: an error result is never foldable, so it must
      // not feed the nudge gate that promises a fold.
      errorResults: found.pending.errorResults ?? 0,
      errorBytes: found.pending.errorBytes ?? 0,
      sweepable: found.stats?.cleaned ?? 0,
      saveBytes: found.stats?.saveBytes ?? 0,
      saveTokens: found.stats?.saveTokens ?? 0,
    }
  }

  // 0.1.23 (2026-11-29, RESULTS L37): ONE gate for both nudge channels -- the tail hint on the
  // newest tool result and the runtime-context line. Both conditions must hold:
  //   - at least remindMinResults results a sweep would actually release (payoff)
  //   - at least remindMinBytes of pending, so small piles keep queuing instead of interrupting
  // The old OR with remindMinResults = 1 made the byte gate dead code: any single foldable
  // result nagged. Measured over 741 hints in 6 sessions: pending < 2 KB converted to a fold
  // only 21-33% of the time, the first hint on >= 2 KB converted 72-82%.
  // A boundaryLost window (compaction) has no byte count of its own -- keep it out of the byte
  // gate, or a compaction would silence the nudge for the rest of the turn.
  function nudgeWorthIt(counts, sessionId, options = {}) {
    if (counts === null || typeof counts !== 'object') return false
    const worth = counts.boundaryLost === true
    ? (counts.results ?? 0) >= cfg.remindMinResults
    : (counts.sweepable ?? 0) >= cfg.remindMinResults && (counts.bytes ?? 0) >= cfg.remindMinBytes
    if (!worth) return false
    // 0.2.5: the caller asked for N quiet turns ("I will need this later"). Checked LAST on
    // purpose -- the water mark decides WHICH escalation a pile deserves, never whether to
    // nag at all, so a snooze only ever mutes a nudge that would otherwise happen.
    const quiet = sessionId === undefined ? 0 : store.snoozeTurns(sessionId)
    if (quiet <= 0) return true
    if (options.spend === true) store.consumeSnooze(sessionId)
    return false
  }

  // Latest "pending" numbers per session, refreshed by the stream listener and by
  // fold_step. The runtime-context provider reads this instead of deriving the whole
  // history on every request: the system prompt is assembled before llm/stream, so
  // what it shows is the state as of the previous request (or as of the last call).
  // 0.1.12: how many consecutive requests carried a nudge without the model folding.
  // The wording escalates once it is clear the first line is being ignored.
  const hintStreak = new Map()

  const pendingCache = new Map()
  function rememberPending(sessionId, stats) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    if (stats === null || stats === undefined) {
      pendingCache.delete(sessionId)
      return
    }
    pendingCache.set(sessionId, stats)
    if (pendingCache.size > 128) pendingCache.delete(pendingCache.keys().next().value)
  }


  function contentText(message) {
    const content = message?.content
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      return content.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('\n')
    }
    return ''
  }

  function contextText(context) {
    try {
      const sessionId = context?.agent?.session?.id
      if (typeof sessionId !== 'string' || sessionId.length === 0) return ''
      const cached = pendingCache.get(sessionId)
      if (cached === undefined) return ''
      // 0.1.23: same gate as the tail hint (nudgeWorthIt) so the two channels never disagree.
      // 0.2.5: peeks (spend:false) — only the request that actually could carry the nudge
      // spends a snoozed turn, so a context line never eats the quota silently.
      if (!nudgeWorthIt(cached, sessionId)) return ''
      return reminderText(cached)
    } catch {
      return ''
    }
  }

  return {
    cfg,
    channelsNow,
    dir,
    pluginLog,
    store,
    sessionLogs,
    reasoningFrontiers,
    reasoningStatePath,
    reasoningFrontierOf,
    rememberReasoningFrontier,
    logFor,
    spillDir,
    pruneSpill,
    foldedCallBodies,
    spillFold,
    previewSweep,
    resultsSinceHumanTurn,
    pendingReceipts,
    rememberReceipt,
    receiptForm,
    adjustForOwnReceipt,
    withoutOwnReceipts,
    pendingOf,
    pendingCounts,
    nudgeWorthIt,
    hintStreak,
    pendingCache,
    rememberPending,
    contentText,
    contextText,
  }
}
