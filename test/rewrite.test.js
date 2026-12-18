import assert from 'node:assert/strict'
import test from 'node:test'

import {
  canonicalJson,
  CHECKPOINT_HINT,
  FOLLOWUP_HINT,
  claimWindow,
  contentBytes,
  countImages,
  DEFAULTS,
  derivedKey,
  imageTokensOf,
  measureMessages,
  pendingHint,
  hintKindFor,
  attachHint,
  shouldEmitHint,
  pendingResults,
  planRewrite,
  planToolArgs,
  reminderText,
  resolveConfig,
  resultKey,
  scanResults,
  summarizeResults,
  toolNamesByCallId,
} from '../lib/rewrite.js'
import { migrateKey } from '../lib/marks.js'
import { hasLoneSurrogate } from '../lib/text.js'

const image = (bytes) => ({
  type: 'image',
  attachment: {
    attachmentId: 'sha256:' + 'a'.repeat(64),
    mediaType: 'image/png',
    bytes,
    width: 1280,
    height: 720,
    name: 'shot.png',
  },
})

const textBlock = (value) => ({ type: 'text', text: value })

const userMessage = () => ({
  id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('go')],
})

const callMessage = (callId, toolName) => ({
  id: 'a-' + callId,
  role: 'assistant',
  source: { kind: 'model', provider: 'fake', model: 'm' },
  content: [{ type: 'tool-call', id: callId, name: toolName, arguments: {} }],
})

const resultMessage = (callId, content) => ({
  id: 'r-' + callId,
  role: 'tool',
  toolCallId: callId,
  isError: false,
  source: { kind: 'tool', callId },
  content,
})

const keyOf = (message) => resultKey(message.toolCallId, message.content)

const markFor = (messages, summary) => ({
  v: 1,
  sessionId: 's-1',
  at: 1,
  summary,
  keep: false,
  resultKeys: messages.filter((m) => m.role === 'tool').map(keyOf),
})

const sweepConfig = (over = {}) => resolveConfig({
  mode: 'apply',
  keepRecentImages: 0,
  keepRecentResults: 0,
  minBytes: 512,
  ...over,
})

test('1. three results (2 images + 1 text): sweeps all, keeps length, order and pairing', () => {
  const messages = [
    userMessage(),
    callMessage('c1', 'run_code'),
    resultMessage('c1', [textBlock('step one'), image(120000)]),
    callMessage('c2', 'run_code'),
    resultMessage('c2', [image(90000)]),
    callMessage('c3', 'run_code'),
    resultMessage('c3', [textBlock('x'.repeat(4000))]),
  ]
  const mark = markFor(messages, '把窗口拖到左边')
  // 0.1.11 folds step-sized text by default; this case pins the OLD semantics so the
  // pairing/summary placement assertions stay about mark application, not about size.
  const plan = planRewrite(messages, mark, sweepConfig({ cleanAllText: false }))

  assert.equal(plan.messages.length, messages.length)
  // with cleanAllText off and cleanLargeText off, the 4 KB text result stays.
  // Two image results go.
  assert.equal(plan.stats.cleaned, 2)
  assert.equal(plan.stats.cleanedImages, 2)

  plan.messages.forEach((message, index) => {
    assert.equal(message.role, messages[index].role, 'role stays at the same index')
    if (message.role !== 'tool') assert.equal(message, messages[index], 'non-tool messages are the same objects')
  })

  // pairing intact: every assistant tool-call id still has its result message
  const callIds = new Set()
  for (const message of plan.messages) {
    if (message.role === 'assistant') for (const block of message.content) if (block.type === 'tool-call') callIds.add(block.id)
  }
  const resultIds = new Set(plan.messages.filter((m) => m.role === 'tool').map((m) => m.toolCallId))
  assert.deepEqual([...callIds].sort(), [...resultIds].sort())

  // the last swept result carries the summary; the earlier one carries the bare marker
  assert.match(plan.messages[4].content[0].text, /\[已完成\] 把窗口拖到左边/)
  assert.match(plan.messages[4].content[0].text, /2 张截图/)
  assert.equal(plan.messages[2].content[0].text, '[已完成]')
  assert.equal(plan.messages[6], messages[6], 'the text-only result is untouched')

  // assistant / user messages byte-identical
  assert.equal(JSON.stringify(plan.messages[0]), JSON.stringify(messages[0]))
  assert.equal(JSON.stringify(plan.messages[1]), JSON.stringify(messages[1]))
})

test('2. keepRecentImages: 3 of 5 images -> only the two oldest go', () => {
  const messages = [userMessage()]
  for (let i = 1; i <= 5; i += 1) {
    messages.push(callMessage('c' + i, 'screenshot'))
    messages.push(resultMessage('c' + i, [image(100000)]))
  }
  const mark = markFor(messages, 'five shots')
  const plan = planRewrite(messages, mark, sweepConfig({ keepRecentImages: 3 }))

  assert.equal(plan.stats.cleaned, 2)
  const sweptCallIds = plan.messages
    .filter((m) => m.role === 'tool' && Array.isArray(m.content) && m.content[0]?.type === 'text')
    .map((m) => m.toolCallId)
  assert.deepEqual(sweptCallIds.sort(), ['c1', 'c2'])
  // the three newest keep their image blocks untouched
  for (const callId of ['c3', 'c4', 'c5']) {
    const message = plan.messages.find((m) => m.toolCallId === callId)
    assert.equal(message.content[0].type, 'image')
  }
})

test('3. a user message holding an image is never touched', () => {
  const withImage = {
    id: 'u-img', role: 'user', source: { kind: 'user' }, content: [image(500000)],
  }
  const messages = [withImage, callMessage('c1', 'run_code'), resultMessage('c1', [image(70000)])]
  const mark = markFor(messages, 'one item')
  const plan = planRewrite(messages, mark, sweepConfig())
  assert.equal(plan.messages[0], withImage)
  assert.equal(plan.stats.cleaned, 1)
})

test('4. observe mode returns the very same array and messages (deep equal)', () => {
  const messages = [userMessage(), callMessage('c1', 'run_code'), resultMessage('c1', [image(80000)])]
  const mark = markFor(messages, 'item')
  const plan = planRewrite(messages, mark, sweepConfig(), { mode: 'observe' })
  assert.equal(plan.messages, messages)
  assert.deepEqual(plan.messages, messages)
  assert.equal(plan.stats.cleaned, 1, 'observe still reports what it would have swept')
  assert.ok(plan.stats.saveBytes > 0)
})

test('5. no key matches -> identity, zero stats', () => {
  const messages = [userMessage(), callMessage('c1', 'run_code'), resultMessage('c1', [image(80000)])]
  const mark = { v: 1, sessionId: 's-1', at: 1, summary: 'other item', resultKeys: ['c9:deadbeef'] }
  const plan = planRewrite(messages, mark, sweepConfig())
  assert.equal(plan.messages, messages)
  assert.equal(plan.stats.cleaned, 0)
  assert.equal(plan.stats.matched, 0)
})

test('6. empty / system-only messages never throw', () => {
  for (const messages of [[], [{ id: 's', role: 'system', content: [textBlock('sys')] }], undefined]) {
    const plan = planRewrite(messages, { v: 1, sessionId: 's', at: 1, summary: 'x', resultKeys: ['a:1'] }, sweepConfig())
    assert.equal(plan.stats.cleaned, 0)
  }
})

