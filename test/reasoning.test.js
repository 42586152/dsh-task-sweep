import test from 'node:test'
import assert from 'node:assert/strict'
import { planReasoning, planRewrite, resolveConfig, REASONING_MARK } from '../lib/rewrite.js'

// 0.2.1: earlier turns' thinking folded out of the request. The rules that matter are the ones
// that keep the prompt cache alive: a persisted frontier the fold never walks back behind, a
// tail-first start on a session that is already long, and byte-identical output between requests.

const turn = (chars, extra = {}) => ({
  role: 'assistant',
  content: [
    { type: 'reasoning', text: 'r'.repeat(chars), signature: 'reasoning_content' },
    { type: 'text', text: 'step ' + chars },
    ...(extra.toolCall ? [{ type: 'tool-call', id: 'c' + chars, name: 'run_code', arguments: { code: 'x' } }] : []),
  ],
})
const reply = (n, chars = 2000) => [
  { role: 'user', content: [{ type: 'text', text: 'go' }] },
  ...Array.from({ length: n }, (_, i) => turn(chars + i)),
]
const cfg = (over = {}) => resolveConfig({ mode: 'apply', ...over })
const thinking = (messages) => messages
  .filter((message) => message.role === 'assistant')
  .map((message) => message.content.find((part) => part.type === 'reasoning').text)

test('first dispatch on a long session folds only the turn that is expiring now', () => {
  const messages = reply(6)
  const plan = planReasoning(messages, cfg())
  assert.equal(plan.stats.reasoningSwept, 1, 'exactly one turn, not the whole backlog')
  assert.equal(plan.frontier, 3, 'the frontier is the edge it started at, and it is persisted')
  assert.deepEqual([...plan.map.keys()], [4], 'the assistant message at position 4 (index 4 of the list)')
  assert.equal(thinking([{ ...messages[4], content: plan.map.get(4) }])[0], REASONING_MARK)
  assert.equal(thinking([messages[3]])[0], messages[3].content[0].text, 'older backlog is frozen')
  assert.equal(thinking([messages[6]])[0], messages[6].content[0].text, 'the last turns stay whole')
})

test('a persisted frontier never walks backwards', () => {
  const messages = reply(6)
  const plan = planReasoning(messages, cfg(), { reasoningFrontier: 0 })
  assert.equal(plan.stats.reasoningSwept, 4, 'frontier 0 unfolds the whole eligible range once')
  assert.equal(plan.frontier, undefined, 'nothing new to persist')
  assert.deepEqual([...plan.map.keys()], [1, 2, 3, 4])
})

test('steady state folds one new turn per request and leaves the rest byte-identical', () => {
  const first = reply(6)
  const second = reply(7)
  const a = planReasoning(first, cfg(), { reasoningFrontier: 3 })
  const b = planReasoning(second, cfg(), { reasoningFrontier: 3 })
  assert.equal(a.stats.reasoningSwept, 1)
  assert.equal(b.stats.reasoningSwept, 2, 'the one from last request plus the newly expired one')
  assert.deepEqual([...a.map.keys()], [4])
  assert.deepEqual([...b.map.keys()], [4, 5])
  const reA = first.map((m, i) => (a.map.has(i) ? { ...m, content: a.map.get(i) } : m))
  const reB = second.map((m, i) => (b.map.has(i) ? { ...m, content: b.map.get(i) } : m))
  for (let i = 0; i <= 4; i += 1) {
    assert.equal(JSON.stringify(reB[i]), JSON.stringify(reA[i]), 'already folded message ' + i + ' is byte-identical')
  }
})

test('an already folded turn is skipped, so the request stays stable', () => {
  const messages = reply(4)
  const folded = messages.map((message) => ({
    ...message,
    content: message.role === 'assistant'
      ? message.content.map((part) => (part.type === 'reasoning' ? { ...part, text: REASONING_MARK } : part))
      : message.content,
  }))
  const plan = planReasoning(folded, cfg(), { reasoningFrontier: 0 })
  assert.equal(plan.stats.reasoningSwept, 0)
  assert.equal(plan.map.size, 0)
})

test('a thinking block below reasoningMinBytes is not worth a marker line', () => {
  const messages = [reply(1, 100)[0], turn(300), turn(2000), turn(2000), turn(2000)]
  const plan = planReasoning(messages, cfg({ reasoningMinBytes: 400 }), { reasoningFrontier: 0 })
  assert.equal(thinking([{ ...messages[1], content: plan.map.get(1) || messages[1].content }])[0].length, 300)
  assert.ok(plan.map.has(2), 'the big one still folds')
})

