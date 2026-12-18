/**
 * Module constants shared by the plugin entry and its feature modules.
 *
 * Nothing here depends on a session or a request: the prompt text is static on purpose,
 * because with the in-history system prompt route a changed section re-appends the whole
 * prompt to the history.
 */
import { homedir } from 'node:os'
import { join } from 'node:path'

export const NAME = 'dsh-task-sweep'
export const TOOL = 'fold_step'
// 0.3.5: renamed from finish_task. The old name is still recognized ONLY when
// filtering our own receipts out of requests built from pre-rename history.
export const LEGACY_TOOL_NAMES = Object.freeze(['finish_task'])
export const VERSION = '0.3.14'

// The summary is stored, logged and later written back into the history as
// '[已完成] <summary>', so this cap must never split a surrogate pair: a lone high
// surrogate in the history made the endpoint reject EVERY later request (400) with
// no way to recover. clampText cuts on a character boundary and then scrubs.
export const SUMMARY_CODE_UNITS = 300

// Prompt placement: after the other Deep PTC sections (ssh 10191, lab 10192,
// compatibility 10194, reachability 10195), and after the tool-recovery context (122).
export const SECTION_NAME = 'dsh-task-sweep:finish-task'
export const SECTION_ORDER = 10196
export const CONTEXT_NAME = 'dsh-task-sweep:pending'
export const CONTEXT_ORDER = 123

// 0.3.11: one criterion -- is the original still needed? -- replaces the stage-gated
// wording. Kept static and compressed: the section is re-appended as whole history
// whenever it changes, and every request carries it. Nothing here depends on a
// session or request; pending counts stay out of this text.
export const SECTION_TEXT = [
  '## Folding spent results: run_code → tools.fold_step',
  'Inside run_code, await tools.fold_step(...) folds tool results whose original is no longer needed out of later requests, replacing results since your previous mark with one summary line. It edits only outgoing requests, never the session log.',
  '- Fold as soon as the original is spent. A result you understood at a glance -- a large read whose answer you recorded, an error you diagnosed, a test or screenshot you checked -- can be folded at once. No stage, verification, or reminder has to come first: the criterion is whether you still need the original text, not which tool produced it or what phase you are in.',
  '- Keep the original when you still need it to edit, quote, verify, or use for the next step. If only the newest results are still in use, pass keepRecent:N to leave those N unfolded and fold the older ones; otherwise do not fold yet.',
  '- A pending checkpoint line (a system-injected reminder tagged dsh-task-sweep and beginning with 检查点) is a decision point, not a command: never fold early just to silence it, and not folding is a legitimate answer. But do not hoard spent results until the end either.',
  '- The summary is one plain sentence with facts you may need later: paths and line ranges, seq/step/call ids, counts, test results, error text. A vague note forces a re-read.',
  '- Call forms inside run_code: tools.fold_step({}) only reports what is pending and closes nothing; tools.fold_step({ summary: "..." }) closes the item and folds; { auto: true } writes the summary from the newest run_code description; { keep: true } closes without sweeping; { keepRecent: N } leaves the newest N results unfolded. Always pass an object.',
  '- Original text is first spilled to disk; the receipt prints the path and `read` fetches it back. Re-reading or re-running is the fallback, not the routine.',
  '- In later history a folded call shows {"_swept":"...","code":"[已折叠]"}. That is a placeholder, never a pattern: do not imitate it or omit required arguments.',
  '- Before writing your final answer, fold any spent results still unfolded.',
].join('\n')

// 0.2.6 (plan task 8):// 0.2.6 (plan task 8): observe mode never folds anything, so the nine rules above are a
// manual for a machine that is switched off — ~500 tokens every request. One line saying
// what is actually happening beats both the manual and silence: the tool is resident, so
// the model sees fold_step and would otherwise guess.
export const SECTION_TEXT_OBSERVE = [
  '## tools.fold_step in run_code (observe)',
  'Nothing is folded. In run_code, await tools.fold_step({}) only reports what would be saved.',
].join('\n')

export const textBlocks = (value) => [{ type: 'text', text: String(value) }]

export function defaultLogDir() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'storages', 'task-sweep')
  }

  // formatBytes / formatTokens live in ./format.js: the handoff ledger reports the same
  // numbers these receipts print, and two copies of that arithmetic would drift.
