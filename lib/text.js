/**
 * Unicode-safe text helpers.
 *
 * WHY THIS EXISTS
 *   A JS string is a sequence of UTF-16 code units. Every emoji and every other
 *   astral character (>= U+10000) needs TWO of them: a high surrogate (U+D800-U+DBFF)
 *   followed by a low surrogate (U+DC00-U+DFFF). `slice(0, n)` counts code units,
 *   so it cuts between the two halves and leaves a LONE high surrogate behind.
 *
 *   The result is still a valid JS string and JSON.stringify still serialises it (as
 *   the escape \\ud83d), so nothing complains on our side. The damage only shows up
 *   at something that requires well-formed Unicode. Measured 2026-12-06: one such
 *   finish_task summary in a session's history made the model endpoint answer 400 to
 *   EVERY later request of that session ("unexpected end of hex escape"), so the
 *   session could not continue at all and never healed by itself
 *   (BUG-REPORT-20261206-lone-surrogate.md).
 *
 * WHERE IT IS APPLIED
 *   - sliceCodeUnitsSafe: any truncation of text that is then stored or sent;
 *   - sanitizeLoneSurrogates: the last line of defence on text already queued for a
 *     request, which also heals mark files written by a buggy version;
 *   - clampText: both, in the order that matters (cut first, then clean).
 */

/** True for a high (leading) surrogate code unit. */
export function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff
}

/** True for a low (trailing) surrogate code unit. */
export function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff
}

/** Matches one unpaired surrogate, high or low, wherever lookbehind allows it. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

/** True when the text contains at least one unpaired surrogate. */
export function hasLoneSurrogate(text) {
  if (typeof text !== 'string' || text.length === 0) return false
  LONE_SURROGATE.lastIndex = 0
  return LONE_SURROGATE.test(text)
}

/**
 * Replace every unpaired surrogate with U+FFFD (the replacement character).
 *
 * U+FFFD is the correct substitution: it is what a UTF-8 decoder emits for a byte
 * sequence that cannot be decoded, so the text keeps its position and length intent
 * instead of silently losing a character.
 */
export function sanitizeLoneSurrogates(text) {
  if (typeof text !== 'string' || text.length === 0) return text
  return text.replace(LONE_SURROGATE, '\uFFFD')
}

/**
 * `text.slice(0, limit)` that never splits a surrogate pair.
 *
 * Only the code units a surrogate pair needs are given back, so dropping a cut
 * emoji loses one whole character rather than leaving half of one.
 */
export function sliceCodeUnitsSafe(text, limit) {
  if (typeof text !== 'string') return ''
  const max = Math.max(0, Math.trunc(Number(limit)))
  if (text.length <= max) return text
  if (max === 0) return ''
  let out = text.slice(0, max)
  if (isHighSurrogate(out.charCodeAt(out.length - 1))) out = out.slice(0, -1)
  return out
}

/**
 * Cut to a code-unit limit, then clean. This is what anything that writes text into
 * the session history should call: the cut cannot create a lone surrogate, and the
 * clean also repairs one that arrived from outside.
 */
export function clampText(text, limit) {
  return sanitizeLoneSurrogates(sliceCodeUnitsSafe(text, limit))
}
