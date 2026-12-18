/**
 * dsh-task-sweep — the pure part.
 *
 * Given the messages of ONE outgoing request and the marks the model declared,
 * decide which tool-result messages can be collapsed into a single line of text,
 * and return a new messages array.
 *
 * Invariants (they are the unit tests):
 *   1. array length and order are unchanged;
 *   2. only tool results are touched, and only their content: role:'tool' messages, and
 *      the user-role results the PTC runtime splices in (source.kind 'ptc-mode'), whose
 *      images have no toolCallId and are matched by their own derived key;
 *   3. every assistant tool-call still has its matching tool result message;
 *   4. non-candidate messages are returned by identity, not copied;
 *   5. the input is never mutated (messages are deep-frozen by the host anyway).
 *
 * ALL marks are applied, never just the newest one. Applying only the newest mark
 * un-sweeps every earlier item on the next request: measured, item 1's five
 * screenshots came back as soon as item 2 was declared. Re-applying every mark is
 * also the cache-correct choice: those exact positions were already rewritten when
 * the mark was made, so the prefix stays byte-identical between requests.
 *
 * Why content-only: the wire protocol requires one tool result per tool call.
 * Deleting a result breaks the pairing; replacing the content keeps it.
 *
 * Why bytes count attachment bytes: an image block is a durable reference
 * ({type:'image', attachment:{bytes,width,height}}), not inline base64, so the JSON
 * length of a screenshot result is ~100-200 bytes while the request payload it
 * projects to is tens of kilobytes.
 */

import { createHash } from 'node:crypto'

import { clampText, sanitizeLoneSurrogates } from './text.js'

export const DEFAULTS = Object.freeze({
  mode: 'observe',
  keepRecentImages: 2,
  keepRecentResults: 2,
  minBytes: 512,
  // 0.1.17 (C15): an item's outputs below minBytes used to be kept forever -- folding one on
  // its own would cost more than it saves. They are released in ONE batch once the pile is
  // worth the marker lines, which is what makes a "close the item" fold non-empty.
  smallBatchBytes: 512,
  // 0.1.18 (P2): folded originals are written to disk so the model can read them back instead
  // of re-running the tool. Rotation by file count keeps the folder bounded.
  spill: true,
  spillMaxBytes: 4 * 1024 * 1024,
  spillKeepFiles: 200,
  // 0.1.11: folding is per verified STEP, not per whole task. Step results are usually a
  // few KB (a test run, a command's output) and never reach largeBytes, so before this
  // switch a fold saved nothing until the end of a big task -- in a single-task window
  // that means no fold at all. cleanAllText folds any text result over minBytes.
  cleanLargeText: false,
  cleanAllText: true,
  largeBytes: 8192,
  // Empty on purpose: a result is folded because its ITEM is finished, not because of
  // which tool produced it (file contents you printed are re-readable). Set
  // ['read','write','edit'] to restore the old per-tool protection.
  protectTools: Object.freeze([]),
  logDir: '',
  maxMarksPerSession: 2000,
  maxResultsPerMark: 50,
  // 0.1.11 thresholds: remind as soon as ONE step-sized result is pending. Measured:
  // at 3 results / 4 KB the reminder stayed silent through whole stretches of a real
  // 58-step window, and the model had no idea how much was waiting.
  remindMinResults: 1,
  remindMinBytes: 2048,
  // 0.1.12: a mark is the item boundary, not the user message. A user who steers mid-item
  // used to freeze every result produced before the interjection -- measured 19 results /
  // 29,185 B stranded after one mark and five short user messages. Crossing is safe only
  // when an earlier mark anchors the item; without one, claimWindow still refuses.
  crossUserMessages: true,
  // 0.1.15: the reminder only rides the newest tool result. The runtime-context line
  // made the whole snapshot change every time it appeared or disappeared, and that
  // snapshot sits at the head of the conversation: one change invalidates the prefix.
  contextReminder: false,
  // 0.1.16: the tail line is an instruction, not an invoice. The saving figure changes on
  // every fold, so it made the same nudge look different each time; the receipt still
  // reports it. Flip this to true to get the old wording back.
  hintShowSaving: false,
  skipReferenced: true,
  // 0.3.0: the three fold channels are independent switches, exposed on the plugin's
  // settings page (插件组件页). This one is the original channel: finished items' tool
  // results, images included. Off, that channel neither rewrites nor reports savings, so
  // its reminder goes quiet too; the reasoning and tool-argument channels are unaffected.
  foldToolOutput: true,
  // 0.2.1: earlier turns' thinking is the largest dead mass left. Measured on one 115-request
  // window: reasoning was 96.4% of all assistant bytes and ~47% of that request, and the host
  // replays it to the provider as reasoning_content. The fold keeps the part and its signature
  // and replaces only the text, so the block still lines up with the replayed message.
  foldReasoning: true,
  keepRecentReasoning: 2,
  reasoningMinBytes: 400,
  // Off on purpose. On, a long session's ENTIRE backlog folds in one request: the rewrite
  // starts at the first turn, so the whole prompt cache is thrown away once. Off, only what
  // has expired since the persisted frontier folds, which keeps the old prefix byte-identical
  // and costs one small break near the tail per turn.
  reasoningBacklog: false,
  // 0.2.5: a failed tool result used to be hard-excluded from every fold ("evidence is
  // evidence"), but the caller is the one who knows when the pit has been absorbed.
  // 'onFinish' folds it with the item it belongs to; 'never' is the old behaviour;
  // 'always' treats it like any other result (counted, nudged and folded). See isFoldable.
  foldErrors: 'onFinish',
  // 0.2.5: how many turns fold_step({ snoozeTurns }) may silence the nudge for.
  snoozeMaxTurns: 10,
  // 0.2.7: a historical run_code program body is replayed to the provider verbatim on every
  // request. Measured on a 372-call window: 466 KB of 1,976 KB of request text (23.6%), with a
  // median call at 927 bytes. Once the item those calls belong to is finished the body has
  // done its job, so it is replaced by a one-line marker -- in the SAME fold as that item's
  // results, so the position flips once and never moves again afterwards (see the note on
  // tool-argument folding in planToolFold).
  foldToolArgs: true,
  // 0.3.14 candidate: opt-in automatic boundaries after a successful explicit
  // Deep PTC task action. Default OFF: an existing install behaves exactly as before.
  foldOnTaskAction: false,
  // 0.2.7: only run_code. It is where all the argument bytes live, and it is the one tool whose
  // arguments the plugin may safely blank (the program already ran; its outcome is in the
  // result). A name list would be a knob nobody needs yet.
  foldToolArgsFor: Object.freeze(['run_code']),
  // 0.2.7: below this the marker line costs as much as the body it replaces.
  toolArgsMinBytes: 512,
})

const LIMITS = {
  keepRecentImages: [0, 100],
  keepRecentResults: [0, 100],
  minBytes: [0, 10000000],
  smallBatchBytes: [0, 10000000],
  spillMaxBytes: [0, 200 * 1024 * 1024],
  spillKeepFiles: [1, 100000],
  largeBytes: [0, 100000000],
  maxMarksPerSession: [1, 100000],
  maxResultsPerMark: [1, 10000],
  remindMinResults: [0, 1000],
  remindMinBytes: [0, 10000000],
  keepRecentReasoning: [0, 100],
  reasoningMinBytes: [0, 10000000],
  snoozeMaxTurns: [0, 50],
  toolArgsMinBytes: [0, 10000000],
}

/** Conservative byte estimate for an image whose attachment carries no size. */
const NOMINAL_BYTES_PER_PIXEL = 2

/**
 * Vision tokens are driven by pixels, not by the encoded PNG size. A 2560x1600
 * screenshot is ~5.5k tokens, while its 868 KB PNG would be "290k tokens" at bytes/3 —
 * that estimate is what made observe logs overstate image savings ~27x. 750 px per
 * token is the usual tile-based approximation; fall back to bytes/3 only when the
 * attachment carries no dimensions.
 */
const PIXELS_PER_IMAGE_TOKEN = 750

