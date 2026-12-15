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
export const VERSION = '0.3.5'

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

// Static on purpose: with the in-history system prompt route, changing a section
// re-appends the WHOLE prompt to the history. This text must never depend on
// per-request state; the pending counts go through systemPrompt.context instead.
export const SECTION_TEXT = [
  '## Closing an item: fold_step',
  'This session folds finished work out of later requests. ONE ITEM = ONE VERIFIED STEP, not a whole task: a test run that came back green, a diagnosis that reached a conclusion, a file read and then edited and verified. Once the conclusion is in your own words, the raw output that produced it is dead weight.',
  '- Fold after EACH verified step, before starting the next one. Example: `npm test` returning 65/65 green IS an item -- call fold_step({ summary: "测试 65/65 全绿" }) right away. A red run is not an item yet: fix it, verify again, then fold both runs together.',
  '- Desktop and GUI work: one verified screen change (a click, a typed field, a navigation) is one item. A 2560x1600 screenshot costs about 5.5k tokens in every later request; eight of them outweigh everything else in the conversation.',
  '- fold_step replaces the tool results produced since your previous mark with that one summary line in every later request. The session log is never modified and the current item\'s results are never touched.',
  '- Anything re-obtainable is worth folding: re-read a file, re-run a command. Screenshots and one-off outputs are not re-obtainable, so the newest image is kept; pass keep:true when the user asked to preserve evidence.',
  '- Folded originals are written to disk before they leave the request: the receipt prints their path and `read` gets them back. Re-running a tool is the fallback, not the first move (if no path is printed, spill is off or the write failed).',
  // 0.3.1: the model meets a placeholder in its own history, and a placeholder is a bad
  // teacher: an earlier version left only {"_swept": ...}, which does not satisfy the tool
  // schema, and history full of those shapes is history full of broken calls to imitate.
  // One short line, saying both what it is and what NOT to do with it.
  '- A finished item replaces the CODE of its run_code calls with {"_swept":"...","code":"[已折叠]"}. That is a placeholder, not a pattern: never imitate it, and never omit required arguments. The code already ran; the result and the spill file hold the outcome.',
  '- The summary is one plain sentence with the conclusion; there is no need to record a re-run recipe.',
  '- Call fold_step({ summary: "..." }) the moment a verified step is complete (a green test run, a concluded diagnosis, a file edited and verified) — do not wait for the end of the task. Before writing your final answer, if any verified step from this turn is still unfolded, call fold_step once now.',
  '- fold_step with no summary only reports what is still pending; it closes nothing. fold_step({ auto: true }) closes the item with an automatic summary when summary is omitted; an explicit summary always wins. Always pass an OBJECT: fold_step({ summary: "..." }) — a bare string is rejected with a warning, not silently accepted.',
].join('\n')

// 0.2.6 (plan task 8): observe mode never folds anything, so the nine rules above are a
// manual for a machine that is switched off — ~500 tokens every request. One line saying
// what is actually happening beats both the manual and silence: the tool is resident, so
// the model sees fold_step and would otherwise guess.
export const SECTION_TEXT_OBSERVE = [
  '## fold_step (observe mode)',
  'Nothing is collapsed here: fold_step({}) only reports what folding would save.',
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