test('7. by default no tool type is protected: a read result is folded like any other', () => {
  // Deep PTC folds every inner tool into run_code, so a name-based rule could not
  // protect a file read there anyway; and after the item is done the printout is
  // re-readable. Per-tool protection is now opt-in only.
  const messages = [
    userMessage(),
    callMessage('c1', 'read'),
    resultMessage('c1', [textBlock('r'.repeat(9000))]),
    callMessage('c2', 'run_code'),
    resultMessage('c2', [image(60000)]),
  ]
  const mark = markFor(messages, 'mixed')
  const plan = planRewrite(messages, mark, sweepConfig({ cleanLargeText: true, largeBytes: 8192 }))
  assert.equal(plan.stats.cleaned, 2, 'the file printout goes with the rest of the item')
  assert.equal(plan.messages[2].content[0].text.startsWith('[已完成]'), true)

  const optedIn = planRewrite(messages, mark, sweepConfig({ cleanLargeText: true, largeBytes: 8192, protectTools: ['read'] }))
  assert.equal(optedIn.stats.cleaned, 1, 'explicit opt-in still protects read')
  assert.equal(optedIn.messages[2], messages[2])
})

test('8. small text results are left alone unless they are large text', () => {
  const messages = [
    userMessage(),
    callMessage('c1', 'bash'),
    resultMessage('c1', [textBlock('y'.repeat(100))]),
  ]
  const mark = markFor(messages, 'tiny')
  const strict = planRewrite(messages, mark, sweepConfig())
  assert.equal(strict.stats.cleaned, 0)
  assert.ok(strict.stats.tooSmall >= 1)

  const large = [
    userMessage(),
    callMessage('c2', 'bash'),
    resultMessage('c2', [textBlock('z'.repeat(20000))]),
  ]
  const plan = planRewrite(large, markFor(large, 'big'), sweepConfig({ cleanLargeText: true, largeBytes: 8192 }))
  assert.equal(plan.stats.cleaned, 1)
})

test('9. bytes are counted from attachment.bytes, not from the JSON reference', () => {
  const message = resultMessage('c1', [image(250000)])
  // the JSON of the reference is ~200 bytes; the payload it projects to is 250 KB
  assert.ok(JSON.stringify(message.content).length < 400)
  assert.equal(contentBytes(message.content), 250000)
  assert.equal(countImages(message.content), 1)
  const measured = measureMessages([message])
  assert.equal(measured.imageBytes, 250000)
  // 250 KB of PNG is NOT 83k tokens: vision cost follows pixels (1280x720/750 = 1229),
  // which is the ~27x overstatement P2 reported.
  assert.equal(measured.imageTokens, Math.ceil((1280 * 720) / 750))
  assert.equal(measured.tokens, measured.imageTokens)
})

test('10. keep:true closes the item without sweeping', () => {
  const messages = [userMessage(), callMessage('c1', 'run_code'), resultMessage('c1', [image(80000)])]
  const mark = { ...markFor(messages, 'evidence'), keep: true }
  const plan = planRewrite(messages, mark, sweepConfig())
  assert.equal(plan.messages, messages)
  assert.equal(plan.stats.cleaned, 0)
})

test('11. sweeping is idempotent: a swept request no longer matches its own keys', () => {
  const messages = [userMessage(), callMessage('c1', 'run_code'), resultMessage('c1', [image(80000)])]
  const mark = markFor(messages, 'item')
  const first = planRewrite(messages, mark, sweepConfig())
  assert.equal(first.stats.cleaned, 1)
  const second = planRewrite(first.messages, mark, sweepConfig())
  assert.equal(second.stats.cleaned, 0)
})

test('12. tool names are read off assistant tool-call blocks', () => {
  const messages = [callMessage('c1', 'run_code'), callMessage('c2', 'read')]
  const names = toolNamesByCallId(messages)
  assert.equal(names.get('c1'), 'run_code')
  assert.equal(names.get('c2'), 'read')
})

test('13. canonical JSON is key-order independent', () => {
  assert.equal(canonicalJson({ a: 1, b: 2 }), canonicalJson({ b: 2, a: 1 }))
  assert.notEqual(canonicalJson({ a: 1 }), canonicalJson({ a: 2 }))
})

test('14. resolveConfig clamps and defaults', () => {
  const cfg = resolveConfig({ mode: 'apply', keepRecentImages: -5, minBytes: 'x', protectTools: [1, 'read', ''] })
  assert.equal(cfg.mode, 'apply')
  assert.equal(cfg.keepRecentImages, 0)
  assert.equal(cfg.minBytes, 512)
  assert.deepEqual(cfg.protectTools, ['read'])
  assert.equal(resolveConfig(undefined).mode, 'observe', 'observe is the default')
})
test('15. every mark is applied, each with its own summary (S1 regression)', () => {
  const messages = [
    userMessage(),
    callMessage('c1', 'run_code'), resultMessage('c1', [image(100000)]),
    callMessage('c2', 'run_code'), resultMessage('c2', [image(100000)]),
  ]
  const markOne = { v: 1, sessionId: 's', at: 1, summary: 'item one', resultKeys: [keyOf(messages[2])] }
  const markTwo = { v: 1, sessionId: 's', at: 2, summary: 'item two', resultKeys: [keyOf(messages[4])] }
  const plan = planRewrite(messages, [markOne, markTwo], sweepConfig())
  assert.equal(plan.stats.cleaned, 2, 'both items stay swept')
  assert.match(plan.messages[2].content[0].text, /item one/)
  assert.match(plan.messages[4].content[0].text, /item two/)
})

test('16a. foldErrors=never keeps the old rule: a failed tool result is never collapsed', () => {
  const failed = { ...resultMessage('c1', [image(90000)]), isError: true }
  const messages = [userMessage(), callMessage('c1', 'run_code'), failed]
  const plan = planRewrite(messages, markFor(messages, 'item'), sweepConfig({ foldErrors: 'never' }))
  assert.equal(plan.stats.cleaned, 0)
  assert.equal(plan.stats.errorSkipped, 1)
  assert.equal(plan.messages[2], failed)
})

test('16b. foldErrors=onFinish folds a failed result once its item owns it', () => {
  const failed = { ...resultMessage('c1', [image(90000)]), isError: true }
  const messages = [userMessage(), callMessage('c1', 'run_code'), failed]
  const plan = planRewrite(messages, markFor(messages, 'item'), sweepConfig({ foldErrors: 'onFinish' }))
  assert.equal(plan.stats.cleaned, 1)
  assert.equal(plan.stats.errorSkipped, 0)
  // A swept result carries the receipt, not the bare summary: keep the shape, check the text.
  assert.equal(plan.messages[2].content.length, 1)
  assert.match(plan.messages[2].content[0].text, /^\[已完成\] item/)
})