function clampInt(value, range, fallback) {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(range[1], Math.max(range[0], Math.trunc(n)))
}

/** The accepted values of `foldErrors` (0.2.5), in ascending order of how much folds. */
export const FOLD_ERRORS = ['never', 'onFinish', 'always']

/**
 * May this message be collapsed? ONE predicate for counting, planning and nudging, so the
 * three can never drift apart again (0.2.4 fixed them once by hand: the counter still
 * counted failed results that planToolFold refuses to fold).
 *
 * `owned` says whether the result already belongs to a finished item. 'onFinish' uses it:
 * a failed result folds together with its item (the caller decided the pit is absorbed),
 * never before that.
 */
export function isFoldable(message, foldErrors = 'never', options = {}) {
  if (message?.isError !== true) return true
  if (foldErrors === 'never') return false
  if (foldErrors === 'always') return true
  // 'onFinish'
  return foldErrors === 'onFinish' && options.owned === true
}

/**
 * Unwrap a live ref (a .volatile() field arrives from the Host as one) to its value.
 * Without this, a switch the operator turned OFF would still read as "on" at mount:
 * an object is truthy, and every channel test is a "!== false" test.
 */
export function unwrapLive(value) {
  return value && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
}

export function resolveConfig(input) {
  const raw = input && typeof input === 'object' ? input : {}
  const mode = raw.mode === 'apply' ? 'apply' : 'observe'
  const protectTools = Array.isArray(raw.protectTools)
    ? raw.protectTools.filter((name) => typeof name === 'string' && name.length > 0)
    : [...DEFAULTS.protectTools]
  return {
    mode,
    keepRecentImages: clampInt(raw.keepRecentImages, LIMITS.keepRecentImages, DEFAULTS.keepRecentImages),
    keepRecentResults: clampInt(raw.keepRecentResults, LIMITS.keepRecentResults, DEFAULTS.keepRecentResults),
    minBytes: clampInt(raw.minBytes, LIMITS.minBytes, DEFAULTS.minBytes),
    smallBatchBytes: clampInt(raw.smallBatchBytes, LIMITS.smallBatchBytes, DEFAULTS.smallBatchBytes),
    spill: raw.spill !== false,
    spillMaxBytes: clampInt(raw.spillMaxBytes, LIMITS.spillMaxBytes, DEFAULTS.spillMaxBytes),
    spillKeepFiles: clampInt(raw.spillKeepFiles, LIMITS.spillKeepFiles, DEFAULTS.spillKeepFiles),
    cleanLargeText: raw.cleanLargeText === true,
    cleanAllText: raw.cleanAllText !== false,
    largeBytes: clampInt(raw.largeBytes, LIMITS.largeBytes, DEFAULTS.largeBytes),
    protectTools,
    logDir: typeof raw.logDir === 'string' ? raw.logDir : '',
    maxMarksPerSession: clampInt(raw.maxMarksPerSession, LIMITS.maxMarksPerSession, DEFAULTS.maxMarksPerSession),
    maxResultsPerMark: clampInt(raw.maxResultsPerMark, LIMITS.maxResultsPerMark, DEFAULTS.maxResultsPerMark),
    remindMinResults: clampInt(raw.remindMinResults, LIMITS.remindMinResults, DEFAULTS.remindMinResults),
    remindMinBytes: clampInt(raw.remindMinBytes, LIMITS.remindMinBytes, DEFAULTS.remindMinBytes),
    crossUserMessages: raw.crossUserMessages !== false,
    // 0.1.15: opt-in, because a section that appears and disappears rewrites the whole
    // runtime-context snapshot on every fold.
    contextReminder: raw.contextReminder === true,
    hintShowSaving: raw.hintShowSaving === true,
    skipReferenced: raw.skipReferenced !== false,
    foldToolOutput: unwrapLive(raw.foldToolOutput) !== false,
    foldReasoning: unwrapLive(raw.foldReasoning) !== false,
    keepRecentReasoning: clampInt(raw.keepRecentReasoning, LIMITS.keepRecentReasoning, DEFAULTS.keepRecentReasoning),
    reasoningMinBytes: clampInt(raw.reasoningMinBytes, LIMITS.reasoningMinBytes, DEFAULTS.reasoningMinBytes),
    reasoningBacklog: raw.reasoningBacklog === true,
    foldErrors: FOLD_ERRORS.includes(raw.foldErrors) ? raw.foldErrors : DEFAULTS.foldErrors,
    snoozeMaxTurns: clampInt(raw.snoozeMaxTurns, LIMITS.snoozeMaxTurns, DEFAULTS.snoozeMaxTurns),
    foldToolArgs: unwrapLive(raw.foldToolArgs) !== false,
    // Strict opt-in. Unlike the three long-standing channels (absent = on), an absent
    // or non-true value here is OFF; only `true` (or a live boolean ref holding true) enables it.
    foldOnTaskAction: unwrapLive(raw.foldOnTaskAction) === true,
    // Was silently dropped here: DEFAULTS and planToolArgs read it, but the resolved config
    // never carried it, so a yml that set foldToolArgsFor had no effect at all.
    foldToolArgsFor: Array.isArray(raw.foldToolArgsFor)
      ? raw.foldToolArgsFor.filter((name) => typeof name === 'string' && name.length > 0)
      : DEFAULTS.foldToolArgsFor,
    toolArgsMinBytes: clampInt(raw.toolArgsMinBytes, LIMITS.toolArgsMinBytes, DEFAULTS.toolArgsMinBytes),
  }
}

const utf8 = (text) => Buffer.byteLength(String(text), 'utf8')

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}'
}

export function contentSha8(content) {
  return createHash('sha256').update(canonicalJson(content)).digest('hex').slice(0, 8)
}

/**
 * The identity of one tool result: its call id, and nothing else.
 *
 * It used to be callId + content hash. That hash made every mark permanently
 * unmatchable as soon as the host rewrote a tool result: compaction's
 * tool-result-pruner replaces the content (head + marker + tail) and image-offload
 * swaps image blocks for placeholders. Measured on a real session: right after a
 * compaction, five requests over four hours all reported "no-key-match" and swept
 * zero bytes, while that same session had swept 201,596 B before. A call id survives
 * the rebuild, so it is the only stable part.
 */
export function resultKey(callId) {
  return typeof callId === 'string' && callId.length > 0 ? callId : null
}

export function callIdOf(message) {
  if (message?.role !== 'tool') return null
  const fromTop = message.toolCallId
  if (typeof fromTop === 'string' && fromTop.length > 0) return fromTop
  const fromSource = message.source?.callId
  return typeof fromSource === 'string' && fromSource.length > 0 ? fromSource : null
}

/**
 * Deep PTC lifts images out of the tool-result channel: a screenshot arrives as a
 * user-role message with source.kind 'ptc-mode' (text + image block) and NO
 * toolCallId, so callIdOf() can never see it. It is still a tool result, and it is
 * where nearly all the payload bytes of a desktop task live, so it must be claimable.
 *
 * The key is the message id plus the content hash: identical screenshots (same
 * attachment) must still get one key each, and the key must survive unchanged
 * between the claim (deriveMessages) and the rewrite (llm/stream messages).
 */
export const DERIVED_SOURCE_KIND = 'ptc-mode'

export function isDerivedResult(message) {
  return message?.role === 'user' && message?.source?.kind === DERIVED_SOURCE_KIND
}

export function derivedKey(message) {
  if (!isDerivedResult(message)) return null
  const id = typeof message.id === 'string' && message.id.length > 0 ? message.id : ''
  // Same reason as resultKey: image-offload replaces the image blocks with a
  // placeholder, so a content hash would drift. The message id survives.
  return id.length > 0 ? 'ptc:' + id : 'ptc:sha:' + contentSha8(message.content ?? null)
}

/**
 * Payload bytes of one image block. A durable reference normally carries the real
 * size; when it does not (older attachments, hand-built messages) fall back to a
 * nominal width x height estimate so a screenshot is never treated as ~100 bytes.
 */
