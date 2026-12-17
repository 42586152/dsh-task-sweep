import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { VERSION } from '../meta.js'
import { attachHint, hintKindFor, pendingHint, planRewrite, shouldEmitHint } from '../rewrite.js'

export function registerStream(ctx, rt) {
  const { cfg, channelsNow, pluginLog, store, reasoningFrontierOf, rememberReasoningFrontier, logFor, adjustForOwnReceipt, pendingOf, pendingCounts, nudgeWorthIt, hintStreak, rememberPending } = rt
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
        // 0.3.9: a lost boundary recovers at the topic floor, so its counts are the same
        // real claimable counts as every other window.
        const rawCounts = pendingCounts(found)
        const counts = adjustForOwnReceipt(rawCounts, options.messages, sessionId, found.entries)
        rememberPending(sessionId, counts)
        // 0.1.11: the nudge also rides the newest tool result, in ADDITION to the
        // system-reminder line. Measured: 26 context reminders produced 0 folds in a
        // real 58-step window, so a line the model skims is not enough.
        // 0.1.17 (G23/C15): nag only when a fold would actually RELEASE something. Counting
        // every pending result made the plugin nudge for a single 300 B step, whose fold then
        // released nothing (measured in the replay harness: 7 of 10 folds were empty). The pile
        // still speaks for itself: a few small results that together reach remindMinBytes are
        // exactly what planRewrite now batches, so that nudge is not empty either. A
        // boundaryLost window now has a real preview and goes through the same gate.
        if (cfg.mode === 'apply' && nudgeWorthIt(counts, sessionId, { spend: true })) {
          const marksNow = store.list(sessionId).length
          const prev = hintStreak.get(sessionId)
          hintStreakNow = prev !== undefined && prev.marks === marksNow ? prev.count + 1 : 1
          hintStreak.set(sessionId, { marks: marksNow, count: hintStreakNow })
          // 0.3.7: a repeated line is pressure, not information. Once a nudge has been
          // ignored, stay silent for a while and only repeat on the geometric schedule
          // (1, 3, 7, 15, ...) -- or again right after the pile changes or a snooze ends.
          if (shouldEmitHint(hintStreakNow)) {
            // 0.3.12: streak picks the fixed wording -- neutral checkpoint at 1, follow-up
            // once ignored checkpoints reach the later backoff slots (3, 7, 15...).
            hint = pendingHint(counts, { streak: hintStreakNow, showSaving: cfg.hintShowSaving === true })
            hintCounts = counts
          }
        } else {
          // Not worth (or snoozed): drop the streak so the next real nudge starts fresh.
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
            // 0.3.12: which fixed wording this line carried, so checkpoint and follow-up
            // conversion can be compared apart; old lines simply have no field.
            hintKind: hintKindFor(hintStreakNow),
            // 0.3.10 (P0): the hint→mark ledger needs to group conversions by the wording
            // that was actually sent. The text is fixed since 0.3.10, so the hash is a
            // wording fingerprint, not a per-request fingerprint; version tells old lines
            // (which never carried a hash) apart from new ones.
            hintHash: createHash('sha256').update(hint).digest('hex').slice(0, 12),
            version: VERSION,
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
      const plan = planRewrite(options.messages, marks, { ...cfg, ...channelsNow() }, {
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