test('16c. foldErrors=onFinish still refuses a failed result that no item owns', () => {
  const failed = { ...resultMessage('c1', [image(90000)]), isError: true }
  const messages = [userMessage(), callMessage('c1', 'run_code'), failed]
  // No mark: nothing owns the result yet, so finishing has not happened.
  const plan = planRewrite(messages, [], sweepConfig({ foldErrors: 'onFinish' }))
  assert.equal(plan.stats.cleaned, 0)
  // Nothing matches a key, so the planner stops at the owner lookup: the error never even
  // reaches its isError check and is not counted as skipped.
  assert.equal(plan.stats.errorSkipped, 0)
  assert.equal(plan.messages[2], failed)
})

test('16d. foldErrors=always treats a failed result like any other result', () => {
  const failed = { ...resultMessage('c1', [image(90000)]), isError: true }
  const messages = [userMessage(), callMessage('c1', 'run_code'), failed]
  const plan = planRewrite(messages, markFor(messages, 'item'), sweepConfig({ foldErrors: 'always' }))
  assert.equal(plan.stats.cleaned, 1)
  assert.equal(plan.stats.errorSkipped, 0)
  // counted as pending too, unlike 'neve'/'onFinish' before the item exists
  const pending = pendingResults(messages, { foldErrors: 'always' })
  assert.equal(pending.results, 1)
  assert.equal(pending.errorResults, 1)
})

test('17. an unknown tool name only matters when per-tool protection is opted in', () => {
  // no assistant tool-call block for c1: the name cannot be resolved
  const messages = [userMessage(), resultMessage('c1', [image(90000)])]
  const off = planRewrite(messages, markFor(messages, 'item'), sweepConfig())
  assert.equal(off.stats.cleaned, 1, 'default: no name is needed, so it is swept')

  const on = planRewrite(messages, markFor(messages, 'item'), sweepConfig({ protectTools: ['read'] }))
  assert.equal(on.stats.cleaned, 0)
  assert.equal(on.stats.unknownToolSkipped, 1)
})

test('18. image bytes fall back to width x height when the attachment has no size', () => {
  const sized = { type: 'image', attachment: { attachmentId: 'sha256:x', mediaType: 'image/png', bytes: 0, width: 1000, height: 500 } }
  const message = resultMessage('c1', [sized])
  assert.equal(contentBytes(message.content), 1000 * 500 * 2)
  const messages = [userMessage(), callMessage('c1', 'run_code'), message]
  const plan = planRewrite(messages, markFor(messages, 'item'), sweepConfig())
  assert.equal(plan.stats.cleaned, 1, 'a screenshot with no byte size is still swept')
})

test('19. retired keys stay swept after their mark was evicted', () => {
  const messages = [userMessage(), callMessage('c1', 'run_code'), resultMessage('c1', [image(90000)])]
  const retired = new Set([keyOf(messages[2])])
  const plan = planRewrite(messages, [], sweepConfig(), { retiredKeys: retired })
  assert.equal(plan.stats.cleaned, 1)
  assert.equal(plan.messages[2].content[0].text, '[已完成]')
})

// A Deep PTC screenshot arrives as a user-role message with source.kind 'ptc-mode'
// and no toolCallId; it is still a tool result and holds nearly all the bytes.
const derivedResult = (id, content) => ({ id, role: 'user', source: { kind: 'ptc-mode' }, content })

test('20. a PTC derived result (screenshot spliced as a user message) is swept', () => {
  const derived = derivedResult('d-1', [textBlock('Screenshot Region: (0,0,640,400)'), image(85000)])
  const messages = [
    userMessage(), callMessage('c1', 'run_code'), resultMessage('c1', [textBlock('ok')]), derived,
  ]
  const mark = {
    v: 1, sessionId: 's', at: 1, summary: 'shot taken',
    resultKeys: [derivedKey(derived), keyOf(messages[2])],
  }
  const plan = planRewrite(messages, mark, sweepConfig())
  assert.equal(plan.stats.cleaned, 1)
  assert.equal(plan.stats.cleanedImages, 1)
  assert.equal(plan.stats.cleanedBytes, 85000 + Buffer.byteLength('Screenshot Region: (0,0,640,400)'))
  assert.match(plan.messages[3].content[0].text, /\[已完成\] shot taken/)
  assert.equal(plan.messages.length, messages.length, 'length unchanged')
  assert.equal(plan.messages[1], messages[1], 'assistant message untouched')
  assert.equal(plan.messages[3].role, 'user', 'role stays user')
})

test('21. user-role notices from other sources are never swept', () => {
  const notice = { id: 'n-1', role: 'user', source: { kind: 'runtime-context' }, content: [textBlock('ctx'), image(90000)] }
  const messages = [userMessage(), notice]
  const mark = { v: 1, sessionId: 's', at: 1, summary: 'x', resultKeys: ['ptc:n-1:deadbeef'] }
  const plan = planRewrite(messages, mark, sweepConfig())
  assert.equal(plan.messages, messages, 'identity: nothing touched')
  assert.equal(plan.stats.cleaned, 0)
  assert.equal(derivedKey(notice), null, 'a non-PTC notice has no derived key')
})

test('22. identical screenshots get one key each and are all swept', () => {
  const a = derivedResult('d-a', [textBlock('shot'), image(80000)])
  const b = derivedResult('d-b', [textBlock('shot'), image(80000)])
  const messages = [userMessage(), a, b]
  const mark = { v: 1, sessionId: 's', at: 1, summary: 'two shots', resultKeys: [derivedKey(a), derivedKey(b)] }
  assert.notEqual(derivedKey(a), derivedKey(b), 'the message id keeps the keys apart')
  const plan = planRewrite(messages, mark, sweepConfig())
  assert.equal(plan.stats.cleaned, 2)
  assert.equal(plan.stats.cleanedImages, 2)
})

test('23. keepRecentImages keeps the newest derived screenshots', () => {
  const messages = [userMessage()]
  for (let i = 1; i <= 3; i += 1) messages.push(derivedResult('d-' + i, [textBlock('shot ' + i), image(70000)]))
  const mark = { v: 1, sessionId: 's', at: 1, summary: 'three shots', resultKeys: messages.slice(1).map((m) => derivedKey(m)) }
  const plan = planRewrite(messages, mark, sweepConfig({ keepRecentImages: 2 }))
  assert.equal(plan.stats.cleaned, 1)
  assert.match(plan.messages[1].content[0].text, /\[已完成\] three shots/)
  assert.equal(plan.messages[2].content[1].type, 'image', 'the newer two keep their images')
  assert.equal(plan.messages[3].content[1].type, 'image')
})

test('24. image tokens come from pixels, not from the PNG size', () => {
  assert.equal(imageTokensOf(image(250000)), Math.ceil((1280 * 720) / 750))
  const noDims = { type: 'image', attachment: { bytes: 30000 } }
  assert.equal(imageTokensOf(noDims), 10000, 'falls back to bytes/3 only without dimensions')
  assert.equal(imageTokensOf({ type: 'image', attachment: {} }), 0)
})

