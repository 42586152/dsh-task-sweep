import assert from 'node:assert/strict'
import test from 'node:test'

import { planRewrite, resolveConfig, resultKey } from '../lib/rewrite.js'

// 0.1.20 (P3): a folded result that a later message still points at has to stay put -- folding
// it replaces the payload the sentence refers to with a one-line summary and forces a re-run.
// planRewrite does not rewrite messages itself: the folded results are the entries in
// plan.cleaned, and the plugin applies them.

const textBlock = (value) => ({ type: 'text', text: value })

const userMessage = () => ({
  id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('go')],
})

const callMessage = (callId, toolName) => ({
  id: 'a-' + callId,
  role: 'assistant',
  source: { kind: 'model' },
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

const saidMessage = (id, text) => ({
  id, role: 'assistant', source: { kind: 'model' }, content: [textBlock(text)],
})

const keyOf = (message) => resultKey(message.toolCallId, message.content)

const markFor = (messages) => ({
  v: 1,
  sessionId: 's-1',
  at: 1,
  summary: 'item',
  keep: false,
  resultKeys: messages.filter((m) => m.role === 'tool').map(keyOf),
})

// keepRecentResults mirrors the live profile (0); the built-in default keeps the 2 newest
// results unfolded, which would hide what these cases are about.
const sweepConfig = (over = {}) => resolveConfig({ keepRecentResults: 0, ...over })

const bigText = (head, filler) => textBlock(head + '\n' + filler.repeat(1200))

const PATH = 'E:\\dsh\\plugins\\dsh-task-sweep\\lib\\index.js'

const foldedCallIds = (plan) => plan.cleaned.map((entry) => entry.callId)

test('66. skipReferenced: a result a later message cites by path is left untouched', () => {
  const messages = [
    userMessage(),
    callMessage('c1', 'read'),
    resultMessage('c1', [bigText('reading ' + PATH, 'x')]),
    callMessage('c2', 'read'),
    resultMessage('c2', [bigText('other payload', 'y')]),
    saidMessage('a-2', 'spillFold 在 ' + PATH + ':747'),
  ]
  const plan = planRewrite(messages, markFor(messages), sweepConfig())
  assert.equal(plan.stats.referencedSkipped, 1, 'the cited result is skipped')
  assert.equal(plan.stats.cleaned, 1, 'the uncited one still folds')
  assert.deepEqual(foldedCallIds(plan), ['c2'], 'c1 was cited, so only c2 folds')
})

test('67. skipReferenced=false restores the old behaviour', () => {
  const messages = [
    userMessage(),
    callMessage('c1', 'read'),
    resultMessage('c1', [bigText('reading ' + PATH, 'x')]),
    saidMessage('a-2', 'spillFold 在 ' + PATH + ':747'),
  ]
  const plan = planRewrite(messages, markFor(messages), sweepConfig({ skipReferenced: false }))
  assert.equal(plan.stats.referencedSkipped, 0)
  assert.equal(plan.stats.cleaned, 1)
  assert.deepEqual(foldedCallIds(plan), ['c1'], 'with the switch off nothing is skipped')
})

test('68. skipReferenced: quoting a long id counts as a reference too', () => {
  const id = 'call_00_sTc2xhEJuYG65vBwa3K17904'
  const messages = [
    userMessage(),
    callMessage('c1', 'run'),
    resultMessage('c1', [bigText('call ' + id, 'z')]),
    saidMessage('a-2', '前面那条 ' + id + ' 就是它'),
  ]
  const plan = planRewrite(messages, markFor(messages), sweepConfig())
  assert.equal(plan.stats.referencedSkipped, 1)
  assert.equal(plan.stats.cleaned, 0, 'nothing left to fold')
  assert.deepEqual(foldedCallIds(plan), [])
})

test('69. skipReferenced: a later tool result quoting the text is not a reference', () => {
  const messages = [
    userMessage(),
    callMessage('c1', 'read'),
    resultMessage('c1', [bigText('reading ' + PATH, 'x')]),
    callMessage('c2', 'grep'),
    resultMessage('c2', [bigText('hit in ' + PATH, 'y')]),
  ]
  const plan = planRewrite(messages, markFor(messages), sweepConfig())
  assert.equal(plan.stats.referencedSkipped, 0, 'tool output is not someone referring to it')
  assert.equal(plan.stats.cleaned, 2)
  assert.deepEqual(foldedCallIds(plan), ['c1', 'c2'])
})

test('70. skipReferenced: a huge result cannot blow the scan up', () => {
  // A regex over a result this size crashed with RangeError during development, so the scan is
  // hand-written and capped at MAX_SCAN bytes. A path near the head is still seen...
  const headed = [userMessage(), callMessage('c1', 'read'),
    resultMessage('c1', [textBlock(PATH + '\n' + 'z'.repeat(400000))]),
    saidMessage('a-2', PATH + ':1')]
  const seen = planRewrite(headed, markFor(headed), sweepConfig())
  assert.equal(seen.stats.referencedSkipped, 1)

  // ...and one past the cap is not, which is the documented trade-off, never a crash.
  const tailed = [userMessage(), callMessage('c1', 'read'),
    resultMessage('c1', [textBlock('z'.repeat(400000) + ' ' + PATH)]),
    saidMessage('a-2', PATH + ':1')]
  const missed = planRewrite(tailed, markFor(tailed), sweepConfig())
  assert.equal(missed.stats.referencedSkipped, 0)
})