export function imageBytesOf(block) {
  const bytes = Number(block?.attachment?.bytes)
  if (Number.isFinite(bytes) && bytes > 0) return bytes
  const width = Number(block?.attachment?.width)
  const height = Number(block?.attachment?.height)
  if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
    return Math.round(width * height * NOMINAL_BYTES_PER_PIXEL)
  }
  return 0
}

/** Pixel-based vision tokens for one image block. */
export function imageTokensOf(block) {
  const width = Number(block?.attachment?.width)
  const height = Number(block?.attachment?.height)
  if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
    return Math.ceil((width * height) / PIXELS_PER_IMAGE_TOKEN)
  }
  return Math.ceil(imageBytesOf(block) / 3)
}

/** Bytes and vision tokens of the image blocks inside one content value. */
export function imageBytesIn(content) {
  if (!Array.isArray(content)) return 0
  let total = 0
  for (const block of content) if (block?.type === 'image') total += imageBytesOf(block)
  return total
}

export function imageTokensIn(content) {
  if (!Array.isArray(content)) return 0
  let total = 0
  for (const block of content) if (block?.type === 'image') total += imageTokensOf(block)
  return total
}

export function contentBytes(content) {
  if (typeof content === 'string') return utf8(content)
  if (!Array.isArray(content)) return 0
  let total = 0
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text') total += utf8(block.text ?? '')
    else if (block.type === 'image') total += imageBytesOf(block)
    else if (block.type === 'file') total += Number(block.attachment?.bytes) || 0
    else total += utf8(canonicalJson(block))
  }
  return total
}

export function countImages(content) {
  if (!Array.isArray(content)) return 0
  let total = 0
  for (const block of content) if (block?.type === 'image') total += 1
  return total
}

/** callId -> tool name, read off the assistant tool-call blocks. */
export function toolNamesByCallId(messages) {
  const names = new Map()
  if (!Array.isArray(messages)) return names
  for (const message of messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type === 'tool-call' && typeof block.id === 'string') {
        names.set(block.id, typeof block.name === 'string' ? block.name : '')
      }
    }
  }
  return names
}

/**
 * Where the current item starts, and whether the previous boundary still exists.
 *
 * An item starts after the last GENUINE user message (source.kind 'user'): injected
 * user-role notices -- repeat-tool reminders, card answers, runtime context -- fire
 * mid-item and must not cut an item in half.
 *
 * 0.3.9: when the previous boundary's call id is gone (compaction rebuilt the history),
 * fall back to that SAME topic floor. boundaryLost stays true as an observable fact, but
 * it must not turn the item into an empty window: before 0.3.9 every caller short-
 * circuited on it, fold_step wrote an empty mark (resultKeys: []) at the newest call
 * and reported "已完成", and the next request still matched nothing. The floor never
 * crosses an older user topic and is the same window a fresh session claims, so it is
 * the safe recovery boundary: the first fold_step claims that window and the next
 * request sweeps it.
 */
export function claimWindow(messages, previousBoundary, options = {}) {
  const list = Array.isArray(messages) ? messages : []
  let lastUserIndex = -1
  let secondLastUserIndex = -1
  for (let i = 0; i < list.length; i += 1) {
    const message = list[i]
    if (message?.role === 'user' && message?.source?.kind === 'user') {
      secondLastUserIndex = lastUserIndex
      lastUserIndex = i
    }
  }
  // ignoreUserBoundary is opt-in (fold_step({ includePrevious: true })): a long item
  // that ran without a mark becomes unreachable the moment the user says anything,
  // which is exactly the "long desktop task, then ask for a summary" workflow.
  //
  // It may cross a user message ONLY when the previous mark still sits inside this
  // topic, i.e. after the user message before the latest one. Without that anchor the
  // crossed region cannot be attributed to this item: measured, a first topic's three
  // screenshots were claimed by the second topic's mark and replaced by ITS summary, so
  // the model could no longer see what those screenshots had been. No mark, no crossing.
  const ignore = options.ignoreUserBoundary === true
  let startIndex = lastUserIndex + 1
  let crossedUser = false
  const previousAt = typeof previousBoundary === 'string' && previousBoundary.length > 0
    ? list.findIndex((message) => callIdOf(message) === previousBoundary)
    : -1
  const boundaryLost = typeof previousBoundary === 'string' && previousBoundary.length > 0 && previousAt < 0
  if (ignore) {
    if (previousAt > secondLastUserIndex) {
      startIndex = Math.max(0, previousAt + 1)
      crossedUser = startIndex <= lastUserIndex
    }
  } else if (typeof previousBoundary === 'string' && previousBoundary.length > 0) {
    if (previousAt >= 0) {
      // 0.1.12: the last mark anchors the item, so its results stay claimable even after
      // the user interjects. A mark-less older topic is still unreachable: no mark, no
      // crossing (see the failure recorded above).
      if (options.crossUserMessages === true) {
        startIndex = Math.max(0, previousAt + 1)
        crossedUser = startIndex <= lastUserIndex
      } else {
        startIndex = Math.max(startIndex, previousAt + 1)
      }
    }
  }
  let lastCallId = null
  if (ignore || boundaryLost) {
    // Keep a usable boundary anyway: the newest result, so the next mark has an anchor.
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const callId = callIdOf(list[index])
      if (callId !== null) { lastCallId = callId; break }
    }
  }
  return { startIndex, boundaryLost, crossedUser, lastCallId }
}

/**
 * Every not-yet-claimed result from startIndex to the end of the request.
 *
 * Keys are added to `claimed` as they are seen, so two results can never share one
 * claim (a repeated identical screenshot still gets its own derived key). Each entry
 * carries its payload split into image and text, because the two are counted in
 * different currencies: bytes for the payload, pixels for vision tokens.
 */
export function scanResults(messages, startIndex, claimed, foldErrors = 'never') {
  const list = Array.isArray(messages) ? messages : []
  const taken = claimed instanceof Set ? claimed : new Set()
  const entries = []
  // Results a fold will never touch, carried separately so callers can name them.
  const errors = []
  let lastCallId = null
  for (let index = Math.max(0, startIndex); index < list.length; index += 1) {
    const message = list[index]
    const callId = callIdOf(message)
    let key = null
    if (callId !== null) {
      lastCallId = callId
      key = resultKey(callId, message.content)
    } else {
      key = derivedKey(message)
    }
    if (key === null || taken.has(key)) continue
    taken.add(key)
    // A failed tool result is evidence the caller may need verbatim, so the default
    // (foldErrors:'never') leaves it alone. What counts as foldable is decided in ONE place
    // (isFoldable) and this scan is the shared accounting for all three users of it, so a
    // count can never promise a fold that the planner refuses. Measured before 0.2.4: an
    // error-only window said "1 条结果（约 176 KB），但都低于清理门槛" -- the wrong reason
    // for a result that is not small -- and an error+ok window made the tail hint claim
    // "2 条/352KB" for the one result a fold could actually release. lastCallId above
    // already ran, so the window still hands the next mark the anchor it needs.
    const bytes = contentBytes(message.content)
    const images = countImages(message.content)
    const imageBytes = imageBytesIn(message.content)
    const imageTokens = imageTokensIn(message.content)
    const textBytes = Math.max(0, bytes - imageBytes)
    // One shape for both channels (0.2.5): with foldErrors !== 'never' a failed result can
    // join the fold, and a half-built entry there turned the byte/image sums into NaN.
    const entry = {
      index,
      key,
      callId,
      bytes,
      images,
      imageBytes,
      textBytes,
      imageTokens,
      textTokens: Math.ceil(textBytes / 4),
    }
    if (message.isError === true) {
      // Scanned before any item owns it: 'onFinish' says "folds with its item", which is
      // decided later (planToolFold/foldTask), so it is not foldable HERE yet.
      const foldable = isFoldable(message, foldErrors, { owned: false })
      errors.push({ ...entry, foldable })
      if (!foldable) continue
    }
    entries.push(entry)
  }
  return { entries, lastCallId, errors }
}

