import { claimWindow, orphanedResults } from '../rewrite.js'
import { formatBytes, formatTokens } from '../format.js'
import { clampText } from '../text.js'
import { TOOL, textBlocks, SUMMARY_CODE_UNITS } from '../meta.js'

/** Collapse whitespace so a tool-call description can serve as a one-line summary. */
function collapseSummaryText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

function findCallBlock(messages, callId) {
  if (!Array.isArray(messages) || typeof callId !== 'string' || callId.length === 0) return null
  for (const message of messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type === 'tool-call' && block.id === callId) return block
    }
  }
  return null
}

/**
 * 0.3.4: the automatic summary for fold_step({ auto: true }).
 * Latest claimed call first; only a run_code call with a non-empty description counts.
 * Anything else falls back to a deterministic sentence, still clamped so it can never
 * leave a lone surrogate in history.
 */
function autoSummaryFor(messages, entries) {
  const fallback = entries.length > 0 ? '自动收尾（' + entries.length + ' 条结果）' : '自动收尾'
  let callId = null
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const candidate = entries[index]?.callId
    if (typeof candidate === 'string' && candidate.length > 0) { callId = candidate; break }
  }
  const block = findCallBlock(messages, callId)
  let description = ''
  if (block?.name === 'run_code') {
    let args = block.arguments
    if (typeof args === 'string') {
      try { args = JSON.parse(args) } catch { args = null }
    }
    if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
      description = collapseSummaryText(args.description)
    }
  }
  const fromDescription = description.length > 0 ? clampText(description, SUMMARY_CODE_UNITS) : ''
  if (fromDescription.length > 0) return fromDescription
  return clampText(fallback, SUMMARY_CODE_UNITS)
}

