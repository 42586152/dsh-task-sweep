import { foldTaskWith } from '../fold-boundary.js'
import { TOOL, textBlocks } from '../meta.js'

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
        // 0.3.11: one criterion (is the original still needed?) and a shorter text; the
        // old stage-gated manual is gone. 0.3.13 names the real in-program path without
        // adding a second tool. Static per mode, so it never churns the prefix.
        description: cfg.mode === 'observe'
        ? 'OBSERVE mode: in run_code, await tools.fold_step({}) only reports what folding would save. Nothing is collapsed; requests are unchanged. Pass an object: { summary: "..." }, { auto: true }, or {} to query.'
        : 'In run_code, await tools.fold_step({ summary: "..." }); never call it as a top-level tool. It folds tool results whose original is no longer needed into one summary line; later requests show only that line. Fold a spent result at once -- a large read whose answer you recorded, an error you diagnosed, a screenshot you checked -- with no stage, verification or reminder first; the criterion is whether you still need the original text. Keep the original if you will still edit, quote or verify it: pass keepRecent:N to fold only the older results and leave the newest N unfolded, or do not fold yet (never fold just to silence a checkpoint). Always pass an object: {} only reports what is pending; { summary: "..." } closes the item, its summary carrying exact paths, numbers and test results; { auto: true } writes the summary from the newest run_code description; { keep: true } closes without sweeping. The session log is never modified; originals spill to disk and the receipt prints the path.',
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
              description: 'Leave the newest N results of this item unclaimed so they stay visible for your next step; a later tools.fold_step call in run_code claims them. Use when you still need what you just read or ran. Default 0 (claim all).',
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
          const reply = await foldTaskWith(rt, args, exec)
          if (typeof reply === 'string' && reply.includes('已完成：')) {
            const sid = exec?.agent?.session?.id
            rememberReceipt(typeof sid === 'string' ? sid : null, reply)
          }
          return reply
        },

      })
    })
  } catch (error) {
    pluginLog.warn('register fold_step', error)
  }
}
