/**
 * 0.3.14 candidate: opt-in automatic folding after an explicit, successful
 * Deep PTC task action.
 *
 * Deep PTC writes its task records into the session log before the `task` tool
 * returns (action=progress -> {op:'progress', done:[{id,evidence}]}; action=complete
 * -> {op:'close', closed:{status:'done', title, summary?}}). We never parse
 * receipt wording. A pre-execute watermark plus a final tools/result check lets
 * us require that THIS successful call wrote the record(s) we read, and the
 * text for the automatic summary comes from those records only.
 */
import { foldTaskWith } from '../fold-boundary.js'
import { clampText } from '../text.js'
import { SUMMARY_CODE_UNITS } from '../meta.js'

const TASK_TOOL = 'task'
const TASK_RECORD = 'plugin:dsh-deep-ptc-mode/task'
// A normal progress/complete call writes one record; keep an upper bound so a
// broken producer cannot turn one observation into unbounded work.
const MAX_NEW_RECORDS = 4

/** Stable one-line evidence text; only the model's own words, whitespace collapsed. */
function oneLine(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

export function taskSummaryFromRecords(newRecords, action = 'complete') {
  if (action !== 'progress' && action !== 'complete') return null
  const progress = []
  let closeSummary = ''
  let closedDone = false
  let taskVersion
  for (const event of newRecords) {
    const data = event?.data
    if (data?.op === 'progress' && (action === 'progress' || action === 'complete') && Array.isArray(data.done)) {
      for (const row of data.done) {
        if (!row || typeof row !== 'object') continue
        const id = typeof row.id === 'string' ? row.id : ''
        const evidence = oneLine(row.evidence)
        if (id.length > 0 && evidence.length > 0) progress.push(id + ': ' + evidence)
      }
    } else if (data?.op === 'close' && action === 'complete') {
      const closed = data.closed
      if (closed?.status !== 'done') continue
      closedDone = true
      closeSummary = oneLine(closed.summary)
      if (Number.isSafeInteger(closed.v)) taskVersion = closed.v
    }
  }
  // A complete call is a completion only when its done close was actually committed.
  if (action === 'complete' && !closedDone) return null
  if (closeSummary.length > 0) {
    return { summary: clampText(closeSummary, SUMMARY_CODE_UNITS), source: 'close-summary', taskVersion }
  }
  if (progress.length > 0) {
    return { summary: clampText(progress.join('；'), SUMMARY_CODE_UNITS), source: 'progress-evidence', taskVersion }
  }
  // No evidence or summary in the records: do not invent a summary from a title.
  return null
}

function injectedRecord(event) {
  return event?.type === TASK_RECORD && event?.ignorable === true && event?.data?.v === 1
}

/**
 * Was this session's task card confirmed just before the action? Rebuild only the
 * minimum review state from the durable records: a non-null draft means pending;
 * a close means done/dropped until a later confirm; draft:null clears a canceled draft
 * and leaves the previous confirmation in force. Anything unreadable is a refusal,
 * never an invitation to fold.
 */
export function confirmedBefore(session, beforeSeq) {
  try {
    if (typeof session?.eventAt !== 'function' || !Number.isSafeInteger(beforeSeq)) return false
    // Walk back to the latest meaningful task state without replaying the whole log.
    // Only the latest draft record matters: a draft:null clears an earlier open draft
    // (it must not be mistaken for one), but does not revive a closed task.
    let seenDraft = false
    let latestDraft = null
    for (let seq = beforeSeq - 1; seq >= 0; seq -= 1) {
      const event = session.eventAt(seq)
      if (!injectedRecord(event)) continue
      const data = event.data
      if (data.op === 'draft') {
        if (!seenDraft) { seenDraft = true; latestDraft = data.draft === undefined ? null : data.draft }
        if (latestDraft !== null) return false
        continue
      }
      if (data.op === 'confirm') return latestDraft === null
      if (data.op === 'close') return false
    }
  } catch { return false }
  return false
}

/**
 * Register the opt-in adapter. It never requires Deep PTC to be installed: with
 * no Deep PTC records there is nothing to do, and a missing/malformed event is
 * just an ordinary tools/result to every existing path.
 */
export function registerFoldOnTask(ctx, rt) {
  const { cfg, pluginLog, dir, taskActionFoldOn, logFor } = rt
  if (typeof ctx?.on !== 'function') return
  // sessionId -> { callId, seqAtStart } from the most recent task invocation.
  // Keyed weakly by the live session object: no cross-mount or cross-host state.
  const marks = new WeakMap()

  function handleToolResult(exec, result) {
    try {
      const session = exec?.agent?.session
      // Take and always drop the per-session watermark for any task result, including
      // errors and read-only actions: a stale marker must never authorize another call.
      // Unrelated nested results must not consume the pending task watermark.
      if (exec?.name !== TASK_TOOL) return
      const start = marks.get(session)
      if (session) marks.delete(session)
      if (!taskActionFoldOn() || result?.isError === true) return
      const action = typeof exec?.arguments?.action === 'string' ? exec.arguments.action : ''
      if (action !== 'progress' && action !== 'complete') return
      if (!session || typeof session.id !== 'string' || session.id.length === 0) return
      if (typeof session.deriveMessages !== 'function') return
      // The watermark is recorded before the task tool runs. No watermark (e.g. the
      // adapter was mounted between pre-execute and result, or only a direct execute
      // fixture) means we do not know what this call wrote; do not guess.
      if (!start || start.callId !== exec.callId || !Number.isSafeInteger(start.seq)) return
      // collect only events committed by this successful invocation (start <= seq < now).
      const end = Number.isSafeInteger(session.seq) ? session.seq : null
      if (end === null || end <= start.seq) return
      const fresh = []
      for (let seq = start.seq; seq < end; seq += 1) {
        let event
        try { event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined } catch { event = undefined }
        if (!event || !injectedRecord(event)) continue
        fresh.push(event)
        if (fresh.length >= MAX_NEW_RECORDS) break
      }
      if (fresh.length === 0) return
      if (!confirmedBefore(session, start.seq)) {
        logFor(session.id).write('auto-task', { outcome: 'not-confirmed', action, eventSeq: fresh[fresh.length - 1].seq })
        return
      }
      const summary = taskSummaryFromRecords(fresh, action)
      if (summary === null) {
        logFor(session.id).write('auto-task', { outcome: 'no-summary', action, eventSeq: fresh[fresh.length - 1].seq })
        return
      }
      const messages = session.deriveMessages()
      if (!Array.isArray(messages) || messages.length === 0) return
      const reply = foldTaskWith(rt, { summary: summary.summary }, { agent: exec.agent }, {
        autoTask: {
          action,
          eventSeq: fresh[fresh.length - 1].seq,
          ...(summary.taskVersion === undefined ? {} : { taskVersion: summary.taskVersion }),
          summarySource: summary.source,
        },
      })
      if (typeof reply === 'string') {
        logFor(session.id).write('auto-task', {
          outcome: 'folded', action, eventSeq: fresh[fresh.length - 1].seq,
          summarySource: summary.source,
        })
      }
    } catch (error) {
      // Fail open: an auto-fold failure must never change the task result or the turn.
      try { pluginLog.warn('auto fold on task', error) } catch { /* logging must never throw */ }
    }
  }

  ctx.on('tools/pre-execute', (exec, next) => {
    try {
      if (taskActionFoldOn() && exec?.name === TASK_TOOL && exec.signal?.aborted !== true) {
        const action = typeof exec?.arguments?.action === 'string' ? exec.arguments.action : ''
        const session = exec.agent?.session
        if ((action === 'progress' || action === 'complete') && session && Number.isSafeInteger(session.seq)) {
          marks.set(session, { callId: exec.callId, seq: session.seq })
        }
      }
    } catch (error) { try { pluginLog.warn('task auto pre-execute', error) } catch {} }
    return next()
  })

  ctx.on('tools/result', (exec, result) => {
    handleToolResult(exec, result)
  })
}
