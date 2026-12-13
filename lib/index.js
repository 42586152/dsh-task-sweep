/**
 * dsh-task-sweep — task-level context sweep for DeepSeek Harness.
 *
 * WHAT IT DOES
 *   When the model finishes ONE item of a multi-step task it calls finish_task with
 *   a one-line summary. From then on, every outgoing request has that item's tool
 *   results (screenshots especially) replaced by '[已完成] <summary>'.
 *   The session log is never touched: only the request object is rewritten.
 *
 * WHY NOT DELETE MESSAGES
 *   The wire protocol requires one tool result per assistant tool call. Deleting a
 *   result message breaks that pairing and the next request fails. So a swept result
 *   keeps its message (and its call id) and only its content changes.
 *
 * HOW THE REQUEST IS REWRITTEN (measured, see SEAM.md)
 *   llm/stream is a cordis waterfall: (options, next). Two verified facts decide it:
 *     1. options is DEEPLY FROZEN and next() takes NO arguments -- the 'modified copy
 *        passed to next(...)' shape is impossible;
 *     2. inside the listener 'this' IS the LlmRuntime, so the rewrite is dispatched
 *        through this.adapterStream(modifiedOptions).
 *   Consequence: returning without calling next() skips listeners registered AFTER
 *   this one, so this listener must stay innermost (loaded last).
 *
 * EVERY MARK IS APPLIED, not just the newest. Applying only the newest un-sweeps the
 * previous item on the very next request (measured): the screenshots come back and the
 * prefix changes twice.
 *
 * THE WHOLE MECHANISM DEPENDS ON THE MODEL CALLING finish_task (measured failure: a
 * 13-hour, 263-step session called it zero times and saved nothing). 0.1.3 makes that
 * call hard to miss, on three levels:
 *   - a stable system-prompt section that states when an item ends (static text, so it
 *     stays in the cached prefix);
 *   - a runtime-context snapshot that shows, on every request, what a finish_task now
 *     would clean (this is per-request state, so it belongs in systemPrompt.context,
 *     not in a section: a changing section re-sends the whole system prompt);
 *   - finish_task({}) as a pure query, so the model can ask instead of guessing.
 *
 * FAIL-OPEN
 *   Every branch is wrapped: any error and the untouched next() runs exactly once.
 */

import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { createAuditLog } from './log.js'
import { createMarkStore } from './marks.js'
import {
  attachHint,
  claimWindow,
  DEFAULTS,
  contentBytes,
  orphanedResults,
  pendingHint,
  pendingResults,
  planRewrite,
  reminderText,
  toolNamesByCallId,
  resolveConfig,
} from './rewrite.js'
import { formatBytes, formatTokens } from './format.js'
import { handleReportRequest } from './report.js'
import { clampText } from './text.js'

export const name = 'dsh-task-sweep'

const TOOL = 'finish_task'
const VERSION = '0.2.7'

// The summary is stored, logged and later written back into the history as
// '[已完成] <summary>', so this cap must never split a surrogate pair: a lone high
// surrogate in the history made the endpoint reject EVERY later request (400) with
// no way to recover. clampText cuts on a character boundary and then scrubs.
const SUMMARY_CODE_UNITS = 300

// Prompt placement: after the other Deep PTC sections (ssh 10191, lab 10192,
// compatibility 10194, reachability 10195), and after the tool-recovery context (122).
const SECTION_NAME = 'dsh-task-sweep:finish-task'
const SECTION_ORDER = 10196
const CONTEXT_NAME = 'dsh-task-sweep:pending'
const CONTEXT_ORDER = 123

// Static on purpose: with the in-history system prompt route, changing a section
// re-appends the WHOLE prompt to the history. This text must never depend on
// per-request state; the pending counts go through systemPrompt.context instead.
const SECTION_TEXT = [
  '## Closing an item: finish_task',
  'This session folds finished work out of later requests. ONE ITEM = ONE VERIFIED STEP, not a whole task: a test run that came back green, a diagnosis that reached a conclusion, a file read and then edited and verified. Once the conclusion is in your own words, the raw output that produced it is dead weight.',
  '- Fold after EACH verified step, before starting the next one. Example: `npm test` returning 65/65 green IS an item -- call finish_task({ summary: "测试 65/65 全绿" }) right away. A red run is not an item yet: fix it, verify again, then fold both runs together.',
  '- Desktop and GUI work: one verified screen change (a click, a typed field, a navigation) is one item. A 2560x1600 screenshot costs about 5.5k tokens in every later request; eight of them outweigh everything else in the conversation.',
  '- finish_task replaces the tool results produced since your previous mark with that one summary line in every later request. The session log is never modified and the current item\'s results are never touched.',
  '- Anything re-obtainable is worth folding: re-read a file, re-run a command. Screenshots and one-off outputs are not re-obtainable, so the newest image is kept; pass keep:true when the user asked to preserve evidence.',
  '- Folded originals are written to disk before they leave the request: the receipt prints their path and `read` gets them back. Re-running a tool is the fallback, not the first move (if no path is printed, spill is off or the write failed).',
  // 0.2.7: the model will meet {"_swept":"[参数已折叠] ..."} in its own history. One line saying
  // what it is costs ~200 B per request in apply mode and saves the turn it would otherwise
  // spend hunting code that is deliberately gone.
  '- A finished item also replaces the CODE of the run_code calls inside it with {"_swept":"[参数已折叠] ..."}. That is expected: the code already ran, its outcome is in the result, and the spill file named in the receipt holds the original.',
  '- The summary is one plain sentence with the conclusion; there is no need to record a re-run recipe.',
  '- Do not save folding for the end of the task: a long task with a single mark at the very end saves nothing while it runs.',
  '- finish_task with no summary only reports what is still pending; it closes nothing. Always pass an OBJECT: finish_task({ summary: "..." }) — a bare string is rejected with a warning, not silently accepted.',
].join('\n')