test('25. the reminder is short, and the done-criterion lives in the static section', () => {
  const rich = reminderText({ results: 12, saveTokens: 8600 })
  assert.match(rich, /本项有未折结果；原文不再需要就在 run_code 调 tools\.fold_step\(/)
  assert.ok(!/仅提示|请现在收尾|已催/.test(rich), 'a status line states the action, not pressure or a passive notice')
  assert.ok(!/已完成并验证|里程碑/.test(rich), '0.3.11: the line names the need for the original, not a stage')
  assert.match(rich, /1 万级 token/)
  assert.ok(!/\d+ 条结果/.test(rich), 'no exact count: it would change on every result')
  assert.ok(!rich.includes('判据'), 'the criterion belongs to the static section, not to a per-request line')

  const idle = reminderText({ results: 3, saveTokens: 0 })
  assert.equal(idle, '本项有未折结果；原文不再需要就在 run_code 调 tools.fold_step({ summary: "…" })。')
  assert.ok(idle.length <= 64, 'nothing to save -> still short with the real path: ' + idle.length + ' chars')
  assert.ok(idle.length >= 62 && idle.length <= 64, '0.3.13: +18 chars for the run_code/tools path, not a rewritten criterion: ' + idle.length)
  assert.ok(!idle.includes('几条'), 'not even a count: the line must be constant')
})

test('26. reminder bands keep the snapshot stable across consecutive results', () => {
  // nothing to save: the line is CONSTANT, so it can never re-send the snapshot
  const idle = [3, 4, 5, 6, 7, 8, 9, 12, 25].map((results) => reminderText({ results, saveTokens: 0 }))
  assert.equal(new Set(idle).size, 1, 'measured failure: 8 re-sends in a 15-step task')

  // 0.1.10: the count word is gone entirely. Measured 0.1.9 failure: '几条' turned into
  // '十来条' mid-item and re-sent the whole runtime-context snapshot for a word that adds
  // nothing the size band does not already say.
  const counts = [3, 4, 9, 10, 11, 12, 25, 40].map((results) => reminderText({ results, saveTokens: 4100 }))
  assert.equal(new Set(counts).size, 1, 'the result count never changes the line')

  const base = { results: 12 }
  assert.equal(reminderText({ ...base, saveTokens: 4100 }), reminderText({ ...base, saveTokens: 4900 }), 'same size band')
  assert.notEqual(reminderText({ ...base, saveTokens: 4100 }), reminderText({ ...base, saveTokens: 12000 }), 'size band crossed')
})

test('27. pendingResults: current item only, claimed keys excluded, split per entry', () => {
  const messages = [
    userMessage(),
    callMessage('c1', 'run_code'), resultMessage('c1', [image(80000)]),
    callMessage('c2', 'run_code'), resultMessage('c2', [textBlock('log line'), image(70000)]),
  ]
  const claimed = new Set([keyOf(messages[2])])
  const pending = pendingResults(messages, { claimed })
  assert.equal(pending.results, 1, 'the already-claimed result is not pending')
  assert.equal(pending.images, 1)
  assert.equal(pending.startIndex, 1, 'an item starts after the last genuine user message')
  assert.equal(pending.entries[0].key, keyOf(messages[4]))
  assert.equal(pending.entries[0].imageBytes, 70000)
  assert.equal(pending.entries[0].textBytes, Buffer.byteLength('log line'))

  const after = pendingResults(messages, { previousBoundary: 'c1' })
  assert.equal(after.results, 1)
  assert.equal(after.entries[0].callId, 'c2', 'the previous boundary cuts earlier results')

  const lost = pendingResults(messages, { previousBoundary: 'gone' })
  assert.equal(lost.boundaryLost, true, 'a vanished boundary is still observable')
  assert.equal(lost.startIndex, 1, 'but recovery uses the last genuine user message as its floor')
  assert.equal(lost.results, 2, 'the recovered window is claimable in this same fold')
  assert.deepEqual(lost.entries.map((entry) => entry.callId), ['c1', 'c2'])
  assert.equal(lost.lastCallId, 'c2', 'and the newest call is still the anchor for the next mark')
})

test('28. summarizeResults sums the split without mixing currencies', () => {
  const total = summarizeResults([
    { images: 1, bytes: 1000, imageBytes: 900, textBytes: 100, imageTokens: 50, textTokens: 25 },
    { images: 0, bytes: 400, imageBytes: 0, textBytes: 400, imageTokens: 0, textTokens: 100 },
  ])
  assert.equal(total.results, 2)
  assert.equal(total.images, 1)
  assert.equal(total.bytes, 1400)
  assert.equal(total.imageBytes, 900)
  assert.equal(total.textBytes, 500)
  assert.equal(total.imageTokens, 50)
  assert.equal(total.textTokens, 125)
  assert.equal(total.tokens, 175)
})

test('29. keepRecentImages defaults to 2 (P4: one kept shot was too aggressive)', () => {
  assert.equal(DEFAULTS.keepRecentImages, 2)
  assert.equal(resolveConfig({}).keepRecentImages, 2)
})

// ---------------------------------------------------------------------------
// 0.1.7 regressions: key stability, cross-topic containment, reminder wording
// ---------------------------------------------------------------------------

test('30. a mark survives the host rewriting the result content (S2)', () => {
  const before = resultMessage('c1', [textBlock('original 40 KB of file content')])
  const messages = [userMessage(), callMessage('c1', 'run_code'), before]
  const mark = markFor(messages, 'item')
  // compaction's tool-result-pruner replaces the content: same call id, new content
  const pruned = { ...before, content: [textBlock('head [...] tool result middle pruned [... ] tail')] }
  const after = [userMessage(), callMessage('c1', 'run_code'), pruned]
  const plan = planRewrite(after, mark, sweepConfig({ cleanLargeText: true, largeBytes: 16, minBytes: 0 }))
  assert.equal(plan.stats.matched, 1, 'the call id still matches')
  assert.equal(plan.stats.cleaned, 1, 'so the result can still be folded')
})

test('31. a PTC screenshot mark survives image-offload replacing the image block (S2)', () => {
  const shot = { id: 'm-shot', role: 'user', source: { kind: 'ptc-mode' }, content: [textBlock('screen'), image(90000)] }
  const mark = { v: 1, sessionId: 's', at: 1, summary: 'shot', resultKeys: [derivedKey(shot)] }
  const offloaded = { ...shot, content: [textBlock('screen'), textBlock('[image offloaded]')] }
  const plan = planRewrite([userMessage(), offloaded], mark, sweepConfig({ cleanLargeText: true, largeBytes: 16, minBytes: 0 }))
  assert.equal(plan.stats.matched, 1, 'the mark still finds its result: no key drift')
  // Nothing left to fold: the host already replaced the image, and a text-only ptc-mode
  // message counts as a notice, not payload (G2). The point of this test is the match.
  assert.equal(plan.stats.cleaned, 0)
})

test('32. an already folded result is never folded twice (stable counts, stable prefix)', () => {
  const messages = [userMessage(), callMessage('c1', 'run_code'), resultMessage('c1', [image(80000)])]
  const mark = markFor(messages, 'only item')
  const first = planRewrite(messages, mark, sweepConfig())
  assert.equal(first.stats.cleaned, 1)
  const again = planRewrite(first.messages, mark, sweepConfig())
  assert.equal(again.stats.cleaned, 0, 'nothing new to fold')
  assert.equal(again.stats.alreadySwept, 1)
  assert.equal(again.messages[2].content[0].text, first.messages[2].content[0].text, 'byte-identical')
})

test('33. includePrevious stops at the previous topic (S3)', () => {
  const earlier = [userMessage(), callMessage('old', 'run_code'), resultMessage('old', [image(400000)])]
  const later = [userMessage(), callMessage('new', 'run_code'), resultMessage('new', [image(400000)])]
  const messages = [...earlier, ...later]
  const window = claimWindow(messages, null, { ignoreUserBoundary: true })
  const scan = scanResults(messages, window.startIndex, new Set())
  assert.deepEqual(scan.entries.map((entry) => entry.callId), ['new'], 'the earlier topic is out of reach')
})

test('34. includePrevious crosses the latest user message only when a mark anchors the item', () => {
  // item 1 closed at c1, then c2 ran BEFORE the user interjected, then c3 continued
  const messages = [
    userMessage(),
    callMessage('c1', 'run_code'), resultMessage('c1', [image(50000)]),
    callMessage('c2', 'run_code'), resultMessage('c2', [image(50000)]),
    userMessage(),
    callMessage('c3', 'run_code'), resultMessage('c3', [image(50000)]),
  ]
  const strict = claimWindow(messages, 'c1', {})
  assert.equal(strict.startIndex, 6, 'normally only work after the latest user message counts')
  const relaxed = claimWindow(messages, 'c1', { ignoreUserBoundary: true })
  assert.equal(relaxed.startIndex, 3, 'the anchored rescue also reaches c2, behind the interjection')
  assert.equal(relaxed.crossedUser, true)
})

test('35. includePrevious with a lost boundary does not reset the item', () => {
  const messages = [userMessage(), callMessage('c2', 'run_code'), resultMessage('c2', [image(50000)])]
  const window = claimWindow(messages, 'gone-call-id', { ignoreUserBoundary: true })
  assert.equal(window.boundaryLost, true, 'the vanished anchor is still reported')
  assert.equal(window.startIndex, 1, 'but the topic floor remains the usable boundary')
})

test('36. migrateKey drops the old content-hash suffix and keeps new keys', () => {
  assert.equal(migrateKey('call_abc:1a2b3c4d'), 'call_abc')
  assert.equal(migrateKey('call_abc'), 'call_abc')
  assert.equal(migrateKey('ptc:msg-1:deadbeef'), 'ptc:msg-1')
  assert.equal(migrateKey('ptc:sha:deadbeef'), 'ptc:sha:deadbeef')
  assert.equal(migrateKey(''), '')
})

test('37. a text-only ptc-mode notice is not folded like a screenshot (G2)', () => {
  const notice = { id: 'n-1', role: 'user', source: { kind: 'ptc-mode' }, content: [textBlock('output spilled to disk: /tmp/x.txt')] }
  const mark = { v: 1, sessionId: 's', at: 1, summary: 'item', resultKeys: [derivedKey(notice)] }
  const plan = planRewrite([userMessage(), notice], mark, sweepConfig({ cleanLargeText: true, largeBytes: 8, minBytes: 0 }))
  assert.equal(plan.stats.cleaned, 0, 'a notice is not payload we fold')
  assert.equal(plan.messages[1], notice)
})
// ---------------------------------------------------------------------------
// 0.1.11: one verified step is one item (fold step-sized results, not only tasks)
// ---------------------------------------------------------------------------

test('38. step-sized text folds by default (cleanAllText), tiny text still stays', () => {
  const step = [
    userMessage(),
    callMessage('c1', 'run_code'),
    resultMessage('c1', [textBlock('ok 65 tests passed in 2.0s\n'.repeat(40))]),
  ]
  const plan = planRewrite(step, markFor(step, '测试 65/65 全绿'), sweepConfig())
  assert.equal(plan.stats.cleaned, 1, 'a ~1.4 KB test output is a verified step: fold it')
  assert.match(plan.messages[2].content[0].text, /\[已完成\] 测试 65\/65 全绿/)

  const legacy = planRewrite(step, markFor(step, 'legacy'), sweepConfig({ cleanAllText: false }))
  assert.equal(legacy.stats.cleaned, 0, 'cleanAllText:false restores the old large-text-only rule')
  assert.ok(legacy.stats.tooSmall >= 1)

  const tiny = [
    userMessage(),
    callMessage('c2', 'run_code'),
    resultMessage('c2', [textBlock('ok')]),
  ]
  const kept = planRewrite(tiny, markFor(tiny, 'tiny'), sweepConfig())
  assert.equal(kept.stats.cleaned, 0, 'below minBytes folding would cost more than it saves')
  assert.ok(kept.stats.tooSmall >= 1)
})

test('39. pendingHint (0.3.10): one fixed decision checkpoint -- no count, no per-request churn', () => {
  assert.equal(pendingHint({ results: 0, bytes: 0, saveTokens: 0 }), '')
  assert.equal(pendingHint({ results: 0, bytes: 9000, saveTokens: 900 }), '', 'nothing claimable means no line')
  assert.equal(pendingHint(null), '')
  assert.equal(pendingHint({ results: 1, bytes: 10 }), CHECKPOINT_HINT)
  const hint = pendingHint({ results: 12, bytes: 33030, saveTokens: 8200 })
  assert.equal(hint, pendingHint({ results: 1, bytes: 2048, saveTokens: 0 }), 'counts and size never change the wording')
  assert.equal(hint, pendingHint({ results: 19, bytes: 48973, saveTokens: 7054 }), 'same text at every pending size')
  assert.ok(hint.startsWith('[dsh-task-sweep] 检查点：'))
  assert.match(hint, /看一眼就懂、原文不再需要就在 run_code 调 tools\.fold_step\(\{summary:"…"\}\)/)
  assert.match(hint, /还用原文就留着或传 \{keepRecent:N\}/)
  assert.match(hint, /不折也可以/)
  assert.ok(!/已完成并验证|阶段|里程碑|not a read|不算.*已完成项/i.test(hint), '0.3.11: criterion is need for the original, never a stage or tool-source ban')
  assert.ok(!/已催|请现在收尾|仅提示|立即|必须/.test(hint), 'neutral checkpoint, never pressure: ' + hint)
  assert.ok(!/\d+ 条|省|K\)|KB/.test(hint), 'no status count or invoice: ' + hint)
  assert.ok(hint.length <= 110, '0.3.13 path-bearing checkpoint stays within 110 code units: ' + hint.length + ' -> ' + hint)
  assert.ok(Buffer.byteLength(hint, 'utf8') <= 190, '0.3.13 checkpoint stays within 190 B: ' + Buffer.byteLength(hint, 'utf8') + ' B')
  // Probe-only extras stay opt-in and are not part of the shipped checkpoint.
  const withSaving = pendingHint({ results: 12, bytes: 33030, saveTokens: 8200 }, { showSaving: true })
  assert.equal(withSaving, CHECKPOINT_HINT + '（省 8.2k）')
  assert.equal(pendingHint({ results: 1, bytes: 1000, saveTokens: 0 }, { showSaving: true }), CHECKPOINT_HINT)
  const withCounts = pendingHint({ results: 12, bytes: 33030 }, { showCounts: true })
  assert.equal(withCounts, CHECKPOINT_HINT + '（待折 12 条/32KB）')
  const lost = pendingHint({ results: 2, bytes: 4096, saveTokens: 0, boundaryLost: true })
  assert.equal(lost, CHECKPOINT_HINT, 'recovery uses the same fixed checkpoint')
  assert.ok(!/重新立锚|压缩后边界丢失/.test(lost), 'a lost boundary is no longer an empty-window instruction')
})