export function registerFinishTask(ctx, rt) {
  const { cfg, pluginLog, store, logFor, spillFold, previewSweep, rememberReceipt, pendingOf, pendingCounts, hintStreak, rememberPending } = rt
  // -------------------------------------------------------------------------
  // The one tool: declare that one item is finished (or ask what is pending).
  // -------------------------------------------------------------------------
  try {
    ctx.inject(['tools'], (scope) => {
      scope.tools.register({
        name: TOOL,
        // Deep PTC hides external plugin tools behind its compact catalog unless the
        // definition opts in: without this the model never sees fold_step in a fresh
        // session (it would have to find it through deep_ptc_tools first). Cost: the
        // full schema ships with every request (~245 tokens).
        resident: true,
        // 0.2.6 (plan task 8): in observe mode the long description describes a collapse that
        // never happens. Shorter and true beats longer and false; apply keeps the original text.
        description: cfg.mode === 'observe'
        ? 'Declare that ONE item of the current task is finished. This session is in OBSERVE mode: '
        + 'nothing is collapsed and every request is sent unchanged -- the call measures what folding '
        + 'would save and records the mark. Pass auto:true without summary to close with an automatic summary. '
        + 'Always call it with an OBJECT: fold_step({ summary: "..." }).'
        : 'Close ONE truly finished item of the current task, so its intermediate tool results '
        + '(screenshots in particular) are replaced by one summary line in every later request. '
        + 'Call it at each REAL milestone -- an edit applied and verified, a test run green, a diagnosis '
        + 'concluded -- once you no longer need the original text or output to edit, quote or verify. '
        + 'Do not fold a lone read, an intermediate finding or work you will still edit next; but do not '
        + 'hoard completed, verified work until the end of the task either. Marking an item folds everything '
        + 'produced for it by default, file contents you read included. If your next step still needs the '
        + 'newest results you just read or ran, pass keepRecent:N to leave the newest N results of this item '
        + 'unclaimed (they stay visible and a later fold_step claims them); otherwise wait until the item '
        + 'is truly finished. '
        + 'Call it with no summary to see what is pending '
        + '(it closes nothing). The session log is never modified; only later requests change. '
        + 'Pass keep:true to close the item without sweeping it. Always call it with an OBJECT: '
        + 'fold_step({ summary: "..." }) — a bare string is reported back as a malformed call. '
        + 'Pass auto:true when you do not want to write a summary: the plugin uses the newest claimed '
        + 'run_code description, or a deterministic fallback; an explicit summary always wins.',
        parameters: {
          type: 'object',
          properties: {
            summary: {
              type: 'string',
              description: 'One plain sentence describing what this finished item accomplished. This line is what remains visible later. Omit it (empty call) to only ask what is pending; with auto:true, omit it to auto-generate a summary.',
            },
            auto: {
              type: 'boolean',
              description: 'Generate the summary automatically when summary is omitted: uses the newest claimed run_code call\'s description, else a deterministic fallback. An explicit summary always wins. Default false.',
            },
            keep: {
              type: 'boolean',
              description: 'Close the item but keep its results in later requests (e.g. the user asked to preserve evidence). Default false.',
            },
            keepRecent: {
              type: 'number',
              description: 'Leave the newest N results of this item unclaimed so they stay visible for your next step; a later fold_step claims them. Use when you still need what you just read or ran. Default 0 (claim all).',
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
            argWarning = '参数是字符串，正确形态是 fold_step({ summary: "一句话摘要" })；本次已按摘要处理。'
          } else if (args !== null && typeof args === 'object') {
            if (typeof args.summary === 'string') summaryInput = args.summary.trim()
            else if (typeof args.summary === 'number') summaryInput = String(args.summary)
            else if (typeof args.text === 'string') {
              summaryInput = args.text.trim()
              argWarning = '参数用了 text，正确字段是 summary；本次已按摘要处理。'
            }
          }
          const autoRequested = args !== null && typeof args === 'object' && args.auto === true
          const rawSummary = summaryInput
          const keep = args?.keep === true
          const includePrevious = args?.includePrevious === true
          const keepRecentRaw = args !== null && typeof args === 'object' ? Number(args.keepRecent) : 0
          const keepRecentAsked = Number.isFinite(keepRecentRaw) && keepRecentRaw > 0
            ? Math.min(1000, Math.trunc(keepRecentRaw))
            : 0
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
          if (rawSummary.length === 0 && !autoRequested) {
            rememberPending(sessionId, pendingCounts(found))
            logFor(sessionId).write('peek', {
              results: found.pending.results,
              images: found.pending.images,
              sweepable: found.stats?.cleaned ?? 0,
              saveBytes: found.stats?.saveBytes ?? 0,
              boundaryLost: found.boundaryLost,
            })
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

          // Explicit summary (incl. the legacy text / string forms) beats auto. Only a
          // non-empty explicit summary counts as explicit; otherwise auto generates one.
          const explicitSummary = rawSummary.length > 0 ? clampText(rawSummary, SUMMARY_CODE_UNITS) : null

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

          // 0.3.7: keepRecent:N leaves the newest N results of this item unclaimed. Partial
          // claims are the answer to a model that still needs what it just read but also
          // wants to close the older completed part: never a whole-window fold that forces a
          // re-read. At least one result must be claimed so the mark still makes progress.
          let entries = found.entries
          let keptRecent = 0
          let keptRecentBytes = 0
          if (keepRecentAsked > 0 && entries.length > 1) {
            const take = Math.min(keepRecentAsked, entries.length - 1)
            const kept = entries.slice(entries.length - take)
            entries = entries.slice(0, entries.length - take)
            keptRecent = kept.length
            keptRecentBytes = kept.reduce((sum, entry) => sum + (Number(entry?.bytes) || 0), 0)
          }
          // Safety valve: one mark may never reach back arbitrarily far. A model that
          // skips fold_step for a few items would otherwise sweep the whole turn.
          const trimmed = Math.max(0, entries.length - cfg.maxResultsPerMark)
          if (trimmed > 0) entries = entries.slice(trimmed)
          // The boundary must sit at the LAST CLAIMED result, not the newest pending one:
          // with keepRecent the untouched newest results have to be claimable by a later mark.
          let lastClaimedCallId = null
          if (keptRecent > 0) {
            for (let index = entries.length - 1; index >= 0; index -= 1) {
              const candidate = entries[index]?.callId
              if (typeof candidate === 'string' && candidate.length > 0) { lastClaimedCallId = candidate; break }
            }
          }
          const summary = explicitSummary ?? autoSummaryFor(messages, entries)
          const usedAuto = explicitSummary === null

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
            lastCallId: keptRecent > 0 ? lastClaimedCallId : found.pending.lastCallId,
            trimmed,
            images,
            bytes,
            mode: cfg.mode,
            swept: null,
            ...(keptRecent > 0 ? { keptRecent, keptRecentBytes } : {}),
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
          // 0.3.2: the placeholder must be able to point back at the fold target. Compute the
          // spill path BEFORE the mark is persisted, so the pointer survives in the record: a
          // model that reads its own history back sees where the original lives instead of a
          // bare word it can only imitate.
          const spillPath = spillFold(sessionId, summary, entries, messages, mark.at)
          if (typeof spillPath === 'string') mark.spill = spillPath
          // Read the boundary this mark replaces BEFORE store.add() moves it. With
          // includePrevious, acrossUser compares entries against the ordinary window of
          // the OLD boundary; after add() every entry would look older than it.
          const defaultStart = claimWindow(messages, store.boundary(sessionId)).startIndex
          store.add(mark)
          const markLog = {
            summary,
            keep,
            results: keys.length,
            images,
            bytes,
            boundaryLost: found.boundaryLost,
            trimmed,
            sweptResults: preview?.cleaned ?? 0,
            sweptImages: preview?.cleanedImages ?? 0,
            saveBytes: preview?.saveBytes ?? 0,
            saveTokens: preview?.saveTokens ?? 0,
            saveImageTokens: preview?.saveImageTokens ?? 0,
            saveTextTokens: preview?.saveTextTokens ?? 0,
          }
          if (keptRecent > 0) markLog.keptRecent = keptRecent
          if (usedAuto) markLog.auto = true
          logFor(sessionId).write('mark', markLog)
          // The whole item is claimed now, so nothing is pending until new results arrive.
          rememberPending(sessionId, null)
          hintStreak.delete(sessionId)

          // pendingOf may have shifted entries when a flat receipt was dropped; compare
          // in message coordinates so the count does not drift with that filter.
          const acrossUser = includePrevious
          ? entries.reduce((sum, entry) => sum + ((entry.originalIndex ?? entry.index) < defaultStart ? 1 : 0), 0)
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
          const keptNote = keptRecent > 0
            ? '；最新 ' + keptRecent + ' 条结果（约 ' + formatBytes(keptRecentBytes) + '）未认领，留给下一步，之后可再 fold'
            : ''
          const effect = (cfg.mode === 'apply' ? saving : '；observe 模式：只统计，不改请求') + trimmedNote + keptNote
          const across = acrossUser > 0 ? '，其中 ' + acrossUser + ' 条在此前用户消息之前' : ''
          // P2: the originals go to disk first, so the receipt can point at them. The path was
          // computed before store.add() so the mark carries it too; reuse that one.
          const spillNote = typeof spillPath === 'string' ? '；原文：' + spillPath : ''
          const receipt = warnPrefix + '已完成：' + summary + '（本项 ' + keys.length + ' 条结果 / ' + images
          + ' 张截图' + across + effect + spillNote + '）'
          return receipt
        },
      })
    })
  } catch (error) {
    pluginLog.warn('register fold_step', error)
  }
}