/** One item's worth of results, summed with the image/text split kept apart. */
export function summarizeResults(entries) {
  const list = Array.isArray(entries) ? entries : []
  const total = {
    results: list.length,
    images: 0,
    bytes: 0,
    imageBytes: 0,
    textBytes: 0,
    imageTokens: 0,
    textTokens: 0,
    tokens: 0,
  }
  for (const entry of list) {
    total.images += Number(entry?.images) || 0
    total.bytes += Number(entry?.bytes) || 0
    total.imageBytes += Number(entry?.imageBytes) || 0
    total.textBytes += Number(entry?.textBytes) || 0
    total.imageTokens += Number(entry?.imageTokens) || 0
    total.textTokens += Number(entry?.textTokens) || 0
  }
  total.tokens = total.imageTokens + total.textTokens
  return total
}

/**
 * The claimable results of the current item: claimWindow + scanResults in one call.
 * Returns the window facts too, so callers can report a lost boundary while scanning
 * the recovered topic floor exactly like any other window.
 */
export function pendingResults(messages, options = {}) {
  const window = claimWindow(messages, options.previousBoundary ?? null, {
    ignoreUserBoundary: options.ignoreUserBoundary === true,
    crossUserMessages: options.crossUserMessages === true,
  })
  const scan = scanResults(messages, window.startIndex, options.claimed, options.foldErrors ?? 'never')
  return {
    ...summarizeResults(scan.entries),
    startIndex: window.startIndex,
    boundaryLost: window.boundaryLost,
    lastCallId: scan.lastCallId,
    entries: scan.entries,
    errorResults: scan.errors.length,
    errorBytes: scan.errors.reduce((sum, item) => sum + (Number(item?.bytes) || 0), 0),
    // Kept (0.2.5): with foldErrors !== 'never' the fold itself needs the failed results
    // that belong to the item -- see foldTask, which merges the owned ones in.
    errors: scan.errors,
  }
}

/**
 * Results that sit before the latest user message and were never claimed.
 *
 * They cannot be swept: crossing a user message needs a boundary anchor (see
 * claimWindow), and without one the new item's summary would impersonate them.
 * They are still worth NAMING -- an unreachable 10 MB of screenshots that nobody
 * mentions is exactly the silent failure this plugin exists to avoid.
 */
export function orphanedResults(messages, options = {}) {
  const list = Array.isArray(messages) ? messages : []
  let lastUserIndex = -1
  for (let i = 0; i < list.length; i += 1) {
    const message = list[i]
    if (message?.role === 'user' && message?.source?.kind === 'user') lastUserIndex = i
  }
  if (lastUserIndex <= 0) return { ...summarizeResults([]), entries: [] }
  const scan = scanResults(list, 0, options.claimed, options.foldErrors ?? 'never')
  const entries = scan.entries.filter((entry) => entry.index < lastUserIndex)
  return { ...summarizeResults(entries), entries }
}

export function measureMessages(messages) {
  let bytes = 0
  let imageBytes = 0
  let imageTokens = 0
  let images = 0
  if (Array.isArray(messages)) {
    for (const message of messages) {
      const content = message?.content
      bytes += contentBytes(content)
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === 'image') {
            images += 1
            imageBytes += imageBytesOf(block)
            imageTokens += imageTokensOf(block)
          }
        }
      }
    }
  }
  const textBytes = Math.max(0, bytes - imageBytes)
  const textTokens = Math.ceil(textBytes / 4)
  return { bytes, images, imageBytes, textBytes, imageTokens, textTokens, tokens: textTokens + imageTokens }
}

// The reminder has to be USEFUL, not just present: measured, the old sentence rendered
// as "本项已有未收尾的工具结果：这一项做完了就…" (the size was an empty string below
// 1 MB, leaving a dangling colon) and it never said what "done" means.
//
// It must also stay CACHE-CHEAP: any change re-sends the whole runtime-context snapshot
// (~7.5 KB here, the project cards being most of it). So every number is coarsened into
// a bucket -- results in tens, size in 10 KB / whole MB, tokens in thousands -- and the
// sentence only changes when a bucket is crossed.
function bucketSave(saveTokens) {
  const n = Math.max(0, Number(saveTokens) || 0)
  if (n < 1000) return '数百 token'
  if (n < 5000) return '1k–5k token'
  if (n < 50000) return '1 万级 token'
  return '10 万级 token'
}

/**
 * The one-line runtime reminder. Pure, exported and tested.
 *
 * Design rules, all of them learned from measurements:
 *  - WHEN there is something to save, say it: that is the motivation. The saving is
 *    coarsened into a band; the result COUNT is not mentioned at all. Measured 0.1.9
 *    failure: '几条' became '十来条' mid-item and re-sent the whole snapshot for a word
 *    that says nothing the size band does not already say.
 *  - WHEN there is nothing to save, say as little as possible and make it CONSTANT:
 *    the measurements showed a line that tracked every result re-sent the whole
 *    runtime-context snapshot on 8 consecutive requests of a 15-step task.
 *  - The done-criterion ("output on disk / verified / reported") and the fact that file
 *    contents are folded too live in the STATIC prompt section, where they cost nothing
 *    per request. A reminder only has to say "this is the moment".
 */
export function reminderText(counts) {
  const saveTokens = Number(counts?.saveTokens) || 0
  if (saveTokens <= 0) {
    return '本项有未折结果；原文不再需要就在 run_code 调 tools.fold_step({ summary: "…" })。'
  }
  return '本项有未折结果；原文不再需要就在 run_code 调 tools.fold_step({ summary: "…" })（每轮少约 ' + bucketSave(saveTokens) + '）。'
}

/**
 * The checkpoint that rides on the NEWEST tool result (0.1.11; checkpoint wording 0.3.10).
 *
 * The runtime-context reminder lives in a system-reminder block the model skims past:
 * measured on a real 58-step window, 26 reminders produced 0 fold_step calls while
 * 33 KB of results piled up. This line sits inside the result the model is reading at
 * that moment. Only the last message's outgoing copy changes, so the prefix stays
 * byte-identical, and the line disappears the moment the item is folded.
 *
 * 0.3.10 (report 0.3.9, P1): the tail hint is a milestone CHECKPOINT, not a status count.
 * Measured live: 20 hints went out through 1/3/7/15/31 backoff and 0 became a fold_step
 * call in the following three requests. The old line printed `有未折结果：N 条/X KB`: a
 * status reading the model had to translate into a decision on its own. This string is
 * fixed -- no count, no streak, no saving, no "please". It states the decision once
 * (the original is no longer needed), gives the low-cost object shape of the summary,
 * and the safe alternative (keepRecent:N; not folding is fine). 0.3.11 tightens the
 * criterion to need, not stage, and keeps the hint at the same 100 code units.
 * The NUMBERS still go to the audit log; the gate that decides WHEN to send is unchanged.
 * Probe-only extras: hintShowSaving:true appends the saving, showCounts (argument only)
 * appends the old count/size suffix.
 */
export const CHECKPOINT_HINT = '[dsh-task-sweep] 检查点：看一眼就懂、原文不再需要就在 run_code 调 tools.fold_step({summary:"…"})；还用原文就留着或传 {keepRecent:N}；不折也可以。'

/**
 * 0.3.12: the follow-up wording. The first checkpoint (streak 1) is deliberately neutral:
 * it states that a fold may be due, with no ask. When that neutral line has been seen
 * and ignored into the later backoff slots (streak 3, 7, 15, 31...), the SAME send
 * switches to this fixed line: it asks the model to make the fold decision NOW and
 * spells out the immediate low-cost actions -- fold with a summary or auto, keep the
 * needed originals via keepRecent:N, or defer honestly with snoozeTurns:N. It still
 * prints no count, no streak, no saving and no "已催/请现在收尾"; and it keeps the
 * guardrail that a result still needed must never be folded just to silence a reminder.
 * Fixed text: no per-request churn; the cadence that decides WHEN stays shouldEmitHint.
 */
export const FOLLOWUP_HINT = '[dsh-task-sweep] 催办：现在就做折叠判断——在 run_code 调 tools.fold_step({summary:"…"}) 或 tools.fold_step({auto:true})；还用原文就同法传 {keepRecent:N} 只折旧的，或 {snoozeTurns:N} 晚点再处理；不要为消提醒误折还要用的原文。'