test('40. attachHint rides the newest foldable result, never mutates or touches folded/error results', () => {
  const a = resultMessage('c1', [textBlock('first output')])
  const b = resultMessage('c2', [textBlock('second output')])
  const messages = [userMessage(), callMessage('c1', 'run_code'), a, callMessage('c2', 'run_code'), b]
  const out = attachHint(messages, '〔hint〕')
  assert.equal(out.length, messages.length)
  assert.equal(out[4].content.length, 2, 'appended as one extra text block')
  assert.equal(out[4].content[0].text, 'second output', 'the payload comes first')
  assert.equal(out[4].content[1].text, '〔hint〕')
  assert.equal(out[2], messages[2], 'the other results are untouched objects')
  assert.equal(messages[4].content.length, 1, 'input never mutated')

  const asString = messages.map((message, index) => (index === 4 ? { ...message, content: 'second output' } : message))
  const stringOut = attachHint(asString, '〔hint〕')
  assert.equal(stringOut[4].content, 'second output\n\n〔hint〕', 'string content gets a blank line before the hint')
  assert.equal(asString[4].content, 'second output', 'string input never mutated')

  const failed = { ...b, isError: true, content: [textBlock('boom')] }
  const withError = [userMessage(), callMessage('c1', 'run_code'), a, callMessage('c2', 'run_code'), failed]
  assert.equal(attachHint(withError, '〔hint〕')[2].content[1].text, '〔hint〕', 'a failed result is evidence: skip it')

  const folded = { ...b, content: [textBlock('[已完成] done')] }
  const withFolded = [userMessage(), callMessage('c1', 'run_code'), a, callMessage('c2', 'run_code'), folded]
  assert.equal(attachHint(withFolded, '〔hint〕')[2].content[1].text, '〔hint〕', 'an already folded result is not re-hinted')

  assert.equal(attachHint(messages, ''), messages)
  assert.equal(attachHint([userMessage()], '〔hint〕').length, 1)
})