// 0.2.6 (plan task 8): observe mode never folds anything, so the nine rules above are a
// manual for a machine that is switched off — ~500 tokens every request. One line saying
// what is actually happening beats both the manual and silence: the tool is resident, so
// the model sees finish_task and would otherwise guess.
const SECTION_TEXT_OBSERVE = [
  '## finish_task (observe mode)',
  'Nothing is collapsed here: finish_task({}) only reports what folding would save.',
].join('\n')

const textBlocks = (value) => [{ type: 'text', text: String(value) }]

function defaultLogDir() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'storages', 'task-sweep')
}

// formatBytes / formatTokens live in ./format.js: the handoff ledger reports the same
// numbers these receipts print, and two copies of that arithmetic would drift.

export function apply(ctx, config) {
  const cfg = resolveConfig(config)
  const dir = cfg.logDir.length > 0 ? cfg.logDir : defaultLogDir()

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
  const safe = String(sessionId).replace(/[^A-Za-z0-9_.-]/g, '_')
  return join(dir, 'reasoning-' + safe + '.json')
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
    const safe = String(sessionId).replace(/[^A-Za-z0-9._-]+/g, '_')
    return join(dir, 'spill', safe)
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
  // What a finish_task right now would clean: the same planning code the rewrite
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
      return planRewrite(messages, [...store.list(sessionId), mark], cfg, { mode: 'observe' }).stats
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
  // In Deep PTC it is the nested finish_task dispatch printed into the run_code result, so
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
        if (name !== TOOL) continue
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
        // Flat hosts expose the receipt as its own result: it can never be work to fold.
        // (Deep PTC hides it inside a run_code payload; 0.1.16 discounts that case instead,
        // because that result may also carry real output.)
        else if (contentText(message).startsWith('已完成：')) keep = false
      }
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
  // finish_task. The runtime-context provider reads this instead of deriving the whole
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

  try {
    ctx.inject(['systemPrompt'], (scope) => {
      try {
        const prompt = scope?.systemPrompt
        if (!prompt || typeof prompt.section !== 'function') return
        // cfg is resolved once at mount, so this is a per-session constant: no flip-flop,
        // no rewritten runtime-context snapshot (the 0.1.15 warning was about prompt.context).
        const section = cfg.mode === 'observe' ? SECTION_TEXT_OBSERVE : SECTION_TEXT
        prompt.section({ name: SECTION_NAME, order: SECTION_ORDER, text: section })
        // 0.1.15: off unless asked for. A section that appears and disappears with every
        // fold rewrites the runtime-context snapshot, and that snapshot is re-sent whole.
        if (cfg.contextReminder === true && typeof prompt.context === 'function') {
          prompt.context({ name: CONTEXT_NAME, order: CONTEXT_ORDER, text: contextText })
        }
      } catch (error) {
        pluginLog.warn('register system prompt', error)
      }
    })
  } catch (error) {
    pluginLog.warn('inject systemPrompt', error)
  }

  // -------------------------------------------------------------------------
  // The one tool: declare that one item is finished (or ask what is pending).
  // -------------------------------------------------------------------------
  try {
    ctx.inject(['tools'], (scope) => {
      scope.tools.register({
        name: TOOL,
        // Deep PTC hides external plugin tools behind its compact catalog unless the
        // definition opts in: without this the model never sees finish_task in a fresh
        // session (it would have to find it through deep_ptc_tools first). Cost: the
        // full schema ships with every request (~245 tokens).
        resident: true,
        // 0.2.6 (plan task 8): in observe mode the long description describes a collapse that
        // never happens. Shorter and true beats longer and false; apply keeps the original text.
        description: cfg.mode === 'observe'
          ? 'Declare that ONE item of the current task is finished. This session is in OBSERVE mode: '
            + 'nothing is collapsed and every request is sent unchanged -- the call measures what folding '
            + 'would save and records the mark. Always call it with an OBJECT: finish_task({ summary: "..." }).'
          : 'Declare that ONE item of the current task is finished, so its intermediate tool results '
          + '(screenshots in particular) are replaced by one summary line in every later request. '
          + 'Call it after EACH verified step -- a green test run, a concluded diagnosis, a verified edit -- '
          + 'before starting the next one. Desktop/GUI tasks MUST call it after each verified screen '
          + 'change: screenshots are the bulk of the context, so every closed item saves real tokens. '
          + 'Marking an item folds everything produced for it, file contents you read included, so do not mark '
          + 'an item you are still working on (a re-read costs one step; a stale file printout costs every later request). '
          + 'Call it with no summary to see what is pending '
          + '(it closes nothing). The session log is never modified; only later requests change. '
          + 'Pass keep:true to close the item without sweeping it. Always call it with an OBJECT: '
          + 'finish_task({ summary: "..." }) — a bare string is reported back as a malformed call.',
        parameters: {
          type: 'object',
          properties: {
            summary: {
              type: 'string',
              description: 'One plain sentence describing what this finished item accomplished. This line is what remains visible later. Omit it (empty call) to only ask what is pending.',
            },
            keep: {
              type: 'boolean',
              description: 'Close the item but keep its results in later requests (e.g. the user asked to preserve evidence). Default false.',
            },
            includePrevious: {
              type: 'boolean',
              description: 'Also claim results produced BEFORE the latest user message — the usual shape after a long task followed by a follow-up question. It reaches back at most one user message, never into an earlier topic. Default false.',
            },
            snoozeTurns: {
              type: 'number',
              description: 'Ask for N quiet turns: results worth keeping for the next step stay pending, but the reminder stops nagging until the count runs out (ceiling ' + 'configured by snoozeMaxTurns). Use it instead of endless keep:true when you expect to need the material soon, never to silence a pile you should fold.',
            },
          },
          additionalProperties: false,
        },
        isConcurrencySafe: () => false,
        output: {
          schema: { type: 'string' },
          render: (_args, value) => textBlocks(value ?? ''),
        },
        async execute(args, exec) {
          // EVERY fold reply is remembered, whichever return path produced it: it comes back
          // in the next request inside the run_code result and must never be counted as
          // pending work. Measured live: only the main path used to store its receipt, so a
          // fold that landed on "本项没有新的工具结果" made the next request nag "1 条/123B"
          // about the receipt alone.
          const reply = await this.foldTask(args, exec)
          if (typeof reply === 'string' && reply.includes('已完成：')) {
            const sid = exec?.agent?.session?.id
            rememberReceipt(typeof sid === 'string' ? sid : null, reply)
          }
          return reply
        },

        async foldTask(args, exec) {
          // The call form is part of the contract: PTC passes whatever the program wrote,
          // and a bare string used to be read as an empty query and silently became a no-op
          // (measured: a 66-step task, 34 screenshots, 10.6 MB left unswept).
          let summaryInput = ''
          let argWarning = ''
          if (typeof args === 'string') {
            summaryInput = args.trim()
            argWarning = '参数是字符串，正确形态是 finish_task({ summary: "一句话摘要" })；本次已按摘要处理。'
          } else if (args !== null && typeof args === 'object') {
            if (typeof args.summary === 'string') summaryInput = args.summary.trim()
            else if (typeof args.summary === 'number') summaryInput = String(args.summary)
            else if (typeof args.text === 'string') {
              summaryInput = args.text.trim()
              argWarning = '参数用了 text，正确字段是 summary；本次已按摘要处理。'
            }
          }
          const rawSummary = summaryInput
          const keep = args?.keep === true
          const includePrevious = args?.includePrevious === true
          let warnPrefix = argWarning.length > 0 ? '⚠️ ' + argWarning + '\n' : ''
          let snoozeNote = ''
          const session = exec?.agent?.session
          const sessionId = typeof session?.id === 'string' && session.id.length > 0 ? session.id : null
          if (sessionId === null) {
            return TOOL + ': 拿不到当前会话 id，未记录边界（标记必须与请求的 sessionId 一致才能生效）。'
          }

          // 0.2.5: "I will need this later — do not nag me for a few turns." The only bounded
          // alternative to keep:true (permanent) or ignoring the nudge (no outlet at all).
          // The turns live beside the marks, so they survive a restart and expire by
          // themselves; the ceiling exists so this cannot become "never nag again".
          const snoozeAsked = Number(args?.snoozeTurns)
          if (Number.isFinite(snoozeAsked) && snoozeAsked > 0) {
            const asked = Math.trunc(snoozeAsked)
            const capped = Math.min(cfg.snoozeMaxTurns, asked)
            const left = store.setSnooze(sessionId, capped)
            snoozeNote = '（已静默 ' + left + ' 轮：期间不再催促，到期自动恢复'
              + (capped < asked ? '；上限 ' + cfg.snoozeMaxTurns + ' 轮' : '') + '）\n'
            logFor(sessionId).write('snooze', { turns: left, asked })
            warnPrefix = snoozeNote + warnPrefix
          }

          let messages = []
          try {
            const derived = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : []
            messages = Array.isArray(derived) ? derived : []
          } catch (error) {
            pluginLog.warn('deriveMessages', error)
          }
          if (messages.length === 0) {
            return TOOL + ': 读不到当前会话的消息，未记录边界。'
          }

          if (argWarning.length > 0) logFor(sessionId).write('coerce-args', { message: argWarning })
          const found = pendingOf(messages, sessionId, { ignoreUserBoundary: includePrevious })

          // An empty call is a query, not a mark: report what is pending and change nothing.
          if (rawSummary.length === 0) {
            rememberPending(sessionId, found.boundaryLost ? null : pendingCounts(found))
            logFor(sessionId).write('peek', {
              results: found.pending.results,
              images: found.pending.images,
              sweepable: found.stats?.cleaned ?? 0,
              saveBytes: found.stats?.saveBytes ?? 0,
              boundaryLost: found.boundaryLost,
            })
            if (found.boundaryLost) {
              return warnPrefix + TOOL + ' 待清：上一项的边界已随历史重建消失，下一次带 summary 的调用只重置边界、不清理任何结果。'
            }
            if (found.stats !== null && found.stats.cleaned > 0) {
              return warnPrefix + TOOL + ' 待清：' + found.stats.cleaned + ' 条结果 / ' + found.stats.cleanedImages
                + ' 张截图可以清掉，约 ' + formatBytes(found.stats.saveBytes) + ' ≈ ' + formatTokens(found.stats.saveTokens)
                + '（其中图片 ' + formatTokens(found.stats.saveImageTokens) + '）。'
                + '现在带上 summary 调用就会结束这一项并清掉它们。'
            }
            if (found.pending.results > 0) {
              return warnPrefix + TOOL + ' 待清：本项已有 ' + found.pending.results + ' 条结果（约 '
                + formatBytes(found.pending.bytes)
                + '），但都低于清理门槛（minBytes / cleanLargeText），现在调用不会折叠内容；'
                + '带上 summary 调用仍会记下边界，之后到达的结果才好归到下一项。'
            }
            const errorResults = found.pending.errorResults ?? 0
            if (errorResults > 0) {
              // A failed result is kept as evidence on purpose, so with the default policy no
              // fold will ever release it. Blaming minBytes here was measurably wrong: an
              // error-only item of 176 KB was reported as "都低于清理门槛".
              // 0.2.5: under foldErrors:'onFinish' the very next call DOES fold them, so the
              // reply must not keep claiming the opposite.
              if (cfg.foldErrors === 'never') {
                return warnPrefix + TOOL + ' 待清：本项没有可折的结果，但留着 ' + errorResults
                  + ' 条失败的工具结果（约 ' + formatBytes(found.pending.errorBytes ?? 0) + '）。'
                  + '失败结果是证据，插件不会折叠它；需要就留着，这一项不用为它收尾。'
              }
              return warnPrefix + TOOL + ' 待清：本项只有 ' + errorResults
                + ' 条失败的工具结果（约 ' + formatBytes(found.pending.errorBytes ?? 0) + '）。'
                + (cfg.foldErrors === 'always'
                  ? '当前 foldErrors=always：它们和普通结果一样处理。'
                  : '当前 foldErrors=onFinish：带上 summary 收尾这一项时，它们会跟这项一起折掉，原文照旧进 spill。')
                + '现在带上 summary 调用就会收掉它们。'
            }
            {
              // Nothing in the default window. Older work may still be sitting behind the
              // latest user message; naming it is honest, claiming it would be a lie.
              const orphaned = orphanedResults(messages, { claimed: store.claimedKeys(sessionId) })
              if (orphaned.entries.length > 0) {
                return warnPrefix + TOOL + ' 待清：默认范围内没有可收尾的结果，但最近一条用户消息之前还有 '
                  + orphaned.entries.length + ' 条（约 ' + formatBytes(orphaned.bytes) + '）没有边界锚点，'
                  + '无法安全收尾（会被误标成这一项）；需要就重读 / 重跑。'
              }
            }
            return warnPrefix + TOOL + ' 待清：这一项还没有工具结果，或者都已收尾。'
          }

          const summary = clampText(rawSummary, SUMMARY_CODE_UNITS)

          if (found.boundaryLost) {
            // The previous boundary vanished (compaction rebuilt the history). Do not
            // guess: reset the boundary at the newest result and claim nothing.
            const mark = {
              v: 1,
              sessionId,
              at: Date.now(),
              summary,
              keep,
              resultKeys: [],
              lastCallId: found.pending.lastCallId,
              trimmed: 0,
              images: 0,
              bytes: 0,
              mode: cfg.mode,
            }
            store.add(mark)
            logFor(sessionId).write('mark', {
              summary, keep, results: 0, images: 0, bytes: 0, boundaryLost: true, trimmed: 0,
            })
            rememberPending(sessionId, null)
            return warnPrefix + '已完成：' + summary + '（上一项的边界已随历史重建消失，本次只重置边界，不清理任何结果）'
          }

          // 0.2.5 (foldErrors:'onFinish'): a failed result that belongs to THIS item folds
          // with it -- finishing the item is the caller saying the pit has been absorbed.
          // The scan cannot decide that (nothing owns the result until now), so it happens
          // here, in window order, and only for the policies that allow it.
          if (cfg.foldErrors !== 'never' && Array.isArray(found.pending.errors)) {
            const owned = new Set(found.entries.map((entry) => entry.key))
            for (const errorEntry of found.pending.errors) {
              // 'always' already put these into entries; the key set dedupes them. The
              // 'foldable' flag the scan set is about ownership BEFORE this call, so it
              // cannot gate the merge here -- that is exactly what this block decides.
              if (!errorEntry || owned.has(errorEntry.key)) continue
              owned.add(errorEntry.key)
              found.entries.push(errorEntry)
            }
            found.entries.sort((a, b) => (a.originalIndex ?? a.index) - (b.originalIndex ?? b.index))
          }

          // Safety valve: one mark may never reach back arbitrarily far. A model that
          // skips finish_task for a few items would otherwise sweep the whole turn.
          let entries = found.entries
          const trimmed = Math.max(0, entries.length - cfg.maxResultsPerMark)
          if (trimmed > 0) entries = entries.slice(trimmed)

          // Counters describe the set that is actually claimed, never the trimmed part.
          const keys = entries.map((entry) => entry.key)
          const images = entries.reduce((sum, entry) => sum + entry.images, 0)
          const bytes = entries.reduce((sum, entry) => sum + entry.bytes, 0)
          const mark = {
            v: 1,
            sessionId,
            at: Date.now(),
            summary,
            keep,
            resultKeys: keys,
            lastCallId: found.pending.lastCallId,
            trimmed,
            images,
            bytes,
            mode: cfg.mode,
            swept: null,
          }
          // What the sweep will actually remove in a later request: keepRecent* keeps the
          // newest images, and a newer item releases an image an older one had to keep, so
          // this is computed against every mark of the session (see previewSweep).
          const preview = previewSweep(messages, sessionId, mark)
          mark.swept = preview === null ? null : {
            results: preview.cleaned,
            images: preview.cleanedImages,
            bytes: preview.saveBytes,
            tokens: preview.saveTokens,
          }
          store.add(mark)
          logFor(sessionId).write('mark', {
            summary,
            keep,
            results: keys.length,
            images,
            bytes,
            boundaryLost: false,
            trimmed,
            sweptResults: preview?.cleaned ?? 0,
            sweptImages: preview?.cleanedImages ?? 0,
            saveBytes: preview?.saveBytes ?? 0,
            saveTokens: preview?.saveTokens ?? 0,
            saveImageTokens: preview?.saveImageTokens ?? 0,
            saveTextTokens: preview?.saveTextTokens ?? 0,
          })
          // The whole item is claimed now, so nothing is pending until new results arrive.
          rememberPending(sessionId, null)
          hintStreak.delete(sessionId)

          const defaultStart = claimWindow(messages, store.boundary(sessionId)).startIndex
          const acrossUser = includePrevious
            ? entries.reduce((sum, entry) => sum + (entry.index < defaultStart ? 1 : 0), 0)
            : 0

          if (keep) {
            return warnPrefix + '已完成：' + summary + '（keep:true，本项 ' + keys.length + ' 条结果保留不清理）'
          }
          if (keys.length === 0) {
            const orphaned = orphanedResults(messages, { claimed: store.claimedKeys(sessionId) })
            if (orphaned.entries.length > 0) {
              return warnPrefix + '已完成：' + summary + '（本项没有新的工具结果；另有 '
                + orphaned.entries.length + ' 条更早的结果（约 ' + formatBytes(orphaned.bytes)
                + '）缺少边界锚点、无法安全收尾，需要就重读 / 重跑）'
            }
            return warnPrefix + '已完成：' + summary + '（本项没有新的工具结果）'
          }
          // 0.2.7: the same fold also blanks the program bodies of the calls in this item, so the
          // receipt reports both channels -- otherwise the model sees "1 条结果" while ~20 KB of
          // its own programs silently left the request.
          const argsSwept = preview?.argsSwept ?? 0
          const argsBytes = preview?.argsBytes ?? 0
          const foldedParts = []
          if (preview !== null && preview.cleaned > 0) {
            foldedParts.push(preview.cleaned + ' 条结果（' + preview.cleanedImages + ' 张截图 / '
              + (preview.cleaned - preview.cleanedImages) + ' 条文本）')
          }
          if (argsSwept > 0) foldedParts.push(argsSwept + ' 次调用的程序正文')
          const saving = foldedParts.length > 0
            ? '；下次请求预计折掉 ' + foldedParts.join('、') + '，只留摘要，省 '
              + formatBytes(preview?.saveBytes ?? 0) + ' ≈ ' + formatTokens(preview?.saveTokens ?? 0)
              + '；要原文就重读 / 重跑'
            : '；这些结果还不满清理门槛，暂不改请求（边界已记下，只影响以后的结果归到哪一项）'
          const trimmedNote = trimmed > 0
            ? '；另有 ' + trimmed + ' 条更早结果超过单次上限（maxResultsPerMark）未认领，需要就重读 / 重跑'
            : ''
          const effect = (cfg.mode === 'apply' ? saving : '；observe 模式：只统计，不改请求') + trimmedNote
          const across = acrossUser > 0 ? '，其中 ' + acrossUser + ' 条在此前用户消息之前' : ''
          // P2: the originals go to disk first, so the receipt can point at them.
          const spillPath = spillFold(sessionId, summary, entries, messages, mark.at)
          const spillNote = typeof spillPath === 'string' ? '；原文：' + spillPath : ''
          const receipt = warnPrefix + '已完成：' + summary + '（本项 ' + keys.length + ' 条结果 / ' + images
            + ' 张截图' + across + effect + spillNote + '）'
          rememberReceipt(sessionId, receipt)
          return receipt
        },
      })
    })
  } catch (error) {
    pluginLog.warn('register finish_task', error)
  }

  // -------------------------------------------------------------------------
  // Handoff ledger (0.2.6, plan task 7): what this session folded, what each channel
  // saved, what is still pending -- so the next window opens with numbers instead of a
  // 300 KB audit log. Deliberately NOT resident: it is consulted at handoff, not every
  // request, and a resident schema would cost every request to save nothing.
  // -------------------------------------------------------------------------
  try {
    ctx.inject(['tools'], (scope) => {
      scope.tools.register({
        name: 'sweep_report',
        description:
          'Read-only ledger of what this session collapsed, what each channel saved and what is still '
          + 'pending (from the audit log + marks files the plugin wrote). Call it at handoff time to start '
          + 'the next window from numbers; it changes nothing. Use { list: true } to see every session log.',
        parameters: {
          type: 'object',
          properties: {
            list: {
              type: 'boolean',
              description: 'List every session that has an audit log, newest first. Default false.',
            },
            session: {
              type: 'string',
              description: 'Session id to report on. Omit for the current session.',
            },
            file: {
              type: 'string',
              description: 'A log file name inside the plugin storage dir (as shown by { list: true }).',
            },
            json: {
              type: 'boolean',
              description: 'Raw JSON instead of the readable text. Default false.',
            },
          },
          additionalProperties: false,
        },
        isConcurrencySafe: () => true,
        output: {
          schema: { type: 'string' },
          render: (_args, value) => textBlocks(value ?? ''),
        },
        async execute(args, exec) {
          const session = exec?.agent?.session
          const sessionId = typeof session?.id === 'string' ? session.id : ''
          return handleReportRequest({ dir, args, sessionId })
        },
      })
    })
  } catch (error) {
    pluginLog.warn('register sweep_report', error)
  }

  // -------------------------------------------------------------------------
  // The sweep itself: rewrite the outgoing request, never the session.
  // -------------------------------------------------------------------------
  const lastLogged = new Map()

  ctx.on('llm/stream', function taskSweepStream(options, next) {
    let sessionId = null
    let sessionLog = pluginLog
    let handed = false
    const pass = () => { handed = true; return next() }
    try {
      const id = options?.sessionId
      if (typeof id !== 'string' || id.length === 0) return pass()
      sessionId = id
      if (!Array.isArray(options.messages)) return pass()
      // Never rewrite the COMPACTION request: its output replaces the whole history, so
      // feeding it "[已完成] …" markers instead of the real content would summarize the
      // markers and permanently blur what the conversation was about.
      if (options.purpose === 'compaction') return pass()

      // Keep the runtime-context snapshot honest even when no mark exists yet: this is
      // the request the model is about to see, so it is also the newest pending state.
      let hint = ''
      let hintCounts = null
      let hintStreakNow = 0
      try {
        const found = pendingOf(options.messages, sessionId)
        // 0.1.15: a compaction rebuilds the history, so the mark's call id is gone and
        // nothing can be claimed -- but the pile since the last human turn is still real.
        // Answer from that window instead of going silent for the rest of the turn.
        const rawCounts = found.boundaryLost
          ? { results: resultsSinceHumanTurn(options.messages), bytes: 0, images: 0, saveTokens: 0, saveBytes: 0, boundaryLost: true }
          : pendingCounts(found)
        const counts = adjustForOwnReceipt(rawCounts, options.messages, sessionId, found.entries)
        rememberPending(sessionId, counts)
        // 0.1.11: the nudge also rides the newest tool result, in ADDITION to the
        // system-reminder line. Measured: 26 context reminders produced 0 folds in a
        // real 58-step window, so a line the model skims is not enough.
        // 0.1.17 (G23/C15): nag only when a fold would actually RELEASE something. Counting
        // every pending result made the plugin nudge for a single 300 B step, whose fold then
        // released nothing (measured in the replay harness: 7 of 10 folds were empty). The pile
        // still speaks for itself: a few small results that together reach remindMinBytes are
        // exactly what planRewrite now batches, so that nudge is not empty either. The
        // boundaryLost path has no claimable results to preview, so there the count stands.
        if (cfg.mode === 'apply' && nudgeWorthIt(counts, sessionId, { spend: true })) {
          const marksNow = store.list(sessionId).length
          const prev = hintStreak.get(sessionId)
          hintStreakNow = prev !== undefined && prev.marks === marksNow ? prev.count + 1 : 1
          hintStreak.set(sessionId, { marks: marksNow, count: hintStreakNow })
          hint = pendingHint(counts, { streak: hintStreakNow, showSaving: cfg.hintShowSaving === true })
          hintCounts = counts
        } else if (counts === null || counts.results === 0) {
          hintStreak.delete(sessionId)
        }
      } catch (error) {
        pluginLog.warn('pending refresh', error)
      }

      // The hint must survive even when the session has no mark yet -- that is exactly
      // the window that never folds. The rewrite is a copy with one line appended.
      const expose = (messages) => (hint.length > 0 ? attachHint(messages, hint, cfg.foldErrors) : messages)
      // 0.1.24: one record per request, never de-duplicated, so the size the plugin actually
      // sent can be joined with the request's real usage afterwards. 'sweep' is de-duplicated
      // by fingerprint (62 records over 115 requests in a measured window), which makes it
      // useless as a per-request calibration sample. RESULTS L39 explains the join.
      const dispatch = (messages, calibration) => {
        const runtime = this
        if (runtime === null || typeof runtime?.adapterStream !== 'function') {
          sessionLog.write('skip', { reason: 'adapterStream-unavailable' })
          return pass()
        }
        sessionLog.write('dispatch', {
          mode: cfg.mode,
          messages: Array.isArray(messages) ? messages.length : 0,
          results: calibration?.results ?? 0,
          images: calibration?.images ?? 0,
          bytesBefore: calibration?.bytesBefore ?? 0,
          bytesAfter: calibration?.bytesAfter ?? 0,
          saveBytes: calibration?.saveBytes ?? 0,
          saveTokens: calibration?.saveTokens ?? 0,
          reasoning: calibration?.reasoning ?? 0,
          reasoningReset: calibration?.reasoningReset ?? 0,
          // 0.2.7: calls whose program body was replaced by a marker, and the bytes released.
          args: calibration?.args ?? 0,
          argsBytes: calibration?.argsBytes ?? 0,
        })
        if (hint.length > 0) {
          // Observable on disk: the session log cannot show the outgoing copy, so this is
          // the only way to prove the nudge was really sent.
          sessionLog.write('hint', {
            results: hintCounts?.results ?? 0,
            bytes: hintCounts?.bytes ?? 0,
            saveTokens: hintCounts?.saveTokens ?? 0,
            streak: hintStreakNow,
          })
        }
        // adapterStream is a lazy async generator: a synchronous throw here means the
        // dispatch never started, so fail-open to next() is still safe. Only a stream we
        // actually obtained counts as 'handed over'.
        const stream = runtime.adapterStream({ ...options, messages })
        handed = true
        return stream
      }

      const marks = store.list(sessionId)
      sessionLog = logFor(sessionId)
      const retired = store.retiredKeys(sessionId)
      // 0.2.1: the reasoning channel needs no mark, so the plan is computed even for a session
      // that has not closed an item yet.
      const plan = planRewrite(options.messages, marks, cfg, {
        mode: cfg.mode,
        retiredKeys: retired,
        reasoningFrontier: reasoningFrontierOf(sessionId),
      })
      const stats = plan.stats
      const reasoning = stats.reasoningSwept ?? 0
      // 0.2.7: program bodies folded out of this request. A request can carry zero results and
      // still rewrite the prompt this way, so every "is there anything to send?" test below
      // has to include it -- otherwise the fold is computed and then thrown away.
      const args = stats.argsSwept ?? 0
      // 0.2.4: compaction shrinks the window under the persisted frontier, which strands the
      // reasoning channel (frontier > edge forever, nothing folds, and it dies silently --
      // the exact failure RESULTS L41 records). rewrite.js detects and repairs it; logging the
      // reset is what makes the repair observable afterwards.
      const reasoningReset = stats.reasoningReset ?? 0
      // Persist the backlog edge the first time it is computed: from then on the older prefix
      // stays byte-identical between requests and only the tail keeps breaking.
      if (plan.frontier !== undefined) rememberReasoningFrontier(sessionId, plan.frontier)
      const newest = marks.length > 0 ? marks[marks.length - 1] : null

      if (newest === null) {
        if (reasoning > 0 || reasoningReset > 0 || args > 0) {
          return dispatch(expose(plan.messages), {
            results: 0,
            reasoning,
            reasoningReset,
            args,
            argsBytes: stats.argsBytes ?? 0,
            bytesBefore: stats.bytesBefore,
            bytesAfter: stats.bytesAfter,
            saveBytes: stats.saveBytes,
            saveTokens: stats.saveTokens,
          })
        }
        if (hint.length === 0) return pass()
        return dispatch(expose(options.messages))
      }

      if (stats.matched === 0) {
        const fingerprint = ['no-key-match', marks.length, newest.at, reasoning, reasoningReset].join('|')
        if (lastLogged.get(sessionId) !== fingerprint) {
          lastLogged.set(sessionId, fingerprint)
          sessionLog.write('skip', { reason: 'no-key-match', marks: marks.length, newestAt: newest.at, reasoning, reasoningReset })
        }
        // 0.1.13: a mark that no longer matches the request (compaction rebuilt the calls)
        // must not silence the nudge. Before this, every 'no-key-match' request returned
        // here, so the tail hint never went out even though the reminder did.
        if (reasoning > 0 || reasoningReset > 0 || args > 0) {
          return dispatch(expose(plan.messages), {
            results: 0,
            reasoning,
            reasoningReset,
            args,
            argsBytes: stats.argsBytes ?? 0,
            bytesBefore: stats.bytesBefore,
            bytesAfter: stats.bytesAfter,
            saveBytes: stats.saveBytes,
            saveTokens: stats.saveTokens,
          })
        }
        if (hint.length > 0) return dispatch(expose(options.messages))
        return pass()
      }

      const fingerprint = [
        newest.at, marks.length, stats.cleaned, stats.cleanedImages, stats.saveBytes,
        reasoning, reasoningReset, args, cfg.mode, options.purpose ?? '',
      ].join('|')
      if (lastLogged.get(sessionId) !== fingerprint) {
        lastLogged.set(sessionId, fingerprint)
        sessionLog.write(cfg.mode === 'apply' ? 'sweep' : 'observe', {
          summary: newest.summary,
          markAt: newest.at,
          markPreviewBytes: typeof newest.swept?.bytes === 'number' ? newest.swept.bytes : undefined,
          marks: marks.length,
          results: stats.cleaned,
          images: stats.cleanedImages,
          imageBytes: stats.cleanedImageBytes,
          textBytes: stats.cleanedTextBytes,
          bytesBefore: stats.bytesBefore,
          bytesAfter: stats.bytesAfter,
          saveBytes: stats.saveBytes,
          saveTokens: stats.saveTokens,
          saveImageTokens: stats.saveImageTokens,
          saveTextTokens: stats.saveTextTokens,
          reasoning,
          reasoningReset,
          reasoningBytes: stats.reasoningBytes ?? 0,
          // 0.2.7: the program-body channel, reported apart from results/reasoning.
          args,
          argsBytes: stats.argsBytes ?? 0,
          protectedSkipped: stats.protectedSkipped,
          tooSmall: stats.tooSmall,
          referencedSkipped: stats.referencedSkipped ?? 0,
          errorSkipped: stats.errorSkipped,
          unknownToolSkipped: stats.unknownToolSkipped,
          purpose: typeof options.purpose === 'string' ? options.purpose : undefined,
        })
      }

      if (cfg.mode !== 'apply') return pass()
      // 0.1.16: a computed nudge must not be thrown away just because nothing got
      // rewritten this time -- keepRecent / minBytes can hold every matched result, and
      // that "there IS unclaimed work" case is exactly what the nudge is for. Same
      // reasoning as the no-key-match branch above.
      if (stats.cleaned === 0 && reasoning === 0 && args === 0) {
        if (hint.length === 0) return pass()
        return dispatch(expose(options.messages), {
          results: 0,
          bytesBefore: stats.bytesBefore,
          bytesAfter: stats.bytesAfter,
        })
      }

      return dispatch(expose(plan.messages), {
        results: stats.cleaned,
        images: stats.cleanedImages,
        reasoning,
        reasoningReset,
        args,
        argsBytes: stats.argsBytes ?? 0,
        bytesBefore: stats.bytesBefore,
        bytesAfter: stats.bytesAfter,
        saveBytes: stats.saveBytes,
        saveTokens: stats.saveTokens,
      })
    } catch (error) {
      try {
        sessionLog.warn('llm/stream sweep ' + String(sessionId), error)
      } catch {
        // logging must never throw
      }
      if (handed) throw error
      return pass()
    }
  })
}