/** Which fixed wording pendingHint() picks at this streak: checkpoint below 3, followup from 3 on. */
export function hintKindFor(streak) {
  const n = Number(streak)
  return Number.isFinite(n) && n >= 3 ? 'followup' : 'checkpoint'
}

export function pendingHint(counts, options = {}) {
  const results = Number(counts?.results) || 0
  // A checkpoint is only about claimable work: nothing pending means no line at all, even
  // when a host asks for counts or savings explicitly.
  if (results <= 0) return ''
  // 0.3.12: first sight is the neutral checkpoint; ignored checkpoints in later backoff slots
  // (streak 3, 7, 15...) carry the follow-up wording. Counts still never pick the wording.
  let text = hintKindFor(options?.streak) === 'followup' ? FOLLOWUP_HINT : CHECKPOINT_HINT
  if (options?.showCounts === true) {
    const bytes = Number(counts?.bytes) || 0
    const size = bytes >= 1024 * 1024
      ? (bytes / (1024 * 1024)).toFixed(1) + 'MB'
      : bytes >= 1024 ? Math.round(bytes / 1024) + 'KB' : Math.round(bytes) + 'B'
    text += '（待折 ' + results + ' 条/' + size + '）'
  }
  if (options?.showSaving === true) {
    const saveTokens = Number(counts?.saveTokens) || 0
    const save = saveTokens >= 1000
      ? '（省 ' + (saveTokens / 1000).toFixed(1) + 'k）'
      : saveTokens > 0 ? '（省 ' + Math.round(saveTokens) + '）' : ''
    text += save
  }
  return text
}

/**
 * 0.3.7: how often the tail hint may repeat for one unchanged mark boundary.
 *
 * `streak` is how many consecutive requests would have carried the hint. Counts and
 * streak are no longer printed (measuring the real session showed the escalating
 * "已催 N 次" turned a status line into pressure), and a line repeated on every single
 * request is what makes a model fold to silence it. Send it at streak 1, 3, 7, 15, 31...
 * (2^k - 1) and stay silent in between; folding resets the streak, while the hint being
 * silent never counts as progress. Pure and exported for tests.
 */
export function shouldEmitHint(streak) {
  if (typeof streak !== 'number') return false
  const n = streak
  if (!Number.isFinite(n) || n < 1 || Math.floor(n) !== n) return false
  return ((n + 1) & n) === 0
}

/**
 * Append `text` to the newest tool result that can still be folded. Returns a copy of
 * the message list; the input is never mutated, and nothing is appended when there is
 * no eligible result (an already-folded or failed result is left alone).
 */
export function attachHint(messages, text, foldErrors = 'never') {
  const list = Array.isArray(messages) ? messages : []
  if (typeof text !== 'string' || text.length === 0) return list
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index]
    if (message?.role !== 'tool') continue
    // Under 'always' a failed result is a normal target; under 'onFinish' it becomes one
    // only after an item owns it, which cannot be true for the tail before fold_step.
    if (!isFoldable(message, foldErrors, { owned: false })) continue
    if (isSweptContent(message.content)) continue
    let content = null
    // Back to the TAIL (0.1.14). Prepending was tried in 0.1.12 for salience, but it makes
    // the nudge look like part of the payload: reading a file's first line showed the hint
    // ahead of its content, and any parser reading the visible text sees it too.
    if (typeof message.content === 'string') content = message.content + '\n\n' + text
    else if (Array.isArray(message.content)) content = [...message.content, { type: 'text', text }]
    if (content === null) continue
    const copy = list.slice()
    copy[index] = { ...message, content }
    return copy
  }
  return list
}

/** Prefix of every folded result: how a later request recognizes one already swept. */
export const SWEPT_MARKER = '[已完成]'

export function isSweptContent(content) {
  if (typeof content === 'string') return content.startsWith(SWEPT_MARKER)
  if (!Array.isArray(content) || content.length !== 1) return false
  const block = content[0]
  return block?.type === 'text' && typeof block.text === 'string' && block.text.startsWith(SWEPT_MARKER)
}

export function sweptText(summary, counts) {
  const head = SWEPT_MARKER
  if (!summary) return head
  const detail = counts && (counts.images > 0 || counts.results > 0)
    ? '（清理 ' + counts.images + ' 张截图 / ' + counts.results + ' 条结果）'
    : ''
  // Last line of defence: this string is written straight into the outgoing
  // history, and a mark file written by an older version can still carry a lone
  // surrogate (see text.js). One such character blocks the whole session.
  return sanitizeLoneSurrogates(head + ' ' + summary + detail)
}

/**
 * Statistics of one request.
 *
 * Bytes and tokens are kept apart for images and text: an image's payload is its PNG
 * size, while its cost in the request is pixels/750. Reporting one blended "tokens"
 * number for both is what let observe logs overstate image savings ~27x (a 868 KB
 * 2560x1600 screenshot is ~5.5k vision tokens, not 290k).
 */
const EMPTY_STATS = Object.freeze({
  candidates: 0, cleaned: 0, cleanedImages: 0, cleanedBytes: 0, cleanedTokens: 0,
  cleanedImageBytes: 0, cleanedTextBytes: 0, cleanedImageTokens: 0, cleanedTextTokens: 0,
  bytesBefore: 0, bytesAfter: 0, saveBytes: 0, saveTokens: 0, saveImageTokens: 0, saveTextTokens: 0,
  protectedSkipped: 0, tooSmall: 0, smallBatched: 0, matched: 0, alreadySwept: 0, errorSkipped: 0, unknownToolSkipped: 0,
  referencedSkipped: 0,
  // 0.2.1: thinking folded out of the request (parts replaced, bytes released).
  reasoningSwept: 0, reasoningBytes: 0, reasoningTokens: 0,
  // 0.2.7: historical run_code bodies replaced by a one-line marker. Reported separately from
  // the result channel because the saved bytes come out of assistant tool-call blocks, not out
  // of tool results -- a receipt that merged them would misattribute the saving.
  argsSwept: 0, argsBytes: 0, argsTokens: 0,
})

const normalizeTool = (name) => String(name).trim().toLowerCase()

// 0.1.20 (P3): a result that a later message points at is still in use. Folding it would
// replace the very payload that sentence refers to with a one-line summary and force a re-run,
// so it is skipped and the skip is counted. Only absolute paths and long ids count as a
// reference: common words appear everywhere and would freeze folding entirely.
// A regex over a multi-KB tool result blew the stack during development (RangeError: maximum
// call stack), and a crash here would take down the whole request. Tokenising by hand is
// linear, can be capped, and cannot backtrack.
const MAX_SCAN = 16000
const SPLIT_ON = /[\s"'<>|，。；：、【】（）()\[\]]+/

function plainText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string') text += part.text + '\n'
  }
  return text
}

function referenceTokens(text) {
  const tokens = new Set()
  for (const raw of text.slice(0, MAX_SCAN).split(SPLIT_ON)) {
    if (raw.length < 8 || raw.length > 260) continue
    const isPath = raw.length >= 10 && raw[1] === ':' && (raw[2] === '\\' || raw[2] === '/')
    const isId = raw.length >= 16 && /^[A-Za-z0-9_-]+$/.test(raw)
    if (isPath || isId) tokens.add(raw)
  }
  return [...tokens]
}

/** Assistant/user text newer than the folded results, i.e. the only place a reference can be. */
function spokenTexts(list) {
  const spoken = []
  for (let index = 0; index < list.length; index += 1) {
    const message = list[index]
    if (message?.role !== 'assistant' && message?.role !== 'user') continue
    const text = plainText(message)
    if (text) spoken.push({ index, text })
  }
  return spoken
}

function isReferencedLater(candidate, list, spoken) {
  const tokens = referenceTokens(plainText(list[candidate.index]))
  if (tokens.length === 0) return false
  for (const entry of spoken) {
    if (entry.index <= candidate.index) continue
    for (const token of tokens) if (entry.text.includes(token)) return true
  }
  return false
}