test('41. 0.1.11 defaults: fold step-sized text, remind on the first result, coarse small band', () => {
  assert.equal(DEFAULTS.cleanAllText, true)
  assert.equal(resolveConfig({}).cleanAllText, true)
  assert.equal(resolveConfig({ cleanAllText: false }).cleanAllText, false)
  assert.equal(DEFAULTS.remindMinResults, 1)
  assert.equal(DEFAULTS.remindMinBytes, 2048)
  assert.equal(resolveConfig({}).remindMinResults, 1)

  const small = reminderText({ results: 2, saveTokens: 400 })
  assert.match(small, /数百 token/)
  assert.match(small, /原文不再需要就在 run_code 调 tools\.fold_step\(/)
  const bands = [100, 400, 999].map((saveTokens) => reminderText({ results: 2, saveTokens }))
  assert.equal(new Set(bands).size, 1, 'small savings are one constant band too')
})

// ---------------------------------------------------------------------------
// 0.1.12: a mark anchors the item across user interjections; the nudge escalates
// ---------------------------------------------------------------------------

test('42. crossUserMessages: a mark reaches past a mid-item user message; without a mark it never does', () => {
  const messages = [
    userMessage(),
    callMessage('c1', 'run_code'), resultMessage('c1', [textBlock('one')]),
    callMessage('c2', 'run_code'), resultMessage('c2', [textBlock('two')]),
    userMessage(),
    callMessage('c3', 'run_code'), resultMessage('c3', [textBlock('three')]),
  ]
  const strict = claimWindow(messages, 'c1', {})
  assert.equal(strict.startIndex, 6, 'without crossing only work after the latest user message counts')
  const crossed = claimWindow(messages, 'c1', { crossUserMessages: true })
  assert.equal(crossed.startIndex, 3, 'the anchor rescues c2, produced before the interjection')
  assert.equal(crossed.crossedUser, true)

  // no anchor anywhere: crossing must not be invented
  const noMark = claimWindow(messages, null, { crossUserMessages: true })
  assert.equal(noMark.startIndex, 6)
  const lost = claimWindow(messages, 'gone', { crossUserMessages: true })
  assert.equal(lost.boundaryLost, true, 'a vanished mark still resets instead of guessing')
  assert.equal(lost.startIndex, 6, 'recovery falls back to the topic floor and never crosses it')
  assert.equal(lost.crossedUser, false)
})

test('43. pendingResults honors crossUserMessages, and the default stays conservative', () => {
  const messages = [
    userMessage(),
    callMessage('c1', 'run_code'), resultMessage('c1', [textBlock('a'.repeat(2000))]),
    callMessage('c2', 'run_code'), resultMessage('c2', [textBlock('b'.repeat(2000))]),
    userMessage(),
    callMessage('c3', 'run_code'), resultMessage('c3', [textBlock('c'.repeat(2000))]),
  ]
  const strict = pendingResults(messages, { previousBoundary: 'c1', claimed: new Set() })
  assert.deepEqual(strict.entries.map((e) => e.callId), ['c3'])
  const crossed = pendingResults(messages, { previousBoundary: 'c1', claimed: new Set(), crossUserMessages: true })
  assert.deepEqual(crossed.entries.map((e) => e.callId), ['c2', 'c3'], 'the interrupted step becomes claimable again')
})

test('44. 0.3.12: first sight is the neutral checkpoint; ignored checkpoints get the fixed follow-up at 3/7/15...', () => {
  const counts = { results: 7, bytes: 10811, saveTokens: 12502 }
  for (const streak of [undefined, null, 1, 2, 0, -1, NaN]) {
    assert.equal(pendingHint(counts, { streak }), CHECKPOINT_HINT, 'first sight stays the neutral checkpoint: streak ' + streak)
    assert.equal(hintKindFor(streak), 'checkpoint')
  }
  for (const streak of [3, 7, 15, 31, 99]) {
    assert.equal(pendingHint(counts, { streak }), FOLLOWUP_HINT, 'an ignored checkpoint gets the fixed follow-up at streak ' + streak)
    assert.equal(hintKindFor(streak), 'followup')
    assert.equal(pendingHint({ results: 1, bytes: 10, saveTokens: 0 }, { streak }), FOLLOWUP_HINT, 'same fixed follow-up at any pending size')
  }
  assert.equal(hintKindFor('3'), 'followup', 'numeric strings from a log still classify')
  assert.equal(hintKindFor('nope'), 'checkpoint')
  for (const text of [CHECKPOINT_HINT, FOLLOWUP_HINT]) {
    assert.ok(!/已催|请现在收尾|仅提示/.test(text))
    assert.match(text, /在 run_code 调 tools\.fold_step/, 'names the host entry and the actual bound function')
    assert.ok(!/(?<!tools\.)fold_step/.test(text), 'never presents fold_step as a bare top-level function: ' + text)
  }
  assert.match(CHECKPOINT_HINT, /原文不再需要就在 run_code 调 tools\.fold_step/)
  assert.ok(!/已完成并验证|里程碑/.test(CHECKPOINT_HINT), '0.3.11: the need criterion replaces verified-stage wording')
  // 0.3.12: the follow-up is an ask with executable low-cost actions and an honest defer.
  assert.ok(FOLLOWUP_HINT.length <= 200 && Buffer.byteLength(FOLLOWUP_HINT, 'utf8') <= 300,
    '0.3.13 fixed follow-up with the real path stays short (173 chars / 279 B): ' + FOLLOWUP_HINT.length + ' chars / ' + Buffer.byteLength(FOLLOWUP_HINT, 'utf8') + ' B')
  assert.match(FOLLOWUP_HINT, /催办/)
  assert.match(FOLLOWUP_HINT, /现在/)
  assert.match(FOLLOWUP_HINT, /在 run_code 调 tools\.fold_step\(\{summary:"…"\}\) 或 tools\.fold_step\(\{auto:true\}\)/)
  assert.match(FOLLOWUP_HINT, /\{auto:true\}/)
  assert.match(FOLLOWUP_HINT, /keepRecent:N/)
  assert.match(FOLLOWUP_HINT, /snoozeTurns:N/)
  assert.match(FOLLOWUP_HINT, /不要为消提醒误折还要用的原文/)
  assert.ok(!/已催|请现在收尾|仅提示|阶段|里程碑/.test(FOLLOWUP_HINT), 'never the harmful pressure wording')
  assert.ok(!/\d+\s*条|省|KB|token|次/.test(FOLLOWUP_HINT), 'no count, streak or saving invoice: ' + FOLLOWUP_HINT)
  // The streak only picks the fixed tier; counts and size never change the wording inside a tier.
  assert.equal(pendingHint({ results: 19, bytes: 48973, saveTokens: 7054 }, { streak: 3 }), pendingHint({ results: 1, bytes: 1, saveTokens: 0 }, { streak: 3 }))
  // Probe-only extras still append to whichever tier was picked.
  assert.equal(pendingHint({ results: 12, bytes: 33030, saveTokens: 8200 }, { streak: 3, showSaving: true }), FOLLOWUP_HINT + '（省 8.2k）')
  assert.equal(pendingHint({ results: 12, bytes: 33030 }, { streak: 7, showCounts: true }), FOLLOWUP_HINT + '（待折 12 条/32KB）')
  assert.equal(pendingHint({ results: 12, bytes: 33030, saveTokens: 8200 }, { streak: 3, showCounts: true, showSaving: true }), FOLLOWUP_HINT + '（待折 12 条/32KB）（省 8.2k）')
  const lost = pendingHint({ results: 4, bytes: 4096, saveTokens: 0, boundaryLost: true }, { streak: 99 })
  assert.equal(lost, FOLLOWUP_HINT, 'recovery uses the same tier the streak picks')
  assert.ok(!/重新立锚|压缩后边界丢失/.test(lost), 'the regular wording replaces the old re-anchor line')
  assert.equal(pendingHint({ results: 4, bytes: 4096, saveTokens: 0, boundaryLost: true }, { streak: 1 }), CHECKPOINT_HINT)
  for (const bad of [0, -1, 1.5, NaN, Infinity, '3', null, undefined]) assert.equal(shouldEmitHint(bad), false)

  // Geometric repeat cadence unchanged: 1, 3, 7, 15, 31... (2^k - 1), silent in between.
  const emitted = []
  for (let streak = 1; streak <= 40; streak += 1) if (shouldEmitHint(streak)) emitted.push(streak)
  assert.deepEqual(emitted, [1, 3, 7, 15, 31])
})

test('45. a failed tool result is never pending work, but it still anchors the item (C12)', () => {
  const messages = [
    userMessage(),
    callMessage('c1', 'run_code'), resultMessage('c1', [image(90000)]),
    callMessage('c2', 'run_code'), { ...resultMessage('c2', [image(90000)]), isError: true },
  ]
  const pending = pendingResults(messages, { claimed: new Set() })
  assert.deepEqual(pending.entries.map((entry) => entry.callId), ['c1'], 'the failed result is not claimable')
  assert.equal(pending.results, 1)
  assert.equal(pending.images, 1)
  assert.equal(pending.lastCallId, 'c2', 'it is still the anchor the next mark and fold need')
  assert.equal(pending.errorResults, 1, 'and it is reported, never silently dropped')
  assert.ok(pending.errorBytes > 0, 'with its own size: ' + pending.errorBytes)

  // The regression this test exists for: an error-only window used to report one pending
  // result of ~176 KB, which no fold can ever release.
  const onlyFailed = [
    userMessage(),
    callMessage('c3', 'run_code'), { ...resultMessage('c3', [image(200000)]), isError: true },
  ]
  const empty = pendingResults(onlyFailed, { claimed: new Set() })
  assert.equal(empty.results, 0, 'an error-only item has no pending work')
  assert.equal(empty.bytes, 0, 'and promises no saving either')
  assert.equal(empty.images, 0)
  assert.equal(empty.errorResults, 1)
  assert.equal(empty.lastCallId, 'c3', 'the anchor survives an error-only window')
})



/* ------------------------------------------------------------------------------------------
 * 0.2.7: historical run_code bodies (plan task 9).
 * A run_code program is replayed on every later request; folding it must not disturb the
 * pairing, the message count, or the position of anything else.
 * --------------------------------------------------------------------------------------- */

const argsCall = (callId, body, toolName = 'run_code') => ({
  id: 'a-' + callId,
  role: 'assistant',
  source: { kind: 'model', provider: 'fake', model: 'm' },
  content: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(body) }],
})

