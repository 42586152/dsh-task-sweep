import test from 'node:test'
import assert from 'node:assert/strict'
import { planReasoning, planRewrite, planToolArgs, resolveConfig } from '../lib/rewrite.js'

// 0.3.0: the three fold channels are independent switches on the plugin's settings page.
// Each test pins ONE switch: off stops that channel, and nothing else.

const cfg = (over = {}) => resolveConfig({
  mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, minBytes: 512, ...over,
})
const textBlock = (value) => ({ type: 'text', text: value })
const userMessage = () => ({ id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('go')] })
const callMessage = (callId, toolName) => ({
  id: 'a-' + callId, role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
  content: [{ type: 'tool-call', id: callId, name: toolName, arguments: {} }],
})
const resultMessage = (callId) => ({
  id: 'r-' + callId, role: 'tool', toolCallId: callId, isError: false,
  source: { kind: 'tool', callId }, content: [textBlock('y'.repeat(4096))],
})
const markFor = (messages, summary) => ({
  v: 1, sessionId: 's-1', at: 1, summary, keep: false,
  resultKeys: messages.filter((m) => m.role === 'tool').map((m) => m.toolCallId),
})
const oneResult = () => {
  const messages = [userMessage(), callMessage('c1', 'read'), resultMessage('c1')]
  return { messages, mark: markFor(messages, 'read a file') }
}

test('tool-output channel: on by default, folds the finished item', () => {
  const { messages, mark } = oneResult()
  const plan = planRewrite(messages, mark, cfg())
  assert.equal(plan.stats.cleaned, 1, 'the finished item folds with the default config')
  assert.notEqual(plan.messages, messages, 'the outgoing copy is rewritten')
})

test('tool-output channel: foldToolOutput=false leaves the request byte-identical', () => {
  const { messages, mark } = oneResult()
  const plan = planRewrite(messages, mark, cfg({ foldToolOutput: false }))
  assert.equal(plan.messages, messages, 'the same array is handed back, not a copy')
  assert.equal(plan.stats.cleaned, 0, 'nothing is reported as folded')
  assert.equal(plan.stats.saveBytes, 0, 'no saving is claimed, so the reminder stays quiet')
  assert.equal(plan.stats.matched, 1, 'the match is still counted, for the log')
})

const turn = (chars) => ({
  role: 'assistant',
  content: [
    { type: 'reasoning', text: 'r'.repeat(chars), signature: 'reasoning_content' },
    { type: 'text', text: 'step' },
  ],
})
const replies = (n) => [userMessage(), ...Array.from({ length: n }, (_, i) => turn(2000 + i))]

test('reasoning channel: on by default, folds the expiring turn', () => {
  const plan = planReasoning(replies(6), cfg())
  assert.equal(plan.stats.reasoningSwept, 1)
})

test('reasoning channel: foldReasoning=false folds nothing and moves no frontier', () => {
  const plan = planReasoning(replies(6), cfg({ foldReasoning: false }))
  assert.equal(plan.stats.reasoningSwept, 0)
  assert.equal(plan.map.size, 0, 'no message is rewritten')
  assert.equal(plan.frontier, undefined)
})

const bigCall = () => ({
  role: 'assistant',
  content: [{
    type: 'tool-call', id: 'c9', name: 'run_code',
    arguments: { code: 'console.log(1)'.repeat(200) },
  }],
})
const owners = () => new Map([['c9', { summary: 'ran the program' }]])

test('tool-argument channel: on by default, folds a finished run_code body', () => {
  const plan = planToolArgs([userMessage(), bigCall()], cfg(), { owners: owners() })
  assert.equal(plan.stats.argsSwept, 1)
})

test('tool-argument channel: foldToolArgs=false leaves the program body alone', () => {
  const plan = planToolArgs([userMessage(), bigCall()], cfg({ foldToolArgs: false }), { owners: owners() })
  assert.equal(plan.stats.argsSwept, 0)
  assert.equal(plan.map.size, 0)
})

test('the three switches are independent: one off does not disable the others', () => {
  const { messages, mark } = oneResult()
  const offReasoning = planRewrite(messages, mark, cfg({ foldReasoning: false }))
  assert.equal(offReasoning.stats.cleaned, 1, 'tool output still folds')
  const offArgs = planRewrite(messages, mark, cfg({ foldToolArgs: false }))
  assert.equal(offArgs.stats.cleaned, 1, 'tool output still folds')
  const offOutput = planRewrite(messages, mark, cfg({ foldToolOutput: false }))
  assert.equal(offOutput.stats.cleaned, 0, 'only the switched-off channel stops')
})

test('tool-argument channel: the folded body keeps the tool schema shape', () => {
  const config = cfg({ toolArgsMinBytes: 64 })
  const plan = planToolArgs([userMessage(), bigCall()], config, { owners: owners() })
  assert.equal(plan.stats.argsSwept, 1)
  const content = plan.map.get(1)
  const block = content.find((part) => part.type === 'tool-call')
  const marker = block.arguments
  assert.equal(typeof marker, 'string', 'the replacement is a JSON string')
  const parsed = JSON.parse(marker)
  assert.equal(Object.keys(parsed)[0], '_swept', 'the marker key stays first, so isFoldedArgs still sees it')
  assert.equal(typeof parsed.code, 'string', 'run_code requires code: a folded call without it teaches the model a broken shape')
})