test('the fold keeps the part, its order and its signature, and touches nothing else', () => {
  const messages = reply(4)
  const source = reply(4)
  const plan = planReasoning(messages, cfg(), { reasoningFrontier: 0 })
  const before = source[2]
  const after = plan.map.get(2)
  assert.ok(after, 'position 2 is inside the folded range')
  assert.notEqual(after, before.content, 'the array is a copy')
  assert.equal(before.content.length, after.length, 'no part is dropped')
  for (let i = 0; i < after.length; i += 1) {
    assert.equal(after[i].type, before.content[i].type, 'part order is unchanged at ' + i)
  }
  assert.equal(after[0].signature, 'reasoning_content', 'the decoder signature survives')
  assert.equal(after[0].text, REASONING_MARK)
  assert.deepEqual(after[1], before.content[1], 'the assistant text is untouched')
  assert.equal(before.content[0].text, source[2].content[0].text, 'the input was not mutated')
})

test('a thinking-field block keeps using its own field', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'go' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'x'.repeat(2000), thinkingSignature: 'sig' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'y'.repeat(2000), thinkingSignature: 'sig' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'z'.repeat(2000), thinkingSignature: 'sig' }] },
  ]
  const plan = planReasoning(messages, cfg({ keepRecentReasoning: 1 }), { reasoningFrontier: 0 })
  const after = plan.map.get(1)
  assert.equal(after[0].thinking, REASONING_MARK)
  assert.equal(after[0].text, undefined, 'no stray text field')
  assert.equal(after[0].thinkingSignature, 'sig')
})

test('reasoningBacklog folds everything outside the window at once, on purpose', () => {
  const messages = reply(6)
  const plan = planReasoning(messages, cfg({ reasoningBacklog: true }), { reasoningFrontier: 5 })
  assert.equal(plan.stats.reasoningSwept, 4)
  assert.equal(plan.frontier, 0, 'the edge is reset so it is persisted once')
})

test('foldReasoning false turns the channel off without touching anything', () => {
  const messages = reply(6)
  const plan = planReasoning(messages, cfg({ foldReasoning: false }))
  assert.equal(plan.map.size, 0)
  assert.equal(plan.stats.reasoningSwept, 0)
  assert.equal(plan.frontier, undefined)
})

test('a stale frontier never folds into the keep window', () => {
  const messages = reply(3)
  const plan = planReasoning(messages, cfg(), { reasoningFrontier: 99 })
  assert.equal(plan.frontier, 0, 'the stale anchor is reset, not clamped to a dead value')
  assert.deepEqual([...plan.map.keys()], [1], 'only the turn outside the window is touched')
  assert.equal(thinking([{ ...messages[2], content: plan.map.get(2) || messages[2].content }])[0], messages[2].content[0].text)
  assert.equal(thinking([{ ...messages[3], content: plan.map.get(3) || messages[3].content }])[0], messages[3].content[0].text)
})

test('observe mode reports the saving but hands back the original request', () => {
  const messages = reply(6)
  const plan = planRewrite(messages, [], cfg({ mode: 'observe' }), { reasoningFrontier: 0 })
  assert.equal(plan.messages, messages, 'the request is untouched')
  assert.equal(plan.stats.reasoningSwept, 4)
  assert.ok(plan.stats.saveTextTokens > 0, 'the saving is still reported')
})

test('apply mode folds reasoning with no mark at all, and the saving is the real byte drop', () => {
  const messages = reply(6)
  const plan = planRewrite(messages, [], cfg(), { reasoningFrontier: 0 })
  assert.notEqual(plan.messages, messages)
  assert.equal(plan.stats.reasoningSwept, 4)
  assert.ok(plan.stats.saveBytes > 0)
  assert.equal(plan.stats.saveBytes, plan.stats.bytesBefore - plan.stats.bytesAfter)
  assert.ok(plan.stats.bytesAfter < plan.stats.bytesBefore)
  assert.equal(plan.stats.saveTokens, plan.stats.saveImageTokens + plan.stats.saveTextTokens)
})

test('compaction resets the frontier instead of stalling the channel forever', () => {
  // The window shrank under the persisted edge: frontier 71, edge 1. A clamp would leave an
  // empty range and stop folding for good, so the anchor restarts at the tail and is persisted.
  const shrunk = reply(3)
  const plan = planReasoning(shrunk, cfg(), { reasoningFrontier: 71 })
  assert.equal(plan.frontier, 0, 'the anchor is reset, not clamped to a dead value')
  assert.equal(plan.stats.reasoningReset, 1, 'the reset is reported')
  assert.equal(plan.stats.reasoningSwept, 1, 'the eligible turn in the new window is folded')
  const later = planReasoning(reply(4), cfg(), { reasoningFrontier: 0 })
  assert.equal(later.stats.reasoningSwept, 2, 'and folding keeps working after the reset')
  assert.equal(later.stats.reasoningReset, 0)
})