const argsItems = () => [
  userMessage(),
  argsCall('c1', { description: '跑测试', code: 'x'.repeat(2000) }),
  resultMessage('c1', [textBlock('y'.repeat(2000))]),
  argsCall('c2', { description: '读文件', code: 'z'.repeat(2000) }),
  resultMessage('c2', [textBlock('w'.repeat(2000))]),
]

test('0.2.7 a: a finished item\'s call bodies are folded, id and name kept, marker is valid JSON', () => {
  const messages = argsItems()
  const mark = markFor([messages[1], messages[2]], '第一项')
  const plan = planRewrite(messages, mark, sweepConfig())

  assert.equal(plan.messages.length, messages.length, 'the message count never changes')
  assert.equal(plan.stats.argsSwept, 1, 'one call belongs to the finished item')
  assert.ok(plan.stats.argsBytes > 1800, 'and its body is what was released: ' + plan.stats.argsBytes)

  const folded = plan.messages[1]
  const block = folded.content[0]
  assert.equal(block.type, 'tool-call')
  assert.equal(block.id, 'c1', 'the call id is the whole pairing')
  assert.equal(block.name, 'run_code', 'the name is replayed too')
  assert.equal(typeof block.arguments, 'string', 'arguments stays a JSON string, never a sentence')
  const parsed = JSON.parse(block.arguments)
  assert.match(parsed._swept, /\[参数已折叠\] run_code · 2\.0 KB · 跑测试/, 'size and purpose are in the marker')

  // The call the finished item does not own is untouched, by identity.
  assert.equal(plan.messages[3], messages[3], 'an unfinished item\'s call keeps its body')
  assert.equal(plan.messages[4], messages[4])
})