/**
 * Build the sweep plan for one request.
 *
 * @param messages - the outgoing request messages (never mutated).
 * @param marksOrMark - every mark of this session (a single mark is accepted too).
 * @param config - resolved config.
 * @param options - { mode, retiredKeys }: mode overrides config.mode; retiredKeys stay
 *   swept even after their mark was evicted from memory.
 * @returns { messages, stats, cleaned }
 */
function planToolFold(messages, marksOrMark, config, options = {}) {
  const mode = options.mode ?? config?.mode ?? 'observe'
  const list = Array.isArray(messages) ? messages : []
  const marks = Array.isArray(marksOrMark) ? marksOrMark : (marksOrMark ? [marksOrMark] : [])
  const empty = { messages, stats: { ...EMPTY_STATS }, cleaned: [], owners: new Map() }
  const retired = options.retiredKeys instanceof Set ? options.retiredKeys : new Set()
  if (list.length === 0) return empty
  if (marks.length === 0 && retired.size === 0) return empty

  // key -> the mark that owns it (first declaration wins)
  const owners = new Map()
  for (const mark of marks) {
    if (mark?.keep === true || !Array.isArray(mark?.resultKeys)) continue
    for (const key of mark.resultKeys) if (!owners.has(key)) owners.set(key, mark)
  }
  if (owners.size === 0 && retired.size === 0) return empty

  const protect = new Set((config?.protectTools ?? DEFAULTS.protectTools).map(normalizeTool))
  // Names are only needed by the opt-in per-tool protection; skip the scan otherwise.
  const names = protect.size === 0 ? new Map() : toolNamesByCallId(list)

  const candidates = []
  // 0.1.17 (C15): results below minBytes wait here instead of being kept forever.
  const small = []
  let smallBatched = 0
  let matched = 0
  let alreadySwept = 0
  let protectedSkipped = 0
  let tooSmall = 0
  let errorSkipped = 0
  let unknownToolSkipped = 0
  let referencedSkipped = 0

  for (let index = 0; index < list.length; index += 1) {
    const message = list[index]
    const callId = callIdOf(message)
    // A tool result either keeps its call id (role 'tool') or is a derived PTC result.
    const key = callId !== null ? resultKey(callId, message.content) : derivedKey(message)
    if (key === null) continue
    const owner = owners.get(key)
    if (owner === undefined && !retired.has(key)) continue
    matched += 1

    // Already folded by an earlier request: leave that one-line summary exactly as it
    // is. Folding it again would recompute its counts on every request, and the prefix
    // of the request would stop being byte-identical between requests.
    if (isSweptContent(message.content)) { alreadySwept += 1; continue }

    // A failed tool result is evidence: with foldErrors:'never' (the safe default before
    // 0.2.5) it is never collapsed, because the caller may still need the error. Under
    // 'onFinish' it folds only once an item owns it -- finishing the item is the caller
    // saying the pit has been absorbed. Under 'always' it is just another result.
    if (!isFoldable(message, config?.foldErrors ?? DEFAULTS.foldErrors, { owned: owner !== undefined })) {
      errorSkipped += 1
      continue
    }

    // Per-tool protection is opt-in and OFF by default. Under Deep PTC every tool call
    // is `run_code` and the inner read/write/edit never reach the message layer, so a
    // name-based rule cannot protect a file read there -- it only looked like it did.
    let name = null
    if (callId !== null && protect.size > 0) {
      name = names.get(callId)
      if (name === undefined) { unknownToolSkipped += 1; continue }
      if (protect.has(normalizeTool(name))) { protectedSkipped += 1; continue }
    }

    const bytes = contentBytes(message.content)
    const images = countImages(message.content)
    // A 'ptc-mode' message is not always a screenshot: the runtime also splices text-only
    // notices there (output spillover, environment reset). Those are not the payload this
    // plugin exists to fold, and folding a notice hides it, so only images qualify.
    if (callId === null && images === 0) { tooSmall += 1; continue }
    const bigText = config?.cleanLargeText === true && bytes >= (config?.largeBytes ?? DEFAULTS.largeBytes)
    // 0.1.11: cleanAllText lets ANY text result over minBytes be folded. Without it a
    // step-sized result (a 2 KB test run) was permanently tooSmall and never folded.
    const anyText = config?.cleanAllText === true
    if (images === 0 && !bigText && !anyText) { tooSmall += 1; continue }

    const imageBytes = imageBytesIn(message.content)
    const textBytes = Math.max(0, bytes - imageBytes)
    const candidate = {
      index,
      key,
      callId,
      name,
      bytes,
      images,
      imageBytes,
      textBytes,
      imageTokens: imageTokensIn(message.content),
      textTokens: Math.ceil(textBytes / 4),
      owner,
    }
    if (bytes < (config?.minBytes ?? DEFAULTS.minBytes)) {
      tooSmall += 1
      small.push(candidate)
      continue
    }
    candidates.push(candidate)
  }

  // 0.1.17 (C15): one small result is not worth its own marker line, but the item it belongs
  // to is already closed and the pile only grows. Once the pile reaches smallBatchBytes the
  // whole batch folds at once, so the fold that a "close this item" call promised really
  // releases something instead of folding nothing (measured: 7 of 10 folds were empty).
  if (small.length > 0) {
    const batchFloor = Math.max(1, config?.smallBatchBytes ?? DEFAULTS.smallBatchBytes)
    const smallTotal = small.reduce((sum, item) => sum + item.bytes, 0)
    if (smallTotal >= batchFloor) {
      candidates.push(...small)
      smallBatched = small.length
    }
  }

  // 0.1.20 (P3): drop what a later message still points at. The skip count is reported, never
  // silent: when a fold releases little, the log has to explain why.
  if (candidates.length > 0 && config?.skipReferenced !== false) {
    const spoken = spokenTexts(list)
    const keepUnreferenced = []
    for (const candidate of candidates) {
      if (isReferencedLater(candidate, list, spoken)) referencedSkipped += 1
      else keepUnreferenced.push(candidate)
    }
    if (referencedSkipped > 0) {
      candidates.length = 0
      candidates.push(...keepUnreferenced)
    }
  }

  if (candidates.length === 0) {
    return {
      messages,
      stats: { ...EMPTY_STATS, matched, alreadySwept, protectedSkipped, tooSmall, smallBatched, errorSkipped, unknownToolSkipped, referencedSkipped },
      cleaned: [],
      // Handed to the tool-argument channel: which calls belong to a finished item.
      owners,
    }
  }

  const newestFirst = [...candidates].reverse()
  const keep = new Set()
  let imagesKept = 0
  for (const candidate of newestFirst) {
    if (candidate.images > 0 && imagesKept < (config?.keepRecentImages ?? DEFAULTS.keepRecentImages)) {
      keep.add(candidate.index)
      imagesKept += 1
    }
  }
  for (const candidate of newestFirst.slice(0, config?.keepRecentResults ?? DEFAULTS.keepRecentResults)) {
    keep.add(candidate.index)
  }

  const swept = candidates.filter((candidate) => !keep.has(candidate.index))
  if (swept.length === 0) {
    return {
      messages,
      stats: { ...EMPTY_STATS, matched, alreadySwept, protectedSkipped, tooSmall, smallBatched, errorSkipped, unknownToolSkipped, referencedSkipped, candidates: candidates.length },
      cleaned: [],
      owners,
    }
  }

  // Per item: the last swept result of that item carries its summary.
  const byOwner = new Map()
  for (const item of swept) {
    const key = item.owner ?? null
    const bucket = byOwner.get(key) ?? { results: 0, images: 0, lastIndex: -1 }
    bucket.results += 1
    bucket.images += item.images
    if (item.index > bucket.lastIndex) bucket.lastIndex = item.index
    byOwner.set(key, bucket)
  }

  const replacements = new Map()
  for (const item of swept) {
    const bucket = byOwner.get(item.owner ?? null)
    const summary = item.owner?.summary
    replacements.set(item.index, item.index === bucket.lastIndex
      ? sweptText(summary, { images: bucket.images, results: bucket.results })
      : sweptText(null, null))
  }

  const nextMessages = list.map((message, index) => {
    const text = replacements.get(index)
    if (text === undefined) return message
    return { ...message, content: [{ type: 'text', text }] }
  })

  const before = measureMessages(list)
  const after = measureMessages(nextMessages)
  const total = summarizeResults(swept)
  const saveTextTokens = Math.max(0, before.textTokens - after.textTokens)
  const stats = {
    candidates: candidates.length,
    cleaned: swept.length,
    cleanedImages: total.images,
    cleanedBytes: total.bytes,
    cleanedTokens: total.tokens,
    cleanedImageBytes: total.imageBytes,
    cleanedTextBytes: total.textBytes,
    cleanedImageTokens: total.imageTokens,
    cleanedTextTokens: total.textTokens,
    bytesBefore: before.bytes,
    bytesAfter: after.bytes,
    saveBytes: Math.max(0, before.bytes - after.bytes),
    // Swept images leave the request entirely, so their pixel cost is exactly what is
    // saved; text is measured before/after because the replacement line adds some back.
    saveImageTokens: total.imageTokens,
    saveTextTokens,
    saveTokens: total.imageTokens + saveTextTokens,
    protectedSkipped,
    tooSmall,
    matched,
    alreadySwept,
    errorSkipped,
    unknownToolSkipped,
    referencedSkipped,
  }

  // 0.3.0: the tool-output channel has its own switch. Off means it never rewrites AND
  // never claims a saving, so the reminder -- which reads stats.cleaned as "a fold would
  // release something" -- falls silent with it. `owners` still rides through: the tool-
  // argument channel asks it which calls belong to a finished item, and whether results
  // were folded or not has nothing to do with that answer.
  if (config?.foldToolOutput === false) {
    return {
      messages,
      stats: { ...stats, cleaned: 0, cleanedImages: 0, cleanedBytes: 0, cleanedTokens: 0,
        cleanedImageBytes: 0, cleanedTextBytes: 0, cleanedImageTokens: 0, cleanedTextTokens: 0,
        bytesAfter: stats.bytesBefore, saveBytes: 0, saveImageTokens: 0, saveTextTokens: 0, saveTokens: 0 },
      cleaned: [],
      owners,
    }
  }
  return mode === 'apply'
    ? { messages: nextMessages, stats, cleaned: swept, owners }
    : { messages, stats, cleaned: swept, owners }
}
/* ---------------------------------------------------------------------------------------
 * 0.2.1: the reasoning channel.
 *
 * Every assistant turn keeps a thinking block, and DSH stores the decoder's signature with it,
 * so the provider receives the whole history of thinking back as reasoning_content. Measured
 * on a 115-request window: 272,347 of 282,542 assistant characters -- 96.4% of assistant bytes,
 * ~47% of the whole request. None of it is needed later: the conclusion lives in the assistant
 * text and in the tool results.
 *
 * Two rules keep this cheap for the prompt cache:
 *  - Only the TEXT inside the block is replaced. Type, order and signature stay, so it is still
 *    a thinking block and still lines up with the replayed message.
 *  - Only thinking that has fallen out of the last keepRecentReasoning turns is folded, and only
 *    from the persisted frontier forward, so the oldest part of the prompt stays byte-identical
 *    between requests. That frontier is what protects an already-long session: folding its whole
 *    backlog at once would rewrite the prefix from the first turn and cost a full re-encode.
 * -------------------------------------------------------------------------------------- */