test('0.3.1 c: the folded shape keeps every required argument, so history never teaches a broken call', () => {
  // The model reads its own history back. A placeholder that drops a required key is a
  // broken call to imitate: run_code was folded down to {_swept, code}, and the model then
  // emitted calls with no description at all, which the endpoint rejects as invalid.
  const messages = argsItems()
  const mark = markFor([messages[1], messages[2]], '第一项')
  const plan = planRewrite(messages, mark, sweepConfig())
  const parsed = JSON.parse(plan.messages[1].content[0].arguments)

  for (const key of ['code', 'description']) {
    assert.ok(key in parsed, 'the folded call still carries the required key: ' + key)
  }
  assert.equal(parsed.description, '[已折叠]', 'description carries the marker, not a payload')
  assert.equal(Object.keys(parsed)[0], '_swept', 'the marker key still comes first')
})

test('0.3.2 d: a folded code body is inert, and points back at the original', () => {
  // Two real failures behind this one: the model re-sent the folded value as a program and the
  // evaluator threw "ReferenceError: 已折叠 is not defined"; and it had no way back to its own
  // body. So code must start with a comment and carry the spill path when one is known.
  const messages = argsItems()
  const mark = markFor([messages[1], messages[2]], '第一项')
  const plan = planRewrite(messages, mark, sweepConfig())
  const parsed = JSON.parse(plan.messages[1].content[0].arguments)
  assert.ok(/^\/\//.test(parsed.code), 'a mis-copied body is a comment, not an identifier: ' + parsed.code)

  const pointed = planRewrite(messages, { ...mark, spill: 'E:/tmp/spill-x.jsonl' }, sweepConfig())
  const withPath = JSON.parse(pointed.messages[1].content[0].arguments)
  assert.match(withPath.code, /E:\/tmp\/spill-x\.jsonl/, 'the placeholder says where the original is')
})

test('0.2.7 b: an already-marked body is never recomputed (the prefix stays byte-identical)', () => {
  const messages = argsItems()
  const mark = markFor([messages[1], messages[2]], '第一项')
  const first = planRewrite(messages, mark, sweepConfig())
  const marked = first.messages[1].content[0].arguments

  // Second request over the already-rewritten history: same marks, same window.
  const second = planRewrite(first.messages, mark, sweepConfig())
  assert.equal(second.stats.argsSwept, 0, 'nothing new to fold')
  assert.equal(second.messages[1].content[0].arguments, marked, 'the marker is left exactly as it was')
  assert.equal(second.stats.saveBytes, 0, 'and it does not claim the same saving twice')
})

test('0.2.7 c: foldToolArgs:false restores the old request byte for byte', () => {
  const messages = argsItems()
  const mark = markFor([messages[1], messages[2]], '第一项')
  const plan = planRewrite(messages, mark, sweepConfig({ foldToolArgs: false }))
  assert.equal(plan.stats.argsSwept, 0)
  assert.equal(plan.messages[1], messages[1], 'the assistant message is returned by identity')
})

test('0.2.7 d: a body under toolArgsMinBytes is not worth its own marker line', () => {
  const messages = [
    userMessage(),
    argsCall('c1', { description: 'tiny', code: 'x' }),
    resultMessage('c1', [textBlock('y'.repeat(2000))]),
  ]
  const mark = markFor([messages[1], messages[2]], '小项')
  const plan = planRewrite(messages, mark, sweepConfig({ toolArgsMinBytes: 512 }))
  assert.equal(plan.stats.argsSwept, 0)
  assert.equal(plan.messages[1], messages[1])
})

test('0.2.7 e: only run_code is folded; other tools keep their arguments', () => {
  const messages = [
    userMessage(),
    argsCall('c1', { file_path: 'E:/x/y.md', limit: 50 }, 'read'),
    resultMessage('c1', [textBlock('y'.repeat(2000))]),
    argsCall('c2', { command: 'ls -la', description: 'list' }, 'ops_bash'),
    resultMessage('c2', [textBlock('z'.repeat(2000))]),
  ]
  const mark = markFor([messages[1], messages[2], messages[3], messages[4]], '读与列目录')
  const plan = planRewrite(messages, mark, sweepConfig())
  assert.equal(plan.stats.argsSwept, 0)
  assert.equal(plan.messages[1], messages[1])
  assert.equal(plan.messages[3], messages[3])
})

test('0.2.7 f: object-shaped arguments work too (fixtures differ from the wire)', () => {
  const messages = [
    userMessage(),
    { id: 'a-1', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'tool-call', id: 'c1', name: 'run_code', arguments: { description: '对象形态', code: 'q'.repeat(2000) } }] },
    resultMessage('c1', [textBlock('y'.repeat(2000))]),
  ]
  const mark = markFor([messages[1], messages[2]], '对象形态')
  const plan = planRewrite(messages, mark, sweepConfig())
  assert.equal(plan.stats.argsSwept, 1)
  assert.equal(typeof plan.messages[1].content[0].arguments, 'string')
  assert.match(JSON.parse(plan.messages[1].content[0].arguments)._swept, /对象形态/)
})

test('0.2.7 g: keep:true protects the item\'s bodies with its results', () => {
  const messages = argsItems()
  const mark = markFor([messages[1], messages[2]], '保留项')
  mark.keep = true
  const plan = planRewrite(messages, mark, sweepConfig())
  assert.equal(plan.stats.argsSwept, 0, 'a kept item is not a finished item')
})

test('0.3.3 P0-2: argsPurpose truncation never leaves a lone surrogate', () => {
  const description = 'a'.repeat(59) + '😀'
  const messages = [{
    role: 'assistant',
    content: [{ type: 'tool-call', id: 'c9', name: 'run_code', arguments: JSON.stringify({ code: 'console.log(1)', description }) }],
  }]
  const owners = new Map([['c9', { spill: undefined }]])
  const plan = planToolArgs(messages, { foldToolArgs: true, foldToolArgsFor: ['run_code'], toolArgsMinBytes: 1 }, { owners })
  const parsed = JSON.parse(plan.map.get(0)[0].arguments)
  assert.equal(hasLoneSurrogate(parsed._swept), false, 'the marker text is valid Unicode')
  assert.ok(parsed._swept.endsWith(' · ' + 'a'.repeat(59)), 'the cut emoji is dropped whole, not split')
})

test('0.3.9: a lost boundary recovers the last topic floor and never reaches an older topic', () => {
  const messages = [
    userMessage(),
    callMessage('old1', 'run_code'), resultMessage('old1', [textBlock('old'.repeat(600))]),
    { ...userMessage(), id: 'u-2' },
    callMessage('new1', 'run_code'), resultMessage('new1', [textBlock('a'.repeat(2000))]),
    callMessage('new2', 'run_code'), resultMessage('new2', [textBlock('b'.repeat(2000))]),
    { id: 'u-ctx', role: 'user', source: { kind: 'runtime-context' }, content: [textBlock('context')] },
  ]
  for (const options of [{}, { crossUserMessages: true }, { ignoreUserBoundary: true }]) {
    const lost = pendingResults(messages, { previousBoundary: 'gone', ...options })
    assert.equal(lost.boundaryLost, true, 'the missing anchor is still reported')
    assert.equal(lost.startIndex, 4, 'recovery starts after the last GENUINE user message')
    assert.deepEqual(lost.entries.map((entry) => entry.callId), ['new1', 'new2'], 'only the current topic is claimable')
    assert.equal(lost.entries.some((entry) => entry.callId === 'old1'), false, 'the older topic is never reached')
  }
})