export const REASONING_MARK = '[思考已折叠]'

function reasoningPartText(part) {
  if (typeof part?.text === 'string') return part.text
  if (typeof part?.thinking === 'string') return part.thinking
  return ''
}

function reasoningTextField(part) {
  return typeof part?.text === 'string' ? 'text' : 'thinking'
}

function hasReasoning(message) {
  if (message?.role !== 'assistant' || !Array.isArray(message.content)) return false
  for (const part of message.content) {
    if (part?.type !== 'reasoning' && part?.type !== 'thinking') continue
    if (reasoningPartText(part).length > 0) return true
  }
  return false
}

/**
 * Fold earlier turns' thinking text out of the request.
 *
 * @param messages - the outgoing request messages (never mutated).
 * @param config - resolved config.
 * @param options - { reasoningFrontier }: leading assistant turns frozen as backlog.
 * @returns { map, stats, frontier } - map: message index -> replacement content. `frontier` is
 *   set only when the caller has to persist it (first dispatch, or backlog mode).
 */
export function planReasoning(messages, config, options = {}) {
  const list = Array.isArray(messages) ? messages : []
  const map = new Map()
  const stats = { reasoningSwept: 0, reasoningBytes: 0, reasoningTokens: 0, reasoningReset: 0 }
  const result = { map, stats, frontier: undefined }
  if ((config?.foldReasoning ?? DEFAULTS.foldReasoning) === false) return result
  if (list.length === 0) return result

  const keep = Math.max(0, config?.keepRecentReasoning ?? DEFAULTS.keepRecentReasoning)
  const minBytes = Math.max(0, config?.reasoningMinBytes ?? DEFAULTS.reasoningMinBytes)
  const backlog = config?.reasoningBacklog === true

  const turns = []
  for (let index = 0; index < list.length; index += 1) if (hasReasoning(list[index])) turns.push(index)
  const edge = Math.max(0, turns.length - keep)
  const persisted = Number.isInteger(options.reasoningFrontier) && options.reasoningFrontier >= 0
    ? options.reasoningFrontier
    : null
  // First dispatch of a session that already has history: freeze everything already outside the
  // window and start at the turn that expires now. Steady state then advances one turn per
  // request, so the request prefix only breaks near the tail.
  //
  // Compaction shrinks the window under the persisted frontier. Keeping it would leave
  // frontier > edge forever -- the range is empty, nothing folds, and the channel silently dies
  // until the session grows past that count again. The compacted prefix has already destroyed
  // the cache, so the anchor restarts at the tail instead of being clamped to a dead value.
  const shrank = persisted !== null && persisted > edge
  const frontier = backlog || shrank ? 0 : (persisted === null ? Math.max(0, edge - 1) : persisted)
  stats.reasoningReset = shrank ? 1 : 0
  if (persisted === null || shrank || (backlog && persisted !== 0)) result.frontier = frontier
  if (frontier >= edge) return result

  for (let position = frontier; position < edge; position += 1) {
    const content = list[turns[position]].content
    let next = null
    let bytes = 0
    for (let partIndex = 0; partIndex < content.length; partIndex += 1) {
      const part = content[partIndex]
      if (part?.type !== 'reasoning' && part?.type !== 'thinking') continue
      const text = reasoningPartText(part)
      // Already folded, empty, or too small to be worth a marker line.
      if (text === REASONING_MARK || utf8(text) < minBytes) continue
      if (next === null) next = content.slice()
      next[partIndex] = { ...part, [reasoningTextField(part)]: REASONING_MARK }
      bytes += utf8(text) - utf8(REASONING_MARK)
      stats.reasoningSwept += 1
    }
    if (next !== null) {
      map.set(turns[position], next)
      stats.reasoningBytes += bytes
    }
  }
  stats.reasoningTokens = Math.ceil(stats.reasoningBytes / 4)
  return result
}

/* ---------------------------------------------------------------------------------------
 * 0.2.7: historical run_code bodies (plan task 9).
 *
 * A run_code program is replayed to the provider on every later request: the host echoes the
 * assistant tool-call block exactly as the model produced it. Measured on one 372-call window:
 * 466 KB out of 1,976 KB of request text (23.6%), median call 927 B, largest 12.9 KB. Once the
 * item those calls belong to is finished, the body has done its job -- the outcome lives in the
 * result and in the summary the model wrote.
 *
 * Why this is cache-safe: the flip is tied to the item fold, not to a sliding window. The same
 * request that sweeps an item's results also replaces the arguments of the calls inside that
 * item, and nothing is touched again afterwards. The prompt-cache prefix therefore breaks once
 * per item, exactly where it already broke, instead of at a moving tail position on every
 * request (measured: sliding "keep the last 8" saves 23.3% but pays one extra cache break per
 * request; measured on one 865-message window this form saves 16.8% of the whole request and
 * pays no extra break).
 *
 * Two invariants:
 *  - the replacement is still a JSON object string, because tool_calls[].arguments is replayed
 *    as raw JSON and a plain sentence there would be invalid for the provider;
 *  - a marked block is never recomputed: the original body is gone, so recomputing would drift
 *    with the byte length of the marker and break the byte-identical prefix this plugin relies
 *    on.
 * -------------------------------------------------------------------------------------- */

export const TOOL_ARGS_MARK = '[参数已折叠]'

/** The shortest legal value for a required argument of a folded call. */
export const FOLDED_PLACEHOLDER = '[已折叠]'

const ARGS_MARKER_KEY = '_swept'

/** Does this arguments value already carry our marker? Then it is left byte-identical. */
export function isFoldedArgs(value) {
  if (typeof value !== 'string') return false
  return value.startsWith('{"' + ARGS_MARKER_KEY + '":"' + TOOL_ARGS_MARK)
}

function bytesLabel(bytes) {
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB'
  return bytes + ' B'
}

/** The model's own one-line purpose, when the body still parses. */
function argsPurpose(raw, name) {
  if (name !== 'run_code') return ''
  let parsed = null
  try { parsed = typeof raw === 'string' ? JSON.parse(raw) : raw } catch { return '' }
  const description = parsed?.description
  if (typeof description !== 'string') return ''
  // Same rule as every other text this plugin writes into history: never cut a surrogate pair.
  return ' · ' + clampText(description, 60)
}

// 0.3.1: a folded body must still LOOK like a valid call of that tool. The model reads its
// own history, and a run_code call whose arguments are {"_swept": "..."} is missing the
// schema's required `code`; a model that mimics the shape then emits a call with no code at
// all, which the endpoint rejects as malformed JSON ("tool input is invalid JSON").
// So the marker keeps the required keys, filled with the marker text itself: valid shape,
// no payload.
const REQUIRED_ARGS = { run_code: ['code', 'description'] }

// 0.3.2: two failures proved the marker must do more than be well-shaped.
//   (a) A plain-text `code` body is executable history: the model re-sent the folded value
//       itself as a new program and the evaluator threw "ReferenceError: 已折叠 is not
//       defined". `code` now carries a comment, so a mis-copy is inert instead of fatal.
//   (b) The fold left the model no way back to its own program. The mark records the spill
//       path and the marker prints it, so the original is one `read` away.
function foldedCode(spill) {
  const where = typeof spill === 'string'
    ? '；原文见 ' + spill
    : '；原文已随收尾写入 spill 文件'
  return '// ' + FOLDED_PLACEHOLDER + ' 这次调用已折叠，不要重新提交' + where
}

function toolArgsMarker(block, bytes, spill) {
  const name = String(block.name)
  const text = TOOL_ARGS_MARK + ' ' + name + ' · ' + bytesLabel(bytes) + argsPurpose(block.arguments, name)
  const marker = { [ARGS_MARKER_KEY]: text }
  // Keep _swept first: isFoldedArgs() recognises the value by that prefix.
  for (const key of REQUIRED_ARGS[name] ?? []) {
    marker[key] = key === 'code' ? foldedCode(spill) : FOLDED_PLACEHOLDER
  }
  return JSON.stringify(marker)
}

/**
 * Fold historical tool-call bodies out of the request.
 *
 * @param messages - the outgoing request messages (never mutated).
 * @param config - resolved config.
 * @param options - { owners }: the result-key -> mark map the tool channel built. Ownership is
 *   the whole trigger -- see the comment inside the loop for why it is not tied to whether the
 *   result itself folded in the same request.
 * @returns { map, stats } - map: message index -> replacement content.
 */
export function planToolArgs(messages, config, options = {}) {
  const list = Array.isArray(messages) ? messages : []
  const map = new Map()
  const stats = { argsSwept: 0, argsBytes: 0, argsTokens: 0 }
  const result = { map, stats }
  if (config?.foldToolArgs === false) return result
  if (list.length === 0) return result

  const names = config?.foldToolArgsFor ?? DEFAULTS.foldToolArgsFor
  const minBytes = Math.max(0, config?.toolArgsMinBytes ?? DEFAULTS.toolArgsMinBytes)
  const owners = options.owners instanceof Map ? options.owners : new Map()
  // No finished item owns a call yet: nothing is foldable, and this is the cold start of every
  // session, so bail before scanning.
  if (owners.size === 0) return result

  for (let index = 0; index < list.length; index += 1) {
    const message = list[index]
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    let next = null
    for (let partIndex = 0; partIndex < message.content.length; partIndex += 1) {
      const block = message.content[partIndex]
      if (block?.type !== 'tool-call' || typeof block.id !== 'string') continue
      if (!names.includes(String(block.name))) continue
      if (isFoldedArgs(block.arguments)) continue
      const text = typeof block.arguments === 'string' ? block.arguments : canonicalJson(block.arguments ?? null)
      const bytes = utf8(text)
      if (bytes < minBytes) continue
      // The mark IS the "item finished" event, so ownership alone is the trigger. Tying this to
      // "the result was actually swept too" looked stricter but was wrong: a 2 KB result under
      // minBytes (or one a later message still points at) never folds, while the program body
      // beside it can be 12 KB -- measured, that coupling withheld 95 of 288 foldable bodies.
      // The flip still happens once, in the request right after the mark, and never moves.
      if (!owners.has(block.id)) continue
      // The owning mark carries the spill path (0.3.2), so the placeholder can point at the
      // original body instead of just standing in for it.
      const owner = owners.get(block.id)
      const marker = toolArgsMarker(block, bytes, owner?.spill)
      if (next === null) next = message.content.slice()
      next[partIndex] = { ...block, arguments: marker }
      stats.argsSwept += 1
      stats.argsBytes += Math.max(0, bytes - utf8(marker))
    }
    if (next !== null) map.set(index, next)
  }
  stats.argsTokens = Math.ceil(stats.argsBytes / 4)
  return result
}

function applyContentMap(messages, map) {
  if (!(map instanceof Map) || map.size === 0) return messages
  return messages.map((message, index) => (map.has(index) ? { ...message, content: map.get(index) } : message))
}

/**
 * One plan for all three channels: tool results and tool-call bodies (both need marks) and
 * earlier thinking (needs none). Each channel runs on whatever the previous one produced.
 */
export function planRewrite(messages, marksOrMark, config, options = {}) {
  const mode = options.mode ?? config?.mode ?? 'observe'
  const toolPlan = planToolFold(messages, marksOrMark, config, options)
  const reasoning = planReasoning(toolPlan.messages, config, options)
  const afterReasoning = applyContentMap(toolPlan.messages, reasoning.map)
  const argsPlan = planToolArgs(afterReasoning, config, { owners: toolPlan.owners })
  const rewritten = applyContentMap(afterReasoning, argsPlan.map)
  const base = { ...toolPlan.stats, ...reasoning.stats, ...argsPlan.stats }
  if (rewritten === toolPlan.messages) {
    return { messages: toolPlan.messages, stats: base, cleaned: toolPlan.cleaned, frontier: reasoning.frontier }
  }
  // Re-measure the whole request: the tool channel stopped counting at its own rewrite.
  const before = measureMessages(messages)
  const after = measureMessages(rewritten)
  const saveTextTokens = Math.max(0, before.textTokens - after.textTokens)
  const stats = {
    ...base,
    bytesBefore: before.bytes,
    bytesAfter: after.bytes,
    saveBytes: Math.max(0, before.bytes - after.bytes),
    // Images are untouched by these channels, so the tool channel's figure still stands.
    saveImageTokens: toolPlan.stats.saveImageTokens,
    saveTextTokens,
    saveTokens: toolPlan.stats.saveImageTokens + saveTextTokens,
  }
  return {
    messages: mode === 'apply' ? rewritten : messages,
    stats,
    cleaned: toolPlan.cleaned,
    frontier: reasoning.frontier,
  }
}
