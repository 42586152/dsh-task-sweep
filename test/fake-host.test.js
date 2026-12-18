import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../lib/index.js'
import { CHECKPOINT_HINT, DEFAULTS, FOLLOWUP_HINT, REASONING_MARK } from '../lib/rewrite.js'
import { createRuntime } from '../lib/runtime.js'
import { registerFinishTask } from '../lib/features/finish-task.js'
import { hasLoneSurrogate } from '../lib/text.js'
import { VERSION } from '../lib/meta.js'

const image = (bytes) => ({
  type: 'image',
  attachment: {
    attachmentId: 'sha256:' + 'b'.repeat(64),
    mediaType: 'image/png',
    bytes,
    width: 1280,
    height: 720,
  },
})

const textBlock = (value) => ({ type: 'text', text: value })

const messages = () => [
  { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('go')] },
  {
    id: 'a-1',
    role: 'assistant',
    source: { kind: 'model', provider: 'fake', model: 'm' },
    content: [{ type: 'tool-call', id: 'c1', name: 'run_code', arguments: {} }],
  },
  {
    id: 'r-1',
    role: 'tool',
    toolCallId: 'c1',
    isError: false,
    source: { kind: 'tool', callId: 'c1' },
    content: [textBlock('screenshot taken'), image(180000)],
  },
]

function mount(config) {
  const hooks = []
  const tools = new Map()
  const prompts = []
  const warnings = []
  const ctx = {
    logger: { warn: (line) => warnings.push(String(line)) },
    on(eventName, listener) {
      hooks.push({ eventName, listener })
      return () => {}
    },
    inject(deps, callback) {
      const scope = {}
      if (deps.includes('tools')) {
        scope.tools = { register: (definition) => tools.set(definition.name, definition) }
      }
      if (deps.includes('systemPrompt')) {
        scope.systemPrompt = {
          section: (definition) => { prompts.push({ kind: 'section', definition }); return () => {} },
          context: (definition) => { prompts.push({ kind: 'context', definition }); return () => {} },
        }
      }
      callback(scope)
    },
  }
  // The runtime-context reminder is opt-in since 0.1.15; the channel tests below exercise
  // it explicitly, and one test below proves the shipped default still registers nothing.
  apply(ctx, { contextReminder: true, ...(config || {}) })
  return {
    hooks,
    tools,
    prompts,
    warnings,
    streamListener: () => hooks.find((item) => item.eventName === 'llm/stream')?.listener,
    section: () => prompts.find((item) => item.kind === 'section')?.definition,
    contextProvider: () => prompts.find((item) => item.kind === 'context')?.definition,
  }
}

function readJsonl(path) {
  const out = []
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line))
    } catch {
      // a half-written line from a crash: the loader skips it, so does this helper
    }
  }
  return out
}

function logFileFor(dir, prefix) {
  const name = readdirSync(dir).find((entry) => entry.startsWith(prefix) && entry.endsWith('.jsonl'))
  assert.ok(name, 'a log file exists: ' + prefix)
  return join(dir, name)
}

function marksFileFor(dir) {
  const name = readdirSync(dir).find((entry) => entry.startsWith('marks-') && entry.endsWith('.jsonl'))
  assert.ok(name, 'a marks file exists')
  return join(dir, name)
}

function newDir() {
  return mkdtempSync(join(tmpdir(), 'task-sweep-'))
}

test('mounts, registers fold_step and writes a mounted line', () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'observe' })
  assert.ok(host.tools.has('fold_step'), 'fold_step is registered')
  assert.equal(host.tools.has('finish_task'), false, 'the old tool name is no longer registered')
  assert.equal(typeof host.streamListener(), 'function', 'llm/stream listener is registered')

  const definition = host.tools.get('fold_step')
  assert.equal(definition.resident, true, 'resident: Deep PTC keeps the schema in every SDK')
  // summary is optional on purpose: an empty call is the pending query (P3).
  assert.equal(definition.parameters.required, undefined)
  assert.equal(definition.parameters.properties.summary.type, 'string')
  assert.equal(definition.parameters.properties.keep.type, 'boolean')
  assert.equal(definition.parameters.additionalProperties, false)
  // 0.2.6: this mount is observe, so the description must describe observe (the apply text,
  // which documents the query form, is asserted in its own test below).
  assert.match(definition.description, /OBSERVE/, 'observe says so in the tool description')
  assert.match(definition.description, /^OBSERVE mode: in run_code, await tools\.fold_step\(\{\}\)/, 'observe description names the real entry within the old 247-char budget')
  assert.doesNotMatch(definition.description, /replaced by one summary line/,
    'observe must not promise a collapse that never happens')
  const applyDefinition = mount({ logDir: newDir(), mode: 'apply' }).tools.get('fold_step')
  assert.match(applyDefinition.description, /^In run_code, await tools\.fold_step\(\{ summary: "\.\.\." \}\); never call it as a top-level tool\./, 'apply names the real entry and warns against a top-level call')
  assert.match(applyDefinition.description, /{} only reports what is pending/, 'the query form is documented for the model')

  const lines = readJsonl(logFileFor(dir, 'log-plugin'))
  const mounted = lines.find((line) => line.kind === 'mounted')
  assert.ok(mounted, 'mounted line exists')
  assert.equal(mounted.mode, 'observe')
})

test('fold_step records a mark keyed by the call id alone', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'observe' })
  const list = messages()
  const reply = await host.tools.get('fold_step').execute(
    { summary: '把记事本窗口拖到左边' },
    { agent: { id: 's-1', session: { id: 's-1', deriveMessages: () => list } } },
  )
  assert.match(reply, /已完成：把记事本窗口拖到左边/)
  assert.match(reply, /observe/)

  const markLines = readJsonl(marksFileFor(dir))
  assert.equal(markLines.length, 1)
  assert.equal(markLines[0].v, 1)
  assert.equal(markLines[0].sessionId, 's-1')
  assert.equal(markLines[0].resultKeys.length, 1)
  assert.equal(markLines[0].resultKeys[0], 'c1', 'no content hash: it would drift on compaction')
  assert.equal(markLines[0].images, 1)
  assert.equal(markLines[0].bytes, 180000 + Buffer.byteLength('screenshot taken'))
})

test('observe mode leaves the request alone: next() runs, no adapter dispatch', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'observe', keepRecentImages: 0, keepRecentResults: 0 })
  const list = messages()
  await host.tools.get('fold_step').execute({ summary: 'item done' }, {
    agent: { id: 's-1', session: { id: 's-1', deriveMessages: () => list } },
  })

  let adapterCalls = 0
  const runtime = { adapterStream: () => { adapterCalls += 1; return 'STREAM' } }
  let nextCalled = 0
  const returned = host.streamListener().call(runtime, { sessionId: 's-1', messages: list }, () => {
    nextCalled += 1
    return 'NEXT'
  })

  assert.equal(returned, 'NEXT')
  assert.equal(nextCalled, 1)
  assert.equal(adapterCalls, 0)

  const lines = readJsonl(logFileFor(dir, 'log-s'))
  const observed = lines.find((line) => line.kind === 'observe')
  assert.ok(observed, 'observe statistics were logged')
  assert.equal(observed.images, 1)
  assert.ok(observed.saveBytes > 179000, 'the 180 KB screenshot payload is what gets saved')
})

test('sweep_report reads this session back out of what the plugin already wrote (0.2.6, plan task 7)', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  const definition = host.tools.get('sweep_report')
  assert.ok(definition, 'sweep_report is registered')
  // Not resident on purpose: it is read at handoff, so a per-request schema would be a
  // standing cost for a tool nobody calls mid-turn.
  assert.notEqual(definition.resident, true, 'sweep_report is not resident')
  const exec = { agent: { id: 's-1', session: { id: 's-1' } } }

  const empty = await definition.execute({ list: true }, exec)
  assert.match(empty, /没有找到任何会话日志/, 'an empty store is a page, not a crash')

  const list = messages()
  await host.tools.get('fold_step').execute({ summary: '把记事本窗口拖到左边' }, {
    agent: { id: 's-1', session: { id: 's-1', deriveMessages: () => list } },
  })
  const runtime = { adapterStream: () => 'STREAM' }
  assert.equal(host.streamListener().call(runtime, { sessionId: 's-1', messages: list }, () => 'NEXT'), 'STREAM')

  // The tool reads the audit log + marks file the plugin just wrote -- nothing else.
  const text = await definition.execute({}, exec)
  assert.match(text, /# 会话账本 · s-1（apply 模式）/)
  assert.match(text, /折掉的项（1 项）/)
  assert.match(text, /把记事本窗口拖到左边/)
  assert.match(text, /各通道/)
  assert.match(text, /✔ 账本 1 项 = 存储里的 mark 记录 1 条/)

  const parsed = JSON.parse(await definition.execute({ json: true }, exec))
  assert.equal(parsed.totals.items, 1)
  assert.ok(parsed.requests.total >= 1, 'the dispatched request was counted')
  assert.ok(parsed.totals.bytes > 0, 'the 180 KB screenshot was claimed by the item')
  assert.ok(parsed.requests.last.saveBytes > 0, 'and the dispatched request really got smaller')
  // Plan task 7's acceptance: the ledger and the dispatch records agree.
  const dispatch = readJsonl(logFileFor(dir, 'log-s')).filter((line) => line.kind === 'dispatch').pop()
  assert.ok(dispatch, 'a dispatch line exists')
  assert.equal(parsed.requests.last.saveBytes, dispatch.saveBytes)
  assert.equal(parsed.requests.last.bytesBefore, dispatch.bytesBefore)

  const listed = await definition.execute({ list: true }, exec)
  assert.match(listed, /1 项/, 'the session list shows the folded item count')
})

test('apply mode dispatches the rewritten request through adapterStream', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  const list = messages()
  await host.tools.get('fold_step').execute({ summary: '把记事本窗口拖到左边' }, {
    agent: { id: 's-1', session: { id: 's-1', deriveMessages: () => list } },
  })

  let captured = null
  const runtime = { adapterStream: (options) => { captured = options; return 'STREAM' } }
  let nextCalled = 0
  const returned = host.streamListener().call(runtime, { sessionId: 's-1', messages: list }, () => {
    nextCalled += 1
    return 'NEXT'
  })

  assert.equal(returned, 'STREAM')
  assert.equal(nextCalled, 0, 'next() is not called when the request is rewritten')
  assert.ok(captured, 'the adapter received a request')
  assert.notEqual(captured.messages, list)
  assert.equal(captured.messages.length, list.length)
  assert.equal(captured.messages[0], list[0], 'user message untouched')
  assert.equal(captured.messages[1], list[1], 'assistant message untouched')
  assert.equal(captured.messages[2].toolCallId, 'c1', 'pairing kept')
  assert.equal(captured.messages[2].content.length, 1)
  assert.match(captured.messages[2].content[0].text, /\[已完成\] 把记事本窗口拖到左边/)
  assert.equal(list[2].content.length, 2, 'the input array was not mutated')

  const lines = readJsonl(logFileFor(dir, 'log-s'))
  assert.ok(lines.some((line) => line.kind === 'sweep'))
})

test('rollback: mounting again with observe restores the untouched request', async () => {
  const dir = newDir()
  const list = messages()
  const first = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  await first.tools.get('fold_step').execute({ summary: 'item' }, {
    agent: { id: 's-1', session: { id: 's-1', deriveMessages: () => list } },
  })
  const runtime = { adapterStream: () => 'STREAM' }
  assert.equal(first.streamListener().call(runtime, { sessionId: 's-1', messages: list }, () => 'NEXT'), 'STREAM')

  // flipping the config back must restore the original request immediately, because
  // nothing was ever written to the session: the mark alone decides.
  const second = mount({ logDir: dir, mode: 'observe' })
  let adapterCalls = 0
  const runtime2 = { adapterStream: () => { adapterCalls += 1; return 'STREAM' } }
  const returned = second.streamListener().call(runtime2, { sessionId: 's-1', messages: list }, () => 'NEXT')
  assert.equal(returned, 'NEXT')
  assert.equal(adapterCalls, 0)
})

test('fail-open: malformed requests and a missing session still call next()', () => {
  const dir = newDir()
  // keepRecent* 0 so the fixture is foldable and clears the 0.1.23 nudge gate; this test is
  // about fail-open behaviour, not about the thresholds.
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  const listener = host.streamListener()
  const runtime = { adapterStream: () => 'STREAM' }

  const noSession = listener.call(runtime, { messages: [] }, () => 'NEXT')
  assert.equal(noSession, 'NEXT')

  const noMessages = listener.call(runtime, { sessionId: 's-unknown', messages: null }, () => 'NEXT')
  assert.equal(noMessages, 'NEXT')

  // 0.1.15: a session with pending results and no mark yet IS nudged even when the
  // saving cannot be computed; only the malformed shapes above stay untouched.
  const unknownSession = listener.call(runtime, { sessionId: 'nobody', messages: messages() }, () => 'NEXT')
  assert.equal(unknownSession, 'STREAM', 'pending work with no anchor still gets the nudge')

  // a runtime without adapterStream must fall back rather than crash
  const list = messages()
  const applyHost = mount({ logDir: dir, mode: 'apply' })
  return applyHost.tools.get('fold_step').execute({ summary: 'item' }, {
    agent: { id: 's-9', session: { id: 's-9', deriveMessages: () => list } },
  }).then(() => {
    const degraded = applyHost.streamListener().call({}, { sessionId: 's-9', messages: list }, () => 'NEXT')
    assert.equal(degraded, 'NEXT')
  })
})

test('fold_step never claims results from before the last user message', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'observe' })
  const list = [
    { id: 'u-old', role: 'user', source: { kind: 'user' }, content: [textBlock('earlier work')] },
    {
      id: 'a-old', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
      content: [{ type: 'tool-call', id: 'old1', name: 'run_code', arguments: {} }],
    },
    {
      id: 'r-old', role: 'tool', toolCallId: 'old1', isError: false,
      source: { kind: 'tool', callId: 'old1' }, content: [image(99000)],
    },
    { id: 'u-new', role: 'user', source: { kind: 'user' }, content: [textBlock('new task')] },
    {
      id: 'a-new', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
      content: [{ type: 'tool-call', id: 'new1', name: 'run_code', arguments: {} }],
    },
    {
      id: 'r-new', role: 'tool', toolCallId: 'new1', isError: false,
      source: { kind: 'tool', callId: 'new1' }, content: [image(70000)],
    },
  ]
  await host.tools.get('fold_step').execute({ summary: 'this item only' }, {
    agent: { id: 's-2', session: { id: 's-2', deriveMessages: () => list } },
  })
  const marks = readJsonl(marksFileFor(dir))
  assert.equal(marks.length, 1)
  assert.equal(marks[0].resultKeys.length, 1, 'only the result after the last user message is claimed')
  assert.equal(marks[0].resultKeys[0], 'new1')
  assert.equal(marks[0].images, 1)
})

test('an injected user-role notice mid-item does not cut the item in half', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'observe' })
  const list = [
    { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('do the task')] },
    {
      id: 'a-1', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
      content: [{ type: 'tool-call', id: 'c1', name: 'read_image', arguments: {} }],
    },
    {
      id: 'r-1', role: 'tool', toolCallId: 'c1', isError: false,
      source: { kind: 'tool', callId: 'c1' }, content: [image(80000)],
    },
    // dsh-repeat-tool-reminder injects this in the middle of a repeated-tool run
    {
      id: 'n-1', role: 'user', source: { kind: 'repeat-tool-reminder' },
      content: [textBlock('you are repeating the same tool call')],
    },
    {
      id: 'a-2', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
      content: [{ type: 'tool-call', id: 'c2', name: 'read_image', arguments: {} }],
    },
    {
      id: 'r-2', role: 'tool', toolCallId: 'c2', isError: false,
      source: { kind: 'tool', callId: 'c2' }, content: [image(80000)],
    },
  ]
  await host.tools.get('fold_step').execute({ summary: 'both shots belong to this item' }, {
    agent: { id: 's-3', session: { id: 's-3', deriveMessages: () => list } },
  })
  const marks = readJsonl(marksFileFor(dir))
  assert.equal(marks[0].resultKeys.length, 2, 'both results belong to the same item')
  assert.equal(marks[0].images, 2)
})

test('an unwritable log directory never breaks mounting or a request', async () => {
  const host = mount({ logDir: 'Z:/definitely-not-writable/task-sweep', mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  assert.ok(host.tools.has('fold_step'))
  const list = messages()
  const reply = await host.tools.get('fold_step').execute({ summary: 'still works' }, {
    agent: { id: 's-4', session: { id: 's-4', deriveMessages: () => list } },
  })
  assert.match(reply, /已完成：still works/)
  // the mark lives in memory even when the log directory is unwritable, so the
  // sweep still works; what matters is that nothing threw and a stream came back
  let nextCalled = 0
  const returned = host.streamListener().call({ adapterStream: () => 'STREAM' }, { sessionId: 's-4', messages: list }, () => {
    nextCalled += 1
    return 'NEXT'
  })
  assert.equal(returned, 'STREAM')
  assert.equal(nextCalled, 0)
})

test('a truncated last line in the marks file is skipped, not fatal', async () => {
  const dir = newDir()
  const first = mount({ logDir: dir, mode: 'observe' })
  const list = messages()
  await first.tools.get('fold_step').execute({ summary: 'round one' }, {
    agent: { id: 's-5', session: { id: 's-5', deriveMessages: () => list } },
  })
  // simulate a crash: append a half-written line
  const { appendFileSync } = await import('node:fs')
  appendFileSync(marksFileFor(dir), '{"v":1,"sessionId":"s-5","at":999')

  const second = mount({ logDir: dir, mode: 'observe' })
  let nextCalled = 0
  const returned = second.streamListener().call({ adapterStream: () => 'STREAM' }, { sessionId: 's-5', messages: list }, () => {
    nextCalled += 1
    return 'NEXT'
  })
  assert.equal(returned, 'NEXT')
  assert.equal(nextCalled, 1)

  // and a new item can still be recorded on top of the damaged file
  const reply = await second.tools.get('fold_step').execute({ summary: 'round two' }, {
    agent: { id: 's-5', session: { id: 's-5', deriveMessages: () => list } },
  })
  assert.match(reply, /已完成：round two/)
  const marks = readJsonl(marksFileFor(dir)).filter((line) => line && line.v === 1)
  assert.ok(marks.length >= 1)
})
test('a second mark keeps the first item swept (measured S1 regression)', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  const list = messages()
  const session = { id: 's-1', deriveMessages: () => list }
  const exec = { agent: { id: 's-1', session } }

  await host.tools.get('fold_step').execute({ summary: 'item one' }, exec)

  // a second item keeps accumulating results on the same message list
  list.push(
    {
      id: 'a-2', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
      content: [{ type: 'tool-call', id: 'c2', name: 'run_code', arguments: {} }],
    },
    {
      id: 'r-2', role: 'tool', toolCallId: 'c2', isError: false,
      source: { kind: 'tool', callId: 'c2' }, content: [image(120000)],
    },
  )
  await host.tools.get('fold_step').execute({ summary: 'item two' }, exec)

  let captured = null
  host.streamListener().call({ adapterStream: (options) => { captured = options; return 'STREAM' } }, { sessionId: 's-1', messages: list }, () => 'NEXT')
  assert.ok(captured, 'the request was rewritten')
  const swept = captured.messages.filter((m) => m.role === 'tool' && Array.isArray(m.content) && m.content[0]?.type === 'text')
  assert.equal(swept.length, 2, 'both items stay swept')
  assert.match(swept[0].content[0].text, /item one/)
  assert.match(swept[1].content[0].text, /item two/)
  assert.equal(captured.messages[2].toolCallId, 'c1', 'pairing kept for item one')
})

test('a later mark never claims results produced before the previous boundary (S2)', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'observe' })
  const list = [
    { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('do it')] },
    {
      id: 'a-1', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
      content: [{ type: 'tool-call', id: 'c1', name: 'run_code', arguments: {} }],
    },
    { id: 'r-1', role: 'tool', toolCallId: 'c1', isError: false, source: { kind: 'tool', callId: 'c1' }, content: [image(80000)] },
  ]
  const exec = { agent: { id: 's-6', session: { id: 's-6', deriveMessages: () => list } } }
  await host.tools.get('fold_step').execute({ summary: 'item one' }, exec)
  list.push(
    {
      id: 'a-2', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
      content: [{ type: 'tool-call', id: 'c2', name: 'run_code', arguments: {} }],
    },
    { id: 'r-2', role: 'tool', toolCallId: 'c2', isError: false, source: { kind: 'tool', callId: 'c2' }, content: [image(90000)] },
  )
  await host.tools.get('fold_step').execute({ summary: 'item two' }, exec)
  const marks = readJsonl(marksFileFor(dir))
  assert.equal(marks.length, 2)
  assert.equal(marks[1].resultKeys.length, 1, 'the second mark claims only its own result')
  assert.equal(marks[1].resultKeys[0], 'c2')
})
test('fail-open: a throwing adapterStream falls back to next() exactly once', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  const list = messages()
  await host.tools.get('fold_step').execute({ summary: 'item' }, {
    agent: { id: 's-7', session: { id: 's-7', deriveMessages: () => list } },
  })
  let nextCalled = 0
  let threw = false
  let returned = null
  try {
    returned = host.streamListener().call(
      { adapterStream: () => { throw new Error('boom') } },
      { sessionId: 's-7', messages: list },
      () => { nextCalled += 1; return 'NEXT' },
    )
  } catch {
    threw = true
  }
  assert.equal(threw, false, 'the failure is swallowed, not propagated')
  assert.equal(nextCalled, 1, 'next() runs exactly once')
  assert.equal(returned, 'NEXT')
})

test('a PTC derived screenshot message is claimed and swept as this item', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  const list = [
    { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('look at the screen')] },
    {
      id: 'a-1', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
      content: [{ type: 'tool-call', id: 'c1', name: 'run_code', arguments: {} }],
    },
    {
      id: 'r-1', role: 'tool', toolCallId: 'c1', isError: false,
      source: { kind: 'tool', callId: 'c1' }, content: [textBlock('ok')],
    },
    // Deep PTC splices the screenshot here: user role, source 'ptc-mode', no toolCallId
    {
      id: 'd-1', role: 'user', source: { kind: 'ptc-mode' },
      content: [textBlock('Screenshot Region: (0,0,640,400)'), image(85000)],
    },
  ]
  const exec = { agent: { id: 's-8', session: { id: 's-8', deriveMessages: () => list } } }
  await host.tools.get('fold_step').execute({ summary: '看桌面' }, exec)

  const marks = readJsonl(marksFileFor(dir))
  assert.equal(marks.length, 1)
  assert.equal(marks[0].images, 1, 'the derived screenshot is counted')
  const derivedKeys = marks[0].resultKeys.filter((key) => key.startsWith('ptc:'))
  assert.equal(derivedKeys.length, 1)
  assert.equal(derivedKeys[0], 'ptc:d-1', 'the message id, not a content hash: offload would drift it')

  let captured = null
  host.streamListener().call(
    { adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: 's-8', messages: list },
    () => 'NEXT',
  )
  assert.ok(captured, 'the request was rewritten')
  assert.equal(captured.messages.length, list.length)
  assert.equal(captured.messages[0], list[0], 'genuine user message untouched')
  assert.match(captured.messages[3].content[0].text, /\[已完成\] 看桌面/)
  assert.equal(list[3].content.length, 2, 'the input array was not mutated')
})

test('an empty fold_step call reports pending and records no mark (P3)', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'observe', keepRecentImages: 0, keepRecentResults: 0 })
  const list = messages()
  const exec = { agent: { id: 's-p', session: { id: 's-p', deriveMessages: () => list } } }

  const first = await host.tools.get('fold_step').execute({}, exec)
  assert.match(first, /待清/)
  assert.match(first, /1 张截图/)
  assert.match(first, /token/)
  assert.equal(readdirSync(dir).filter((name) => name.startsWith('marks-')).length, 0, 'a query writes no mark')

  // asking twice gives the same answer: a query never claims
  const second = await host.tools.get('fold_step').execute({}, exec)
  assert.match(second, /1 张截图/)

  // closing the item makes the next query empty
  await host.tools.get('fold_step').execute({ summary: 'item' }, exec)
  const third = await host.tools.get('fold_step').execute({}, exec)
  assert.match(third, /还没有工具结果/)
})

test('the runtime-context snapshot shows pending work, then disappears after a mark', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  const list = messages()
  const context = host.contextProvider()
  assert.ok(context, 'a context provider is registered')

  // before any request nothing is known: no snapshot text, no per-request noise
  assert.equal(context.text({ agent: { session: { id: 's-c' } } }), '')

  // the request itself refreshes the estimate, so the next assembly can show it
  host.streamListener().call({ adapterStream: () => 'STREAM' }, { sessionId: 's-c', messages: list }, () => 'NEXT')
  const shown = context.text({ agent: { session: { id: 's-c' } } })
  assert.match(shown, /未折结果/, 'the model is told there is unclosed work')
  assert.match(shown, /fold_step/, 'and what to do about it')
  // One fixed sentence: a snapshot that changed with every result would replace the
  // runtime context on almost every request.
  assert.equal(context.text({ agent: { session: { id: 's-c' } } }), shown)

  await host.tools.get('fold_step').execute({ summary: '看桌面' }, {
    agent: { id: 's-c', session: { id: 's-c', deriveMessages: () => list } },
  })
  assert.equal(context.text({ agent: { session: { id: 's-c' } } }), '', 'a closed item leaves no pending text')
})

test('the prompt section is static and spells out the per-item rule (P5 + 0.3.4)', async () => {
  const host = mount({ logDir: newDir(), mode: 'apply' })
  const section = host.section()
  assert.ok(section, 'a prompt section is registered')
  assert.equal(section.name, 'dsh-task-sweep:finish-task')
  assert.equal(section.order, 10196)
  // Static text is not cosmetic: a section that changed per request would re-send the
  // whole system prompt into the history on every turn.
  assert.equal(section.text, mount({ logDir: newDir(), mode: 'apply' }).section().text)
  assert.match(section.text, /fold_step/)
  assert.match(section.text, /Fold as soon as the original is spent/, '0.3.11: spent results fold at once, read included')
  assert.match(section.text, /No stage, verification, or reminder has to come first/, 'no stage gate: the criterion is need for the original')
  assert.match(section.text, /not which tool produced it or what phase you are in/, 'not a tool-type or phase rule')
  assert.match(section.text, /Keep the original when you still need it/, 'the other side of the criterion stays')
  assert.match(section.text, /do not fold yet/, 'not folding yet is an answer')
  assert.ok(!/Do NOT fold merely because you finished reading|NOT a completed item|Do not fold a lone read/.test(section.text),
    '0.3.11 removed the tool-source/stage bans that vetoed folding a spent read')
  assert.ok(!/the moment a verified step is complete|Fold after EACH verified step|Anything re-obtainable is worth folding/.test(section.text),
    'old over-eager instructions (fold each read / re-read is cheap) are gone')
  assert.ok(!/ONE ITEM = ONE VERIFIED STEP|AFTER a complete, verified item|Call it at each REAL milestone/.test(section.text),
    'the old stage-gated manual is gone')
  assert.match(section.text, /pending checkpoint line[\s\S]*decision point, not a command/, 'checkpoint stays optional, not a command')
  assert.match(section.text, /never fold early just to silence it, and not folding is a legitimate answer/, 'anti-pressure guard kept')
  assert.match(section.text, /do not hoard spent results until the end/, 'anti-hoarding guard kept')
  assert.match(section.text, /keepRecent:N/, 'the partial-fold outlet stays')
  assert.match(section.text, /Inside run_code, await tools\.fold_step\(/, '0.3.13: names the real invocation path')
  assert.match(section.text, /Call forms inside run_code: tools\.fold_step\(\{\}\) only reports what is pending and closes nothing/, 'query form stays')
  assert.ok(!/(?<!tools\.)fold_step/.test(section.text), 'no bare fold_step callable in the apply section')
  assert.ok(section.text.length <= 2100 && Buffer.byteLength(section.text) <= 2100, '0.3.11 compresses the static section below 2100 chars (0.3.10: 4181)')
  assert.match(section.text, /Before writing your final answer/, 'self-check before the final answer')
  assert.match(section.text, /\{ auto: true \} writes the summary from the newest run_code description/, '0.3.11: auto summary is still static and documented')
  assert.equal(mount({ logDir: newDir(), mode: 'apply' }).section().text, section.text,
    'apply wording is untouched by the observe branch (0.2.6)')

  const context = host.contextProvider()
  assert.equal(context.name, 'dsh-task-sweep:pending')
  assert.equal(context.text(undefined), '', 'a missing assembly must not throw')
  assert.equal(context.text({ agent: null }), '')
  assert.equal(context.text({ agent: { session: { id: 'unknown-session' } } }), '')

  const list = messages()
  host.streamListener().call({ adapterStream: () => 'STREAM' }, { sessionId: 's-p5', messages: list }, () => 'NEXT')
  assert.equal(host.section().text, section.text, 'pending data never changes the section')
  await host.tools.get('fold_step').execute({}, {
    agent: { id: 's-p5', session: { id: 's-p5', deriveMessages: () => list } },
  })
  assert.equal(host.section().text, section.text, 'a fold_step query never changes the section')
})

test('observe mode ships one line instead of the nine rules (0.2.6, plan task 8)', () => {
  const observe = mount({ logDir: newDir(), mode: 'observe' })
  const apply = mount({ logDir: newDir(), mode: 'apply' })
  const observeText = observe.section().text
  const applyText = apply.section().text

  // The whole point: one line of state, not a manual for a machine that is switched off.
  assert.ok(observeText.length < 300, 'observe section is a line, got ' + observeText.length + ' chars')
  assert.match(observeText, /observe/i)
  assert.match(observeText, /run_code[\s\S]*tools\.fold_step/, 'the bound tool is named with its real entry')
  assert.ok(!/(?<!tools\.)fold_step/.test(observeText), 'no bare fold_step callable in the observe section')
  // What it must NOT contain: the folding rules, which observe never applies.
  assert.doesNotMatch(observeText, /ONE ITEM = ONE VERIFIED STEP/)
  assert.doesNotMatch(observeText, /Desktop and GUI work/)
  assert.doesNotMatch(observeText, /Folded originals are written to disk/)
  // 0.3.11: apply keeps the rules but is compressed; observe stays distinct.
  assert.ok(applyText.length > 1900 && applyText.length <= 2100, 'apply carries the full rules within the 0.3.11 budget, got ' + applyText.length)
  assert.match(applyText, /Fold as soon as the original is spent/)
  assert.notEqual(applyText, observeText, 'apply and observe keep distinct texts')

  // Same section name and order: switching modes must not re-register under a new slot.
  assert.equal(observe.section().name, apply.section().name)
  assert.equal(observe.section().order, apply.section().order)
  // Static: two mounts of the same mode agree (a section that changed per request would
  // re-send the whole system prompt).
  assert.equal(observe.section().text, mount({ logDir: newDir(), mode: 'observe' }).section().text)

  // Token budget, measured: the plan's acceptance is ~500 -> ~30 tokens. 4 B/token is the
  // calibrated figure for this rig (plan task 1).
  // 4 B/token is the calibrated figure for this rig (plan task 1), so the plan's
  // "~500 -> ~30 tokens" is checkable here instead of by eyeball.
  const tokens = (value) => Math.round(Buffer.byteLength(value) / 3.8)
  // 0.3.11 baseline: 0.3.10 was 4205 B (~1107 tokens); now <= 2100 B (~553 tokens).
  assert.ok(tokens(applyText) <= 560, 'apply section is compressed to ~<560 tokens, got ' + tokens(applyText))
  assert.ok(tokens(observeText) <= 35, 'observe section is ~30 tokens, got ' + tokens(observeText))
  assert.ok(tokens(applyText) - tokens(observeText) > 400, 'observe saves ~500 tokens per request')
})

test('0.3.4 phase 1: the tail hint only changes the last foldable result copy (injection guard)', () => {
  const dir = newDir()
  const host = mount({
    logDir: dir, mode: 'apply', contextReminder: false,
    keepRecentImages: 0, keepRecentResults: 0, remindMinResults: 1, remindMinBytes: 2048,
  })
  const list = messages()
  const snapshot = JSON.stringify(list)
  const sectionBefore = host.section().text
  const captures = []
  const runtime = { adapterStream: (options) => { captures.push(options); return 'STREAM' } }
  const send = () => host.streamListener().call(runtime, { sessionId: 's-inject', messages: list }, () => 'NEXT')
  assert.equal(send(), 'STREAM')
  assert.equal(send(), 'NEXT', 'backoff: the second consecutive request carries no hint')
  assert.equal(send(), 'STREAM', 'third request emits again (streak 3)')
  assert.equal(captures.length, 2)
  assert.equal(JSON.stringify(list), snapshot, 'the original messages are never mutated')
  assert.equal(host.section().text, sectionBefore, 'the hint never enters the prompt section')
  assert.equal(host.contextProvider(), undefined, 'default off: no runtime-context snapshot')
  assert.ok(!sectionBefore.includes('[dsh-task-sweep]'), 'the static section never carries the hint')
  for (const captured of captures) {
    assert.equal(captured.messages.length, list.length, 'no message is added or removed')
    for (let index = 0; index < list.length - 1; index += 1) {
      assert.equal(captured.messages[index], list[index], 'prefix message ' + index + ' is unchanged')
    }
    assert.notEqual(captured.messages.at(-1), list.at(-1), 'only the last result is copied')
    const tail = captured.messages.at(-1)
    const originalTail = list.at(-1)
    assert.equal(tail.content.length, originalTail.content.length + 1, 'one hint block is added')
    assert.deepEqual(tail.content.slice(0, -1), originalTail.content, 'payload blocks stay intact')
    assert.match(tail.content.at(-1).text, /^\[dsh-task-sweep\] /)
    assert.ok(!JSON.stringify(captured.messages.slice(0, -1)).includes('[dsh-task-sweep]'),
      'the hint does not leak into any earlier message')
  }
  assert.deepEqual(captures[0].messages.slice(0, -1), captures[1].messages.slice(0, -1),
    'a second request leaves the prefix unchanged')
  // 0.3.12: request 1 (streak 1) is the neutral checkpoint; request 3 (streak 3) is the follow-up.
  const firstText = captures[0].messages.at(-1).content.at(-1).text
  const thirdText = captures[1].messages.at(-1).content.at(-1).text
  assert.equal(firstText, CHECKPOINT_HINT, 'first sight of the same pending state is the checkpoint')
  assert.equal(thirdText, FOLLOWUP_HINT, 'the ignored checkpoint repeats at streak 3 as the follow-up')
  assert.notEqual(firstText, thirdText, 'the tier changes only at the backoff slot, not per request')

  const withContext = mount({
    logDir: newDir(), mode: 'apply', contextReminder: true,
    keepRecentImages: 0, keepRecentResults: 0, remindMinResults: 1, remindMinBytes: 2048,
  })
  withContext.streamListener().call(
    { adapterStream: () => 'STREAM' },
    { sessionId: 's-inject-ctx', messages: messages() },
    () => 'NEXT',
  )
  const contextText = withContext.contextProvider().text({ agent: { session: { id: 's-inject-ctx' } } })
  assert.match(contextText, /fold_step/, 'the opt-in runtime reminder still speaks')
  assert.ok(!contextText.includes('[dsh-task-sweep]'), 'the tail hint never enters the runtime context')
  assert.ok(!withContext.section().text.includes('[dsh-task-sweep]'))
})

test('a mark records what it claims and what the sweep really removes', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply' }) // default keepRecentImages: 2
  const list = messages()
  await host.tools.get('fold_step').execute({ summary: 'one' }, {
    agent: { id: 's-k', session: { id: 's-k', deriveMessages: () => list } },
  })
  const marks = readJsonl(marksFileFor(dir))
  assert.equal(marks[0].images, 1, 'the claim covers the screenshot')
  assert.equal(marks[0].swept.results, 0, 'but the newest images are kept for comparison')
  const markLine = readJsonl(logFileFor(dir, 'log-s-k')).find((line) => line.kind === 'mark')
  assert.equal(markLine.sweptImages, 0)
  assert.equal(markLine.saveTokens, 0)
})

test('the receipt counts the older screenshot this item releases (0.1.10 accounting)', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 1, keepRecentResults: 0 })
  const shot = (id) => ({
    id: 'r-' + id,
    role: 'tool',
    toolCallId: id,
    isError: false,
    source: { kind: 'tool', callId: id },
    content: [textBlock('shot ' + id), image(600000)],
  })
  const call = (id) => ({
    id: 'a-' + id,
    role: 'assistant',
    source: { kind: 'model', provider: 'fake', model: 'm' },
    content: [{ type: 'tool-call', id, name: 'run_code', arguments: {} }],
  })
  const list = [
    { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('go')] },
    call('c1'),
    shot('c1'),
  ]
  const exec = { agent: { id: 's-q', session: { id: 's-q', deriveMessages: () => list } } }
  await host.tools.get('fold_step').execute({ summary: 'one' }, exec)

  // Item two makes item one's screenshot the second-newest, so the sweep will now fold it.
  // The 0.1.9 preview looked at this mark's keys alone, reported 0, and the sweep then
  // removed one image: the receipt understated what it had just caused.
  list.push(call('c2'), shot('c2'))
  const second = await host.tools.get('fold_step').execute({ summary: 'two' }, exec)
  assert.match(second, /预计折掉 1 条结果（1 张截图/, 'the receipt already counts the released screenshot')

  const markLine = readJsonl(logFileFor(dir, 'log-s-q')).filter((line) => line.kind === 'mark').at(-1)
  assert.equal(markLine.sweptImages, 1)
  assert.ok(markLine.saveBytes > 0)

  // The number in the receipt must be the number the sweep really removes.
  host.streamListener().call({ adapterStream: () => 'STREAM' }, { sessionId: 's-q', messages: list }, () => 'NEXT')
  const sweepLine = readJsonl(logFileFor(dir, 'log-s-q')).filter((line) => line.kind === 'sweep').at(-1)
  assert.equal(sweepLine.results, 1, 'the sweep folded exactly the released screenshot')
  assert.equal(sweepLine.saveBytes, markLine.saveBytes, 'preview and sweep report the same number')
})
test('the reminder threshold is configurable (remindMinResults / remindMinBytes)', () => {
  const strict = mount({
    logDir: newDir(), mode: 'apply', keepRecentImages: 0, keepRecentResults: 0,
    remindMinResults: 99, remindMinBytes: 10000000,
  })
  const list = messages()
  strict.streamListener().call({ adapterStream: () => 'STREAM' }, { sessionId: 's-t', messages: list }, () => 'NEXT')
  assert.equal(strict.contextProvider().text({ agent: { session: { id: 's-t' } } }), '', 'above the thresholds: nothing shown')

  // the 180 KB screenshot is above this bar, so the sentence appears
  const early = mount({ logDir: newDir(), mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, remindMinBytes: 100000 })
  early.streamListener().call({ adapterStream: () => 'STREAM' }, { sessionId: 's-t2', messages: list }, () => 'NEXT')
  assert.match(early.contextProvider().text({ agent: { session: { id: 's-t2' } } }), /fold_step/)
})
test('the reminder fires for small results that a sweep would not touch (measured probe)', async () => {
  const dir = newDir()
  // remindMinBytes 0 on purpose: this test is about the COUNT including small results. Whether
  // a 600 B pile is worth an interruption is the 0.1.23 gate, covered by test 59.
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, remindMinBytes: 0 })
  // three 200-byte outputs: below minBytes, so a sweep would not remove any of them.
  // The probe agent ran exactly this shape and never saw a reminder before 0.1.5.
  const list = [
    { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('go')] },
    { id: 'a-1', role: 'assistant', source: { kind: 'model', provider: 'f', model: 'm' }, content: [{ type: 'tool-call', id: 'c1', name: 'run_code', arguments: {} }] },
    { id: 'r-1', role: 'tool', toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' }, content: [textBlock('y'.repeat(200))] },
    { id: 'a-2', role: 'assistant', source: { kind: 'model', provider: 'f', model: 'm' }, content: [{ type: 'tool-call', id: 'c2', name: 'run_code', arguments: {} }] },
    { id: 'r-2', role: 'tool', toolCallId: 'c2', source: { kind: 'tool', callId: 'c2' }, content: [textBlock('y'.repeat(200))] },
    { id: 'a-3', role: 'assistant', source: { kind: 'model', provider: 'f', model: 'm' }, content: [{ type: 'tool-call', id: 'c3', name: 'run_code', arguments: {} }] },
    { id: 'r-3', role: 'tool', toolCallId: 'c3', source: { kind: 'tool', callId: 'c3' }, content: [textBlock('y'.repeat(200))] },
  ]
  host.streamListener().call({ adapterStream: () => 'STREAM' }, { sessionId: 's-sm', messages: list }, () => 'NEXT')
  // 0.1.17 (C15): 600 B of small results now clears smallBatchBytes, so the pile IS foldable and
  // the reminder may honestly quote a saving -- before this they were locked in place forever.
  assert.match(host.contextProvider().text({ agent: { session: { id: 's-sm' } } }), /fold_step/,
    'the reminder still counts unclosed results, small or not')

  const reply = await host.tools.get('fold_step').execute({}, {
    agent: { id: 's-sm', session: { id: 's-sm', deriveMessages: () => list } },
  })
  assert.match(reply, /3 条结果/)
  assert.match(reply, /可以清掉/, 'the batch is what would really be released')
})

test('one result below the batch floor is neither folded nor nagged about (0.1.17 / G23)', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  // A single 120 B step: folding it would replace 120 B with a ~70 B marker, and the nudge it
  // used to produce led to exactly the empty folds measured in the replay harness (7 of 10).
  const list = [
    { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('go')] },
    { id: 'a-1', role: 'assistant', source: { kind: 'model', provider: 'f', model: 'm' }, content: [{ type: 'tool-call', id: 'c1', name: 'run_code', arguments: {} }] },
    { id: 'r-1', role: 'tool', toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' }, content: [textBlock('z'.repeat(120))] },
  ]
  let captured = null
  const returned = host.streamListener().call(
    { adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: 's-one', messages: list },
    () => 'NEXT',
  )
  assert.equal(returned, 'NEXT', 'nothing worth a fold, so nothing to nag about')
  assert.equal(captured, null)

  const reply = await host.tools.get('fold_step').execute({}, {
    agent: { id: 's-one', session: { id: 's-one', deriveMessages: () => list } },
  })
  assert.match(reply, /1 条结果/)
  assert.match(reply, /低于清理门槛/, 'one 120 B result is still below every threshold')
})

test('62. the fold spills the originals to disk and the receipt points at them', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply' })
  const tool = host.tools.get('fold_step')
  const live = messages()
  const receipt = await tool.execute(
    { summary: 'item with screenshots' },
    { agent: { id: 's-p2', session: { id: 's-p2', deriveMessages: () => live } } },
  )
  const match = receipt.match(/；原文：(.+?)）$/)
  assert.ok(match, 'the receipt carries a locator: ' + receipt)
  const path = match[1]
  assert.ok(path.includes('spill'), 'the locator points into the spill folder')
  const spilled = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(spilled.summary, 'item with screenshots')
  assert.equal(spilled.results.length, 1)
  assert.match(spilled.results[0].text, /screenshot taken/, 'the original text is on disk')
  assert.ok(Array.isArray(spilled.results[0].imageIds), 'image identity is recorded too')
})

test('65. spill writes the folded result, not a neighbour shifted by a dropped message', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply' })
  const tool = host.tools.get('fold_step')
  const live = messages()
  const exec = (summary) => tool.execute(
    { summary },
    { agent: { id: 's-sx', session: { id: 's-sx', deriveMessages: () => live } } },
  )
  // Fold 1 leaves a FLAT receipt, which the scan filter later drops -> every later index shifts.
  const receipt1 = await exec('flat item')
  live.push({
    id: 'a-sx1', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
    content: [{ type: 'tool-call', id: 'c-sx1', name: 'fold_step', arguments: {} }],
  })
  live.push({
    id: 'r-sx1', role: 'tool', toolCallId: 'c-sx1', isError: false, source: { kind: 'tool', callId: 'c-sx1' },
    content: [textBlock(receipt1)],
  })
  // A tool result whose text must end up in the spill file.
  live.push({
    id: 'a-sx2', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
    content: [{ type: 'tool-call', id: 'c-sx2', name: 'run_code', arguments: {} }],
  })
  live.push({
    id: 'r-sx2', role: 'tool', toolCallId: 'c-sx2', isError: false, source: { kind: 'tool', callId: 'c-sx2' },
    content: [textBlock('the real folded output')],
  })
  const receipt2 = await exec('second item')
  const match = receipt2.match(/；原文：(.+?)）$/)
  assert.ok(match, 'locator printed: ' + receipt2)
  const spilled = JSON.parse(readFileSync(match[1], 'utf8'))
  assert.equal(spilled.results.length, 1)
  assert.match(spilled.results[0].text, /the real folded output/, 'spill holds the folded result, not its neighbour')
})

test('63. an unwritable spill folder never breaks the fold', async () => {
  const dir = newDir()
  // A FILE where the spill folder belongs: mkdirSync fails, so the write must fail open.
  writeFileSync(join(dir, 'spill'), 'not a folder', 'utf8')
  const host = mount({ logDir: dir, mode: 'apply' })
  const tool = host.tools.get('fold_step')
  const live = messages()
  const receipt = await tool.execute(
    { summary: 'item without spill' },
    { agent: { id: 's-p3', session: { id: 's-p3', deriveMessages: () => live } } },
  )
  assert.match(receipt, /已完成：item without spill/)
  assert.match(receipt, /本项 1 条结果/, 'the fold still reports what it claimed')
  assert.doesNotMatch(receipt, /原文：/, 'no locator when the file could not be written')
})

test('64. spill keeps only the newest files', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', spillKeepFiles: 2 })
  const tool = host.tools.get('fold_step')
  const live = messages()
  for (let round = 0; round < 3; round += 1) {
    live.push({
      id: 'a-keep-' + round, role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
      content: [{ type: 'tool-call', id: 'c-keep-' + round, name: 'run_code', arguments: {} }],
    })
    live.push({
      id: 'r-keep-' + round, role: 'tool', toolCallId: 'c-keep-' + round, isError: false,
      source: { kind: 'tool', callId: 'c-keep-' + round },
      content: [textBlock('round ' + round + ' ' + 'x'.repeat(600))],
    })
    await tool.execute(
      { summary: 'round ' + round },
      { agent: { id: 's-p4', session: { id: 's-p4', deriveMessages: () => live } } },
    )
  }
  const folder = join(dir, 'spill', 's-p4')
  const files = readdirSync(folder).filter((name) => name.endsWith('.json'))
  assert.equal(files.length, 2, 'rotation keeps spillKeepFiles: ' + files.join(','))
})
test('a string argument is treated as the summary, with a loud warning (measured 0.1.5 no-op)', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'observe', keepRecentImages: 0, keepRecentResults: 0 })
  const list = messages()
  const reply = await host.tools.get('fold_step').execute('把窗口拖到左边', {
    agent: { id: 's-str', session: { id: 's-str', deriveMessages: () => list } },
  })
  assert.match(reply, /已完成：把窗口拖到左边/)
  assert.match(reply, /参数是字符串/)
  assert.match(reply, /在 run_code 内调用 tools\.fold_step\(\{ summary: "一句话摘要" \}\)/, 'wrong-form warning teaches the real path')
  const marks = readJsonl(marksFileFor(dir))
  assert.equal(marks.length, 1, 'the call really recorded a boundary instead of a query')
  assert.equal(marks[0].summary, '把窗口拖到左边')
  assert.ok(readJsonl(logFileFor(dir, 'log-s-str')).some((line) => line.kind === 'coerce-args'))
})

test('work behind the latest user message is reported; includePrevious needs a boundary anchor', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'observe', keepRecentImages: 0, keepRecentResults: 0 })
  const list = [
    { id: 'u-old', role: 'user', source: { kind: 'user' }, content: [textBlock('do the long task')] },
    { id: 'a-1', role: 'assistant', source: { kind: 'model', provider: 'f', model: 'm' }, content: [{ type: 'tool-call', id: 'c1', name: 'run_code', arguments: {} }] },
    { id: 'r-1', role: 'tool', toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' }, content: [image(180000)] },
    { id: 'u-new', role: 'user', source: { kind: 'user' }, content: [textBlock('now write the report')] },
    { id: 'a-2', role: 'assistant', source: { kind: 'model', provider: 'f', model: 'm' }, content: [{ type: 'tool-call', id: 'c2', name: 'run_code', arguments: {} }] },
    { id: 'r-2', role: 'tool', toolCallId: 'c2', source: { kind: 'tool', callId: 'c2' }, content: [textBlock('report written')] },
  ]
  const exec = { agent: { id: 's-acr', session: { id: 's-acr', deriveMessages: () => list } } }

  const plain = await host.tools.get('fold_step').execute({ summary: 'report' }, exec)
  assert.match(plain, /本项 1 条结果/, 'only the result after the new user message is claimable')

  const hint = await host.tools.get('fold_step').execute({}, exec)
  assert.match(hint, /最近一条用户消息之前/, 'the unreachable work is named, not silently dropped')
  assert.match(hint, /锚点/, 'and the reason it cannot be reached is explained')

  // No mark was made before the user spoke, so this older screenshot cannot be
  // attributed to this item: crossing would let the new summary impersonate it.
  const replied = await host.tools.get('fold_step').execute({ summary: 'long task', includePrevious: true }, exec)
  assert.match(replied, /已完成：long task/)
  const marks = readJsonl(marksFileFor(dir))
  assert.equal(marks[marks.length - 1].images, 0, 'without an anchor the older screenshot is NOT claimed')
})

test('the reminder teaches the object form and adds a size bucket past 1 MB', () => {
  const small = mount({ logDir: newDir(), mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  const smallList = messages() // one 180 KB screenshot
  small.streamListener().call({ adapterStream: () => 'STREAM' }, { sessionId: 's-mb1', messages: smallList }, () => 'NEXT')
  const smallText = small.contextProvider().text({ agent: { session: { id: 's-mb1' } } })
  assert.match(smallText, /在 run_code 调 tools\.fold_step\(\{ summary:/)
  assert.equal(smallText.includes('MB'), false, 'below 1 MB the text stays quiet about size')

  const big = mount({ logDir: newDir(), mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  const bigList = [
    { id: 'u-big', role: 'user', source: { kind: 'user' }, content: [textBlock('look')] },
    { id: 'a-big', role: 'assistant', source: { kind: 'model', provider: 'f', model: 'm' }, content: [
      { type: 'tool-call', id: 'b1', name: 'run_code', arguments: {} },
      { type: 'tool-call', id: 'b2', name: 'run_code', arguments: {} },
      { type: 'tool-call', id: 'b3', name: 'run_code', arguments: {} },
    ] },
    { id: 'r-b1', role: 'tool', toolCallId: 'b1', source: { kind: 'tool', callId: 'b1' }, content: [{ type: 'image', attachment: { bytes: 900000, width: 2560, height: 1600 } }] },
    { id: 'r-b2', role: 'tool', toolCallId: 'b2', source: { kind: 'tool', callId: 'b2' }, content: [{ type: 'image', attachment: { bytes: 900000, width: 2560, height: 1600 } }] },
    { id: 'r-b3', role: 'tool', toolCallId: 'b3', source: { kind: 'tool', callId: 'b3' }, content: [{ type: 'image', attachment: { bytes: 900000, width: 2560, height: 1600 } }] },
  ]
  big.streamListener().call({ adapterStream: () => 'STREAM' }, { sessionId: 's-mb2', messages: bigList }, () => 'NEXT')
  const bigText = big.contextProvider().text({ agent: { session: { id: 's-mb2' } } })
  assert.match(bigText, /1 万级 token/, 'the saving band gives urgency without a per-screenshot number')
  assert.ok(!/\d+ 张截图|\d+ 条结果/.test(bigText), 'no exact counts: they change on every result')
})

test('a mark file written in the old callId:hash format still sweeps (S2 migration)', async () => {
  const dir = newDir()
  const list = [
    { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('go')] },
    { id: 'a-1', role: 'assistant', source: { kind: 'model', provider: 'f', model: 'm' }, content: [{ type: 'tool-call', id: 'c9', name: 'run_code', arguments: {} }] },
    { id: 'r-1', role: 'tool', toolCallId: 'c9', source: { kind: 'tool', callId: 'c9' }, content: [image(120000)] },
  ]
  // what 0.1.6 wrote: callId + ':' + sha8(content)
  const { writeFileSync } = await import('node:fs')
  writeFileSync(
    join(dir, 'marks-legacy-00000000.jsonl'),
    JSON.stringify({
      v: 1, sessionId: 's-leg', at: 1, summary: 'old item', keep: false,
      resultKeys: ['c9:1a2b3c4d'], lastCallId: 'c9', trimmed: 0, images: 1, bytes: 120000, mode: 'apply',
    }) + '\n',
    'utf8',
  )
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  let captured = null
  host.streamListener().call(
    { adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: 's-leg', messages: list },
    () => 'NEXT',
  )
  assert.ok(captured, 'the legacy mark still matches after the key migration')
  assert.match(captured.messages[2].content[0].text, /\[已完成\] old item/)
})

test('the receipt says what was folded and that a re-read is the way back (A11)', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  const list = [
    { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('go')] },
    { id: 'a-1', role: 'assistant', source: { kind: 'model', provider: 'f', model: 'm' }, content: [
      { type: 'tool-call', id: 'c1', name: 'run_code', arguments: {} },
      { type: 'tool-call', id: 'c2', name: 'run_code', arguments: {} },
    ] },
    { id: 'r-1', role: 'tool', toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' }, content: [image(180000)] },
    { id: 'r-2', role: 'tool', toolCallId: 'c2', source: { kind: 'tool', callId: 'c2' }, content: [textBlock('x'.repeat(9000))] },
  ]
  const reply = await host.tools.get('fold_step').execute({ summary: '看桌面并读文件' }, {
    agent: { id: 's-a11', session: { id: 's-a11', deriveMessages: () => list } },
  })
  assert.match(reply, /已完成：看桌面并读文件/)
  assert.match(reply, /折掉 \d+ 条结果/, 'the receipt names how many results left the request')
  assert.match(reply, /张截图/, 'and how many of them were screenshots')
  assert.match(reply, /重读 \/ 重跑/, 'and how to get the content back')
})

test('the compaction request is never rewritten (G1)', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  const list = messages()
  await host.tools.get('fold_step').execute({ summary: 'item' }, {
    agent: { id: 's-cp', session: { id: 's-cp', deriveMessages: () => list } },
  })
  let adapterCalls = 0
  let nextCalled = 0
  const returned = host.streamListener().call(
    { adapterStream: () => { adapterCalls += 1; return 'STREAM' } },
    { sessionId: 's-cp', messages: list, purpose: 'compaction' },
    () => { nextCalled += 1; return 'NEXT' },
  )
  assert.equal(returned, 'NEXT', 'compaction sees the real content')
  assert.equal(nextCalled, 1)
  assert.equal(adapterCalls, 0, 'the summary must not be built from [已完成] markers')
})

test('the receipt admits when the per-mark cap left older results behind (S4)', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, maxResultsPerMark: 1 })
  const list = [
    { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('go')] },
    { id: 'a-1', role: 'assistant', source: { kind: 'model', provider: 'f', model: 'm' }, content: [
      { type: 'tool-call', id: 'c1', name: 'run_code', arguments: {} },
      { type: 'tool-call', id: 'c2', name: 'run_code', arguments: {} },
    ] },
    { id: 'r-1', role: 'tool', toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' }, content: [image(90000)] },
    { id: 'r-2', role: 'tool', toolCallId: 'c2', source: { kind: 'tool', callId: 'c2' }, content: [image(90000)] },
  ]
  const reply = await host.tools.get('fold_step').execute({ summary: 'two shots' }, {
    agent: { id: 's-cap', session: { id: 's-cap', deriveMessages: () => list } },
  })
  assert.match(reply, /超过单次上限/, 'a silent trim would look like everything was closed')
})
test('0.1.11: the nudge rides the newest tool result, even before any mark exists', () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, remindMinResults: 1, remindMinBytes: 2048 })
  const list = messages()
  let captured = null
  const runtime = { adapterStream: (options) => { captured = options; return 'STREAM' } }
  let nextCalled = 0
  const returned = host.streamListener().call(runtime, { sessionId: 's-hint', messages: list }, () => {
    nextCalled += 1
    return 'NEXT'
  })
  assert.equal(returned, 'STREAM', 'the tail hint alone still needs a dispatched request')
  assert.equal(nextCalled, 0)
  assert.ok(captured, 'adapter received the hinted request')
  assert.notEqual(captured.messages, list, 'a copy, never the input array')
  const tail = captured.messages[2].content
  assert.equal(captured.messages[2].role, 'tool')
  assert.equal(tail.length, 3, 'one extra text block on the newest result')
  assert.equal(tail[2].text, CHECKPOINT_HINT, 'the fixed decision checkpoint rides the newest result')
  assert.match(tail[2].text, /fold_step/)
  assert.equal(list[2].content.length, 2, 'input not mutated')

  // observe mode is a dry run: no rewrite, no hint
  const observer = mount({ logDir: newDir(), mode: 'observe', remindMinResults: 1, remindMinBytes: 2048 })
  let observedNext = 0
  const returnedObserve = observer.streamListener().call(
    { adapterStream: () => { throw new Error('observe must not dispatch') } },
    { sessionId: 's-hint', messages: list },
    () => { observedNext += 1; return 'NEXT' },
  )
  assert.equal(returnedObserve, 'NEXT')
  assert.equal(observedNext, 1)
})

test('0.1.11: after an item is folded the hint is gone and the result is the one-line summary', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, remindMinResults: 1, remindMinBytes: 2048 })
  const list = messages()
  await host.tools.get('fold_step').execute({ summary: '截了屏并确认' }, {
    agent: { id: 's-2', session: { id: 's-2', deriveMessages: () => list } },
  })
  let captured = null
  host.streamListener().call(
    { adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: 's-2', messages: list },
    () => 'NEXT',
  )
  const folded = captured.messages[2].content
  assert.equal(folded.length, 1, 'folded result carries only the summary line')
  assert.match(folded[0].text, /^\[已完成\] 截了屏并确认/)
  assert.ok(!JSON.stringify(captured.messages).includes('〔本项'), 'nothing pending -> no tail hint')
})

test('0.1.12: a later mark claims the step produced before a mid-item user interjection', async () => {
  const mk = (id, callId) => ({ id, role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
    content: [{ type: 'tool-call', id: callId, name: 'run_code', arguments: {} }] })
  const res = (callId, text) => ({ id: 'r-' + callId, role: 'tool', toolCallId: callId, isError: false,
    source: { kind: 'tool', callId }, content: [textBlock(text)] })
  const list = [
    { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('go')] },
    mk('a-1', 'c1'), res('c1', 'x'.repeat(2000)),
  ]
  const host = mount({ logDir: newDir(), mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  const tool = host.tools.get('fold_step')
  const ctx = { agent: { id: 's-cross', session: { id: 's-cross', deriveMessages: () => list } } }
  await tool.execute({ summary: '第一步' }, ctx)                      // mark1 anchors at c1
  list.push(mk('a-2', 'c2'), res('c2', 'y'.repeat(2000)))             // produced before the interjection
  list.push({ id: 'u-2', role: 'user', source: { kind: 'user' }, content: [textBlock('steer')] })
  list.push(mk('a-3', 'c3'), res('c3', 'z'.repeat(2000)))
  const second = await tool.execute({ summary: '插话后继续' }, ctx)
  assert.match(second, /2 条结果/, 'c2 (before the interjection) and c3 both belong to this item: ' + second)

  let captured = null
  host.streamListener().call({ adapterStream: (o) => { captured = o; return 'STREAM'; } },
    { sessionId: 's-cross', messages: list }, () => 'NEXT')
  for (const index of [2, 4, 7]) {
    assert.match(captured.messages[index].content[0].text, /^\[已完成\]/, 'result ' + index + ' folded')
  }
})

test('0.1.12: with crossUserMessages off the interrupted step stays stranded', async () => {
  const mk = (id, callId) => ({ id, role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
    content: [{ type: 'tool-call', id: callId, name: 'run_code', arguments: {} }] })
  const res = (callId, text) => ({ id: 'r-' + callId, role: 'tool', toolCallId: callId, isError: false,
    source: { kind: 'tool', callId }, content: [textBlock(text)] })
  const list = [
    { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('go')] },
    mk('a-1', 'c1'), res('c1', 'x'.repeat(2000)),
  ]
  const host = mount({ logDir: newDir(), mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, crossUserMessages: false })
  const tool = host.tools.get('fold_step')
  const ctx = { agent: { id: 's-strict', session: { id: 's-strict', deriveMessages: () => list } } }
  await tool.execute({ summary: '第一步' }, ctx)
  list.push(mk('a-2', 'c2'), res('c2', 'y'.repeat(2000)))
  list.push({ id: 'u-2', role: 'user', source: { kind: 'user' }, content: [textBlock('steer')] })
  list.push(mk('a-3', 'c3'), res('c3', 'z'.repeat(2000)))
  const second = await tool.execute({ summary: '插话后继续' }, ctx)
  assert.match(second, /1 条结果/, 'off means the old behaviour: only c3: ' + second)
})

test('0.1.12: every hinted request leaves a hint line in the plugin log', () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, remindMinResults: 1, remindMinBytes: 2048 })
  const list = messages()
  host.streamListener().call({ adapterStream: () => 'STREAM' }, { sessionId: 's-hintlog', messages: list }, () => 'NEXT')
  const lines = readJsonl(logFileFor(dir, 'log-s'))
  const hint = lines.find((line) => line.kind === 'hint')
  assert.ok(hint, 'a hint event was written: ' + JSON.stringify(lines.map((l) => l.kind)))
  assert.equal(hint.results, 1)
  assert.equal(hint.streak, 1)
  assert.ok(hint.saveTokens > 0)
})

test('0.1.13: a request no mark can match must still carry the tail hint', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, remindMinResults: 1, remindMinBytes: 512 })
  const list = messages()
  const ctx = { agent: { id: 's-nokey', session: { id: 's-nokey', deriveMessages: () => list } } }
  // keep:true records a boundary but is never swept -> nothing can match on the next request
  await host.tools.get('fold_step').execute({ summary: '留个锚点', keep: true }, ctx)
  list.push({ id: 'a-2', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
    content: [{ type: 'tool-call', id: 'c2', name: 'run_code', arguments: {} }] })
  list.push({ id: 'r-2', role: 'tool', toolCallId: 'c2', isError: false,
    source: { kind: 'tool', callId: 'c2' }, content: [textBlock('w'.repeat(4000))] })

  let captured = null
  const returned = host.streamListener().call(
    { adapterStream: (o) => { captured = o; return 'STREAM'; } },
    { sessionId: 's-nokey', messages: list },
    () => 'NEXT',
  )
  assert.equal(returned, 'STREAM', 'before 0.1.13 this returned NEXT and the nudge never left')
  assert.ok(captured, 'the hinted request was dispatched')
  const tailText = captured.messages[captured.messages.length - 1].content.slice(-1)[0].text
  assert.equal(tailText, CHECKPOINT_HINT)

  const lines = readJsonl(logFileFor(dir, 'log-s'))
  assert.ok(lines.some((l) => l.kind === 'skip' && l.reason === 'no-key-match'), 'the skip is still recorded')
  const hint = lines.find((l) => l.kind === 'hint')
  assert.ok(hint, 'and the hint is logged: ' + JSON.stringify(lines.map((l) => l.kind)))
  assert.equal(hint.results, 1)
})

test('50. the runtime-context reminder is opt-in: the default registers no section', async () => {
  assert.equal(DEFAULTS.contextReminder, false, 'shipped default keeps the snapshot stable')
  const off = mount({ logDir: newDir(), mode: 'apply', contextReminder: false })
  assert.equal(off.contextProvider(), undefined, 'no context section is registered')
  const on = mount({ logDir: newDir(), mode: 'apply', contextReminder: true })
  assert.equal(typeof on.contextProvider()?.text, 'function', 'the old channel can be switched back on')
})

test('51. a compaction that destroys the boundary recovers the topic floor and still nudges', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentResults: 0 })
  const tool = host.tools.get('fold_step')
  const live = messages()
  await tool.execute(
    { summary: 'an item from before the compaction' },
    { agent: { id: 's-b', session: { id: 's-b', deriveMessages: () => live } } },
  )

  // The history was rebuilt: the anchored call id c1 is gone, so recovery uses the last
  // genuine user message as the floor. c9 is claimable again in this very window.
  const rebuilt = [
    { id: 'u-2', role: 'user', source: { kind: 'user' }, content: [textBlock('go on')] },
    {
      id: 'a-9',
      role: 'assistant',
      source: { kind: 'model', provider: 'fake', model: 'm' },
      content: [{ type: 'tool-call', id: 'c9', name: 'run_code', arguments: {} }],
    },
    {
      id: 'r-9',
      role: 'tool',
      toolCallId: 'c9',
      isError: false,
      source: { kind: 'tool', callId: 'c9' },
      content: [textBlock('x'.repeat(4000))],
    },
  ]
  let captured = null
  const returned = host.streamListener().call(
    { adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: 's-b', messages: rebuilt },
    () => 'NEXT',
  )
  assert.equal(returned, 'STREAM', 'the nudge goes out instead of staying silent')
  const last = captured.messages[captured.messages.length - 1]
  assert.match(JSON.stringify(last.content), /fold_step/, 'the hint still rides the newest result')
  assert.ok(JSON.stringify(last.content).includes('检查点：'), 'it is the ordinary checkpoint hint')
  assert.doesNotMatch(JSON.stringify(last.content), /重新立锚|压缩后边界丢失/)
})

test('59. the runtime-context snapshot at the tail does not hide the recovered-window nudge', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentResults: 0 })
  const tool = host.tools.get('fold_step')
  const live = messages()
  await tool.execute(
    { summary: 'an item from before the restart' },
    { agent: { id: 's-c', session: { id: 's-c', deriveMessages: () => live } } },
  )
  // Exactly the shape a real request has after a restart: the anchored call id is gone AND
  // the request ends with a user-role runtime-context snapshot. The recovery floor is the
  // last GENUINE user message, so the snapshot neither cuts the window nor moves its start.
  const rebuilt = [
    { id: 'u-3', role: 'user', source: { kind: 'user' }, content: [textBlock('go on')] },
    {
      id: 'a-8',
      role: 'assistant',
      source: { kind: 'model', provider: 'fake', model: 'm' },
      content: [{ type: 'tool-call', id: 'c8', name: 'run_code', arguments: {} }],
    },
    {
      id: 'r-8',
      role: 'tool',
      toolCallId: 'c8',
      isError: false,
      source: { kind: 'tool', callId: 'c8' },
      content: [textBlock('x'.repeat(4000))],
    },
    {
      id: 'u-ctx',
      role: 'user',
      source: { kind: 'runtime-context', form: 'snapshot', sections: [] },
      content: [textBlock('Current working directory: "E:\\dsh".')],
    },
  ]
  let captured = null
  const returned = host.streamListener().call(
    { adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: 's-c', messages: rebuilt },
    () => 'NEXT',
  )
  assert.equal(returned, 'STREAM', 'the recovered-window nudge goes out even though a snapshot ends the request')
  // The hint rides the newest TOOL result; the runtime-context snapshot stays last and must
  // not be touched (it is rebuilt by the host, and rewriting it would churn the tail).
  const tailSnapshot = captured.messages[captured.messages.length - 1]
  assert.equal(tailSnapshot.role, 'user')
  assert.equal(JSON.stringify(tailSnapshot), JSON.stringify(rebuilt[rebuilt.length - 1]), 'the snapshot is untouched')
  const withHint = captured.messages.filter((m) => m.role === 'tool' && JSON.stringify(m.content).includes('检查点：'))
  assert.equal(withHint.length, 1, 'exactly one result carries the ordinary hint')
  assert.ok(!/重新立锚|压缩后边界丢失/.test(JSON.stringify(captured.messages)))
})

test('52. folding does not count its own receipt as pending work', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply' })
  const tool = host.tools.get('fold_step')
  const live = messages()
  const receipt = await tool.execute(
    { summary: 'item one' },
    { agent: { id: 's-r', session: { id: 's-r', deriveMessages: () => live } } },
  )
  assert.match(receipt, /已完成：item one/)

  // The next request carries that receipt as the newest tool result. Without the fix it
  // was counted as one pending result, so every fold nagged the model to fold again.
  live.push({
    id: 'a-2',
    role: 'assistant',
    source: { kind: 'model', provider: 'fake', model: 'm' },
    content: [{ type: 'tool-call', id: 'c2', name: 'fold_step', arguments: {} }],
  })
  live.push({
    id: 'r-2',
    role: 'tool',
    toolCallId: 'c2',
    isError: false,
    source: { kind: 'tool', callId: 'c2' },
    content: [textBlock(receipt)],
  })
  const withReceipt = live
  let captured = null
  const returned = host.streamListener().call(
    { adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: 's-r', messages: withReceipt },
    () => 'NEXT',
  )
  assert.equal(returned, 'NEXT', 'nothing left to fold, so nothing to nag about')
  assert.equal(captured, null, 'the request is passed through untouched')
})


test('55. a PTC-shaped fold receipt does not trigger another nudge', async () => {
  const host = mount({ logDir: newDir(), mode: 'apply' })
  const tool = host.tools.get('fold_step')
  const live = messages()
  const receipt = await tool.execute(
    { summary: 'nested item' },
    { agent: { id: 's-n', session: { id: 's-n', deriveMessages: () => live } } },
  )
  live.push({
    id: 'a-n', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
    content: [{ type: 'tool-call', id: 'c-n', name: 'run_code', arguments: {} }],
  })
  live.push({
    id: 'r-n', role: 'tool', toolCallId: 'c-n', isError: false, source: { kind: 'tool', callId: 'c-n' },
    content: [textBlock(JSON.stringify({ name: 'fold_step', content: receipt }))],
  })
  let captured = null
  const returned = host.streamListener().call(
    { adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: 's-n', messages: live },
    () => 'NEXT',
  )
  assert.equal(returned, 'NEXT', 'the receipt alone is not pending work')
  assert.equal(captured, null)
})

test('61. an earlier flat receipt cannot shift the index of the one being discounted', async () => {
  const host = mount({ logDir: newDir(), mode: 'apply' })
  const tool = host.tools.get('fold_step')
  const live = messages()
  const exec = (summary) => tool.execute(
    { summary },
    { agent: { id: 's-i', session: { id: 's-i', deriveMessages: () => live } } },
  )

  // Fold 1 on a FLAT host: its receipt is a bare "已完成：…" result, which the scan filter drops.
  const receipt1 = await exec('first item')
  live.push({
    id: 'a-i1', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
    content: [{ type: 'tool-call', id: 'c-i1', name: 'fold_step', arguments: {} }],
  })
  live.push({
    id: 'r-i1', role: 'tool', toolCallId: 'c-i1', isError: false, source: { kind: 'tool', callId: 'c-i1' },
    content: [textBlock(receipt1)],
  })

  // Fold 2 in the PTC shape: real program output, the receipt, and the host's own tail line.
  const receipt2 = await exec('second item')
  live.push({
    id: 'a-i2', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
    content: [{ type: 'tool-call', id: 'c-i2', name: 'run_code', arguments: {} }],
  })
  live.push({
    id: 'r-i2', role: 'tool', toolCallId: 'c-i2', isError: false, source: { kind: 'tool', callId: 'c-i2' },
    content: [textBlock('results ok\n' + receipt2 + '\nFile sandbox: workspace-write; enforcement: partial.')],
  })

  let captured = null
  const returned = host.streamListener().call(
    { adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: 's-i', messages: live },
    () => 'NEXT',
  )
  // Dropping r-i1 (the flat receipt) shifts every later index by one. Measured live: that made
  // the discount look at the wrong message and skip, so the request nagged "1 条/603B" for a
  // receipt that was alone in its result.
  assert.equal(returned, 'NEXT', 'nothing cleanable and nothing to nag about')
  assert.equal(captured, null, 'the second receipt is discounted, so no nudge goes out')
})

test('60. the receipt is discounted on EVERY later request, not just the next one', async () => {
  const host = mount({ logDir: newDir(), mode: 'apply' })
  const tool = host.tools.get('fold_step')
  const live = messages()
  const receipt = await tool.execute(
    { summary: 'lingering receipt' },
    { agent: { id: 's-l', session: { id: 's-l', deriveMessages: () => live } } },
  )
  live.push({
    id: 'a-l', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
    content: [{ type: 'tool-call', id: 'c-l', name: 'run_code', arguments: {} }],
  })
  live.push({
    id: 'r-l', role: 'tool', toolCallId: 'c-l', isError: false, source: { kind: 'tool', callId: 'c-l' },
    content: [textBlock(JSON.stringify({ name: 'fold_step', content: receipt }))],
  })
  // The receipt is a tool result that STAYS in the request until it is folded. Measured in the
  // replay harness: a one-shot discount made the second request count it again ("2 条/543B").
  for (const round of ['first', 'second', 'third']) {
    let captured = null
    const returned = host.streamListener().call(
      { adapterStream: (options) => { captured = options; return 'STREAM' } },
      { sessionId: 's-l', messages: live },
      () => 'NEXT',
    )
    assert.equal(returned, 'NEXT', 'the receipt alone is never pending work (' + round + ' request)')
    assert.equal(captured, null, 'nothing to rewrite and nothing to nag about (' + round + ')')
  }
})

test('56. real output travelling with the receipt still gets the nudge', async () => {
  // keepRecentResults 0: the point here is that the receipt is discounted, not that the result
  // is still inside the keep window.
  const host = mount({ logDir: newDir(), mode: 'apply', keepRecentResults: 0 })
  const tool = host.tools.get('fold_step')
  const live = messages()
  const receipt = await tool.execute(
    { summary: 'item with output' },
    { agent: { id: 's-o', session: { id: 's-o', deriveMessages: () => live } } },
  )
  live.push({
    id: 'a-o', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
    content: [{ type: 'tool-call', id: 'c-o', name: 'run_code', arguments: {} }],
  })
  live.push({
    id: 'r-o', role: 'tool', toolCallId: 'c-o', isError: false, source: { kind: 'tool', callId: 'c-o' },
    content: [textBlock(JSON.stringify({ name: 'fold_step', content: receipt }) + '\n' + 'z'.repeat(4000))],
  })
  let captured = null
  const returned = host.streamListener().call(
    { adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: 's-o', messages: live },
    () => 'NEXT',
  )
  assert.equal(returned, 'STREAM', 'a real payload next to the receipt is still work')
  assert.match(JSON.stringify(captured.messages), /1 条/, 'counted once, with the receipt discounted')
})

test('57. output next to the receipt that would fold to nothing does not nag', async () => {
  const host = mount({ logDir: newDir(), mode: 'apply' })
  const tool = host.tools.get('fold_step')
  const live = messages()
  const receipt = await tool.execute(
    { summary: 'tiny leftover' },
    { agent: { id: 's-t', session: { id: 's-t', deriveMessages: () => live } } },
  )
  live.push({
    id: 'a-t', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
    content: [{ type: 'tool-call', id: 'c-t', name: 'run_code', arguments: {} }],
  })
  // 100 B of real output is below minBytes, so a fold of it releases nothing. Nagging here
  // is what produced the 62% empty folds measured in a real window.
  live.push({
    id: 'r-t', role: 'tool', toolCallId: 'c-t', isError: false, source: { kind: 'tool', callId: 'c-t' },
    content: [textBlock(JSON.stringify({ name: 'fold_step', content: receipt }) + '\n' + 'z'.repeat(100))],
  })
  let captured = null
  const returned = host.streamListener().call(
    { adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: 's-t', messages: live },
    () => 'NEXT',
  )
  assert.equal(returned, 'NEXT', 'a fold of this would change nothing')
  assert.equal(captured, null)
})

test('58. a receipt carrying JSON-escaped characters is still recognised', async () => {
  const host = mount({ logDir: newDir(), mode: 'apply' })
  const tool = host.tools.get('fold_step')
  const live = messages()
  // A summary with a quote and a backslash makes the raw text differ from its JSON form,
  // which is the only form the PTC dispatch actually carries.
  const receipt = await tool.execute(
    { summary: 'quote " and \\ backslash' },
    { agent: { id: 's-e', session: { id: 's-e', deriveMessages: () => live } } },
  )
  assert.match(receipt, /quote " and \\ backslash/)
  live.push({
    id: 'a-e', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
    content: [{ type: 'tool-call', id: 'c-e', name: 'run_code', arguments: {} }],
  })
  live.push({
    id: 'r-e', role: 'tool', toolCallId: 'c-e', isError: false, source: { kind: 'tool', callId: 'c-e' },
    content: [textBlock(JSON.stringify({ name: 'fold_step', content: receipt }))],
  })
  let captured = null
  const returned = host.streamListener().call(
    { adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: 's-e', messages: live },
    () => 'NEXT',
  )
  assert.equal(returned, 'NEXT', 'the escaped receipt is the same receipt')
  assert.equal(captured, null)
})

test('59. the nudge needs a foldable result AND remindMinBytes of pending (0.1.23)', () => {
  const pair = (n, bytes) => ([
    {
      id: 'a-' + n, role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
      content: [{ type: 'tool-call', id: 'c-' + n, name: 'run_code', arguments: {} }],
    },
    {
      id: 'r-' + n, role: 'tool', toolCallId: 'c-' + n, isError: false,
      source: { kind: 'tool', callId: 'c-' + n }, content: [textBlock('z'.repeat(bytes))],
    },
  ])
  const base = [{ id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('go')] }]
  const call = (list, sid) => {
    const host = mount({ logDir: newDir(), mode: 'apply' })
    let seen = 'NEXT'
    host.streamListener().call(
      { adapterStream: () => { seen = 'STREAM'; return 'STREAM' } },
      { sessionId: sid, messages: list },
      () => 'NEXT',
    )
    return seen
  }
  // foldable (the oldest escapes keepRecentResults: 2) but 1.8 KB < remindMinBytes: stay quiet
  assert.equal(call([...base, ...pair(1, 600), ...pair(2, 600), ...pair(3, 600)], 's-g1'), 'NEXT',
    'a foldable pile under remindMinBytes is not worth an interruption')
  // same shape, over the byte gate
  assert.equal(call([...base, ...pair(1, 600), ...pair(2, 600), ...pair(3, 3000)], 's-g2'), 'STREAM',
    'foldable and over the gate nudges')
  // plenty of bytes, but every result is still inside keepRecentResults: nothing to fold yet
  assert.equal(call([...base, ...pair(1, 4000), ...pair(2, 4000)], 's-g3'), 'NEXT',
    'bytes alone do not justify a nudge')
})

test('60. every request logs a dispatch record with the size it actually sent (0.1.24)', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  const shot = (id) => ({
    id: 'r-' + id,
    role: 'tool',
    toolCallId: id,
    isError: false,
    source: { kind: 'tool', callId: id },
    content: [textBlock('shot ' + id), image(600000)],
  })
  const call = (id) => ({
    id: 'a-' + id,
    role: 'assistant',
    source: { kind: 'model', provider: 'fake', model: 'm' },
    content: [{ type: 'tool-call', id, name: 'run_code', arguments: {} }],
  })
  const list = [
    { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('go')] },
    call('c1'), shot('c1'), call('c2'), shot('c2'),
  ]
  await host.tools.get('fold_step').execute({ summary: 'done' }, {
    agent: { id: 's-d', session: { id: 's-d', deriveMessages: () => list } },
  })
  const listener = host.streamListener()
  // The same request twice: 'sweep' is de-duplicated by fingerprint, 'dispatch' must not be,
  // or it could not be joined with one usage sample per request.
  listener.call({ adapterStream: () => 'STREAM' }, { sessionId: 's-d', messages: list }, () => 'NEXT')
  listener.call({ adapterStream: () => 'STREAM' }, { sessionId: 's-d', messages: list }, () => 'NEXT')
  const lines = readJsonl(logFileFor(dir, 'log-s-d'))
  const dispatches = lines.filter((line) => line.kind === 'dispatch')
  assert.equal(dispatches.length, 2, 'one record per request')
  assert.equal(lines.filter((line) => line.kind === 'sweep').length, 1, 'sweep stays de-duplicated')
  assert.equal(dispatches[0].mode, 'apply')
  assert.equal(dispatches[0].messages, list.length, 'the record says how many messages were sent')
  assert.ok(dispatches[0].results > 0, 'and how many results it folded')
  assert.ok(dispatches[0].bytesBefore > 0 && dispatches[0].bytesAfter > 0)
  assert.ok(dispatches[0].bytesAfter < dispatches[0].bytesBefore, 'the sent list is smaller than the raw one')
  assert.equal(dispatches[0].saveBytes, dispatches[0].bytesBefore - dispatches[0].bytesAfter)
})

const thinkingTurn = (n) => ({
  role: 'assistant',
  content: [
    { type: 'reasoning', text: 'r'.repeat(2000 + n), signature: 'reasoning_content' },
    { type: 'text', text: 'step ' + n },
  ],
})
const thinkingSession = (turns) => [
  { role: 'user', content: [{ type: 'text', text: 'go' }] },
  ...Array.from({ length: turns }, (_, i) => thinkingTurn(i)),
]

test('0.2.1 folds earlier thinking with no mark at all and persists the frontier', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentReasoning: 2, reasoningMinBytes: 100 })
  const list = thinkingSession(5)

  let captured = null
  const runtime = { adapterStream: (options) => { captured = options; return 'STREAM' } }
  const returned = host.streamListener().call(runtime, { sessionId: 's-r', messages: list }, () => 'NEXT')
  assert.equal(returned, 'STREAM', 'the rewritten request went to the adapter')
  assert.ok(captured, 'the adapter received a request')
  assert.equal(captured.messages[1].content[0].text, list[1].content[0].text, 'the frozen backlog is untouched')
  assert.equal(captured.messages[3].content[0].text, REASONING_MARK, 'the expiring turn is folded')
  assert.equal(captured.messages[3].content[0].signature, 'reasoning_content', 'the signature survives')
  assert.equal(captured.messages[5].content[0].text, list[5].content[0].text, 'the keep window is whole')
  assert.equal(list[3].content[0].text, 'r'.repeat(2002), 'the input array was not mutated')

  const state = JSON.parse(readFileSync(join(dir, 'reasoning-s-r.json'), 'utf8'))
  assert.equal(state.frontier, 2, 'the backlog edge is on disk')

  const lines = readJsonl(logFileFor(dir, 'log-s-r'))
  const sent = lines.filter((line) => line.kind === 'dispatch')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].reasoning, 1)
  assert.ok(sent[0].bytesAfter < sent[0].bytesBefore)

  // One more assistant turn: only the newly expired turn is added, the earlier fold is reused.
  const longer = thinkingSession(6)
  let second = null
  const runtime2 = { adapterStream: (options) => { second = options; return 'STREAM' } }
  host.streamListener().call(runtime2, { sessionId: 's-r', messages: longer }, () => 'NEXT')
  assert.equal(second.messages[3].content[0].text, REASONING_MARK, 'still folded')
  assert.equal(second.messages[4].content[0].text, REASONING_MARK, 'the newly expired turn folded too')
  assert.equal(JSON.stringify(second.messages[3]), JSON.stringify(captured.messages[3]), 'byte-identical across requests')
  assert.equal(second.messages[6].content[0].text, longer[6].content[0].text, 'the keep window is whole again')
})

// 0.2.4: the reasoning anchor can be stranded by compaction (frontier > edge, range empty
// forever, channel dead). rewrite.js repairs it -- but before this the repair left no trace in
// either log, so the failure in RESULTS L41 was only visible by its absence.
test('0.2.4 logs reasoningReset when compaction strands the reasoning frontier', async () => {
  const dir = newDir()
  writeFileSync(join(dir, 'reasoning-s-reset.json'), JSON.stringify({ v: 1, sessionId: 's-reset', frontier: 71 }), 'utf8')
  const host = mount({ logDir: dir, mode: 'apply', keepRecentReasoning: 2, reasoningMinBytes: 100 })
  const list = thinkingSession(5)

  let captured = null
  host.streamListener().call(
    { adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: 's-reset', messages: list },
    () => 'NEXT',
  )
  assert.ok(captured, 'the request went out')

  // The stranded anchor is repaired and persisted again ...
  const state = JSON.parse(readFileSync(join(dir, 'reasoning-s-reset.json'), 'utf8'))
  assert.equal(state.frontier, 0, 'the stranded frontier restarted at 0')

  // ... and the log says so, which is the whole point: a reset must be greppable.
  const lines = readJsonl(logFileFor(dir, 'log-s-reset'))
  const sent = lines.filter((line) => line.kind === 'dispatch')
  assert.equal(sent.length, 1, 'one dispatch record')
  assert.equal(sent[0].reasoningReset, 1, 'the reset is in the dispatch record')
  const swept = lines.filter((line) => line.kind === 'sweep' || line.kind === 'observe')
  if (swept.length > 0) assert.equal(swept[0].reasoningReset, 1, 'and in the sweep record when one is written')

  // A later request that needs no reset says so explicitly instead of omitting the field.
  const later = thinkingSession(6)
  host.streamListener().call(
    { adapterStream: () => 'STREAM' },
    { sessionId: 's-reset', messages: later },
    () => 'NEXT',
  )
  const after = readJsonl(logFileFor(dir, 'log-s-reset')).filter((line) => line.kind === 'dispatch')
  const last = after[after.length - 1]
  assert.equal(last.reasoningReset, 0, 'no reset, and the field is still written')
  // The repair restarted the anchor at 0, so this request folds the whole backlog rather
  // than a single turn -- that is the channel being alive again, not a regression.
  assert.ok(last.reasoning > 1, 'the channel keeps folding its tail: ' + last.reasoning)
})


test('66. a failed result is not pending work, and the query names the real reason (C12)', async () => {
  const failedResult = (isError) => [
    { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('go')] },
    { id: 'a-1', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
      content: [{ type: 'tool-call', id: 'c1', name: 'run_code', arguments: {} }] },
    { id: 'r-1', role: 'tool', toolCallId: 'c1', isError,
      source: { kind: 'tool', callId: 'c1' }, content: [textBlock('boom'), image(180000)] },
  ]

  // An error-only item: no nudge, because nothing in it can be folded. Before the fix the
  // query asked for a fold that the fold itself refuses, and blamed it on minBytes
  // ("1 条结果（约 176 KB），但都低于清理门槛") for a result that is not small at all.
  const only = mount({ logDir: newDir(), mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  const onlyList = failedResult(true)
  only.streamListener().call({ adapterStream: () => 'STREAM' }, { sessionId: 's-err', messages: onlyList }, () => 'NEXT')
  assert.equal(only.contextProvider().text({ agent: { session: { id: 's-err' } } }), '',
    'no reminder for work that cannot be folded')
  const query = await only.tools.get('fold_step').execute({},
    { agent: { id: 's-err', session: { id: 's-err', deriveMessages: () => onlyList } } })
  assert.match(query, /失败/, 'the real reason is named: ' + query)
  assert.ok(!/低于清理门槛/.test(query), 'the wrong reason is gone: ' + query)

  // Mixed item: the count and the size describe only what a fold can actually release.
  const mixedDir = newDir()
  const host = mount({ logDir: mixedDir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, remindMinResults: 1, remindMinBytes: 512 })
  const list = [
    ...failedResult(true),
    { id: 'a-2', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
      content: [{ type: 'tool-call', id: 'c2', name: 'run_code', arguments: {} }] },
    { id: 'r-2', role: 'tool', toolCallId: 'c2', isError: false,
      source: { kind: 'tool', callId: 'c2' }, content: [textBlock('ok'), image(180000)] },
  ]
  let captured = null
  host.streamListener().call({ adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: 's-mix', messages: list }, () => 'NEXT')
  const tail = captured.messages[captured.messages.length - 1].content
  const tailText = tail[tail.length - 1].text
  assert.equal(tailText, CHECKPOINT_HINT)
  const mixedHint = eventsIn(mixedDir).filter((line) => line.kind === 'hint').pop()
  assert.equal(mixedHint.results, 1, 'the audit counts one foldable result, not two')
})


// --- 0.2.5: foldErrors (task 4) -----------------------------------------------------------
const eventsIn = (dir) => readdirSync(dir)
  .filter((name) => name.endsWith('.jsonl'))
  .flatMap((name) => readJsonl(join(dir, name)))
const hintsIn = (dir) => eventsIn(dir).filter((line) => line.kind === 'hint')

const spillFilesIn = (dir) => {
  try {
    return readdirSync(join(dir, 'spill')).flatMap((session) => {
      try {
        return readdirSync(join(dir, 'spill', session)).map((file) => join(dir, 'spill', session, file))
      } catch { return [] }
    })
  } catch { return [] }
}

// user / ok result / failed result in one window: the failure is the pit the item absorbed.
const windowWithFailure = (okText, errText) => [
  { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('go')] },
  { id: 'a-1', role: 'assistant', source: { kind: 'model', provider: 'f', model: 'm' }, content: [{ type: 'tool-call', id: 'c1', name: 'run_code', arguments: {} }] },
  { id: 'r-1', role: 'tool', toolCallId: 'c1', isError: false, source: { kind: 'tool', callId: 'c1' }, content: [textBlock(okText)] },
  { id: 'a-2', role: 'assistant', source: { kind: 'model', provider: 'f', model: 'm' }, content: [{ type: 'tool-call', id: 'c2', name: 'run_code', arguments: {} }] },
  { id: 'r-2', role: 'tool', toolCallId: 'c2', isError: true, source: { kind: 'tool', callId: 'c2' }, content: [textBlock(errText)] },
]

const finish = (host, sid, list, args = {}) => host.tools.get('fold_step').execute(args, {
  agent: { id: sid, session: { id: sid, deriveMessages: () => list } },
})

test('67. foldErrors=never keeps the failed result (the pre-0.2.5 behaviour)', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, foldErrors: 'never' })
  const list = windowWithFailure('o'.repeat(5000), 'Error: boom ' + 'e'.repeat(5000))
  const reply = await finish(host, 's-fe-never', list, { summary: 'item with one failure' })
  // Only the successful result is pending, so the receipt talks about one result.
  assert.match(reply, /1 条结果/, 'the failed result is not counted as foldable')

  let captured = null
  host.streamListener().call(
    { adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: 's-fe-never', messages: list },
    () => 'NEXT',
  )
  const left = captured.messages.filter((message) => message.role === 'tool')
  // A fold replaces the CONTENT of a result; the message itself stays (the call id must
  // survive). So "still there verbatim" is the assertion, not a message count.
  const kept = left.find((message) => message.isError === true)
  assert.ok(kept, 'the failed message is still a failed message')
  assert.match(kept.content[0].text, /Error: boom/, 'the failure text is untouched')
  assert.match(left[0].content[0].text, /已完成/, 'the successful result did fold')
})

test('68. foldErrors=onFinish folds the failure with its item, and spill keeps the text (task 4)', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  const list = windowWithFailure('o'.repeat(5000), 'Error: boom ' + 'e'.repeat(5000))
  const reply = await finish(host, 's-fe-finish', list, { summary: 'item with one failure' })
  assert.doesNotMatch(reply, /失败结果是证据/)
  assert.match(reply, /原文/)

  let captured = null
  host.streamListener().call(
    { adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: 's-fe-finish', messages: list },
    () => 'NEXT',
  )
  const tools = captured.messages.filter((message) => message.role === 'tool')
  assert.equal(tools.length, 2, 'both results were replaced by the receipt')
  for (const message of tools) assert.match(message.content[0].text, /已完成/)

  // The read-back path the plan demanded: one read of one spill file finds the error text.
  const files = spillFilesIn(dir)
  assert.equal(files.length, 1, 'exactly one spill file')
  assert.match(readFileSync(files[0], 'utf8'), /Error: boom/, 'the original failure is recoverable verbatim')
})

test('69. foldErrors=always counts and folds failures like any other result', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, foldErrors: 'always' })
  // An error-only window: 'never'/'onFinish' would report nothing foldable.
  const list = [
    { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('go')] },
    { id: 'a-1', role: 'assistant', source: { kind: 'model', provider: 'f', model: 'm' }, content: [{ type: 'tool-call', id: 'c1', name: 'run_code', arguments: {} }] },
    { id: 'r-1', role: 'tool', toolCallId: 'c1', isError: true, source: { kind: 'tool', callId: 'c1' }, content: [textBlock('Error: ' + 'e'.repeat(4000))] },
  ]
  // 'always' counts them as ordinary results, so the plain "N 条结果可以清掉" branch applies
  // -- the "only failed results" branch is exactly what this mode removes.
  const asked = await finish(host, 's-fe-always', list)
  assert.match(asked, /1 条结果/)
  assert.doesNotMatch(asked, /失败的工具结果/)

  const reply = await finish(host, 's-fe-always', list, { summary: 'item with one failure' })
  assert.match(reply, /1 条结果/, 'the failed result is foldable in this mode')
  let captured = null
  host.streamListener().call(
    { adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: 's-fe-always', messages: list },
    () => 'NEXT',
  )
  assert.equal(captured.messages.filter((message) => message.role === 'tool').length, 1)
  assert.match(captured.messages.filter((message) => message.role === 'tool')[0].content[0].text, /已完成/)
})

// --- 0.2.5: snoozeTurns (task 5) ----------------------------------------------------------
test('70. snoozeTurns silences the reminder for N turns, then it comes back on its own (task 5)', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  const list = messages()
  const stream = (sid) => host.streamListener().call(
    { adapterStream: () => 'STREAM' }, { sessionId: sid, messages: list }, () => 'NEXT',
  )

  stream('s-snooze')
  assert.equal(hintsIn(dir).length, 1, 'the pile is worth a nudge to begin with')

  const reply = await finish(host, 's-snooze', list, { snoozeTurns: 3 })
  assert.match(reply, /已静默 3 轮/)

  // The context channel agrees, and peeking does not spend a turn.
  assert.equal(host.contextProvider().text({ agent: { session: { id: 's-snooze' } } }), '',
    'the context channel agrees with the tail channel')
  assert.equal(host.contextProvider().text({ agent: { session: { id: 's-snooze' } } }), '',
    'a peek never eats the quota')

  // Three quiet requests: no hint is logged.
  for (let turn = 0; turn < 3; turn += 1) stream('s-snooze')
  assert.equal(hintsIn(dir).length, 1, 'no nudge during the quiet turns')

  // The fourth request is past the snooze: the nudge returns, nothing had to clear it.
  stream('s-snooze')
  assert.equal(hintsIn(dir).length, 2, 'the reminder comes back when the turns run out')
})

test('71. snoozeTurns is capped, so it can never become "never nag again"', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, snoozeMaxTurns: 2 })
  const list = messages()
  const reply = await finish(host, 's-cap', list, { snoozeTurns: 99 })
  assert.match(reply, /已静默 2 轮/)
  assert.match(reply, /上限 2 轮/)
})

test('72. a snoozed turn is spent by a request that could have nudged, not by a quiet one', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  const list = messages()
  const stream = (sid, messagesForCall) => host.streamListener().call(
    { adapterStream: () => 'STREAM' }, { sessionId: sid, messages: messagesForCall }, () => 'NEXT',
  )
  await finish(host, 's-spend', list, { snoozeTurns: 2 })

  // Nothing pending: this request would not have nudged anyway, so it must not eat a turn.
  const small = [{ id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('hi')] }]
  stream('s-spend', small)

  stream('s-spend', list)   // spends turn 1 of 2
  stream('s-spend', list)   // spends turn 2 of 2
  assert.equal(hintsIn(dir).length, 0, 'still quiet while the turns last')
  stream('s-spend', list)   // nothing left to spend: the nudge returns
  assert.equal(hintsIn(dir).length, 1)
})


/* 0.2.7 (plan task 9): historical run_code bodies, through the real llm/stream + fold_step path. */

const argsMessages = () => [
  { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('go')] },
  {
    id: 'a-1',
    role: 'assistant',
    source: { kind: 'model', provider: 'fake', model: 'm' },
    content: [{ type: 'tool-call', id: 'c1', name: 'run_code', arguments: JSON.stringify({ description: '跑一遍测试', code: 'x'.repeat(3000) }) }],
  },
  {
    id: 'r-1',
    role: 'tool',
    toolCallId: 'c1',
    isError: false,
    source: { kind: 'tool', callId: 'c1' },
    content: [textBlock('n'.repeat(3000))],
  },
]

test('0.2.7 h: the fold blanks the finished item\'s program body and keeps the call pairing', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  const live = argsMessages()
  const receipt = await host.tools.get('fold_step').execute(
    { summary: '把测试跑完' },
    { agent: { id: 's-args', session: { id: 's-args', deriveMessages: () => live } } },
  )
  assert.match(receipt, /1 次调用的程序正文/, 'the receipt names the program bodies too: ' + receipt)

  let captured = null
  const returned = host.streamListener().call(
    { adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: 's-args', messages: live },
    () => 'NEXT',
  )
  assert.equal(returned, 'STREAM')
  assert.equal(captured.messages.length, live.length, 'the message count never changes')

  const call = captured.messages[1].content[0]
  assert.equal(call.type, 'tool-call')
  assert.equal(call.id, 'c1', 'the tool_result pairing is the call id')
  assert.equal(call.name, 'run_code', 'the tool name is replayed')
  assert.equal(typeof call.arguments, 'string', 'arguments is still a JSON string on the wire')
  assert.match(JSON.parse(call.arguments)._swept, /\[参数已折叠\] run_code · 3\.0 KB · 跑一遍测试/)

  const result = captured.messages[2]
  assert.equal(result.toolCallId, 'c1', 'the result still points at its call')
  assert.match(result.content[0].text, /\[已完成\] 把测试跑完/)
  assert.equal(live[1].content[0].arguments.length > 100, true, 'the input array was not mutated')

  const lines = readJsonl(logFileFor(dir, 'log-s'))
  const dispatch = lines.filter((line) => line.kind === 'dispatch').pop()
  assert.ok(dispatch, 'a dispatch line exists')
  assert.equal(dispatch.args, 1, 'the program-body channel is reported on its own')
  assert.ok(dispatch.argsBytes > 2000, 'and its bytes: ' + dispatch.argsBytes)
  assert.ok(dispatch.saveBytes > 4000, 'results AND body were both released')

  // The originals are on disk: the same receipt locator holds them.
  const path = receipt.match(/；原文：(.+?)）$/)[1]
  const spilled = JSON.parse(readFileSync(path, 'utf8'))
  assert.ok(Array.isArray(spilled.calls) && spilled.calls.length === 1, 'the program body was spilled')
  assert.equal(spilled.calls[0].callId, 'c1')
  assert.match(spilled.calls[0].arguments, /跑一遍测试/)
})

test('0.2.7 i: observe mode reports the program body but changes no request', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'observe', keepRecentImages: 0, keepRecentResults: 0 })
  const live = argsMessages()
  await host.tools.get('fold_step').execute(
    { summary: '只统计' },
    { agent: { id: 's-obs-args', session: { id: 's-obs-args', deriveMessages: () => live } } },
  )
  let adapterCalls = 0
  const returned = host.streamListener().call(
    { adapterStream: () => { adapterCalls += 1; return 'STREAM' } },
    { sessionId: 's-obs-args', messages: live },
    () => 'NEXT',
  )
  assert.equal(returned, 'NEXT', 'observe passes the request through untouched')
  assert.equal(adapterCalls, 0)
  const observed = readJsonl(logFileFor(dir, 'log-s')).find((line) => line.kind === 'observe')
  assert.ok(observed, 'observe statistics were logged')
  assert.equal(observed.args, 1, 'the channel is measured, not applied')
})

test('0.2.7 j: foldToolArgs:false keeps every body, and the request is not rewritten for it alone', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, foldToolArgs: false })
  const live = argsMessages()
  await host.tools.get('fold_step').execute(
    { summary: '不折参数' },
    { agent: { id: 's-off', session: { id: 's-off', deriveMessages: () => live } } },
  )
  let captured = null
  host.streamListener().call(
    { adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: 's-off', messages: live },
    () => 'NEXT',
  )
  const call = captured.messages[1].content[0]
  assert.match(String(call.arguments), /x{100}/, 'the body is still there')
  const dispatch = readJsonl(logFileFor(dir, 'log-s')).filter((line) => line.kind === 'dispatch').pop()
  assert.equal(dispatch.args, 0)
})

test('0.3.3 P0-1: withoutOwnReceipts drops a warning-prefixed fold_step receipt', () => {
  const rt = createRuntime({ logger: { warn() {} } }, { logDir: newDir(), spill: false })
  const list = [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'f1', name: 'fold_step', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'f1', content: '⚠️ 已完成：测试（本项 1 条结果）' },
  ]
  assert.equal(rt.withoutOwnReceipts(list).messages.length, 1, 'only the assistant call remains')
  const ordinary = [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'run_code', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c1', content: '已完成：真实输出（2000 B）' },
  ]
  assert.equal(rt.withoutOwnReceipts(ordinary).messages.length, 2, 'ordinary output is not filtered by text')
})

test('0.3.5: legacy finish_task receipts are still filtered after the rename', () => {
  const rt = createRuntime({ logger: { warn() {} } }, { logDir: newDir(), spill: false })
  const legacy = [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'old1', name: 'finish_task', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'old1', content: '已完成：旧会话的回执（本项 1 条结果）' },
  ]
  assert.equal(rt.withoutOwnReceipts(legacy).messages.length, 1, 'the pre-rename receipt is dropped')
})

test('0.3.3 P0-1: a warning-prefixed receipt is not pending work on the next call', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'observe', keepRecentImages: 0, keepRecentResults: 0 })
  const list = messages()
  const exec = { agent: { id: 's-warn', session: { id: 's-warn', deriveMessages: () => list } } }
  const first = await host.tools.get('fold_step').execute('第一项', exec)
  assert.match(first, /^⚠️ /)
  list.push({
    id: 'a-warn', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
    content: [{ type: 'tool-call', id: 'c-warn', name: 'fold_step', arguments: {} }],
  })
  list.push({
    id: 'r-warn', role: 'tool', toolCallId: 'c-warn', isError: false, source: { kind: 'tool', callId: 'c-warn' },
    content: [textBlock(first)],
  })
  const query = await host.tools.get('fold_step').execute({}, exec)
  assert.doesNotMatch(query, /本项已有 1 条结果/)
  assert.match(query, /这一项还没有工具结果，或者都已收尾/)
})

test('0.3.3 P0-3: includePrevious does not count results after the latest user message', async () => {
  const host = mount({ logDir: newDir(), mode: 'observe', keepRecentImages: 0, keepRecentResults: 0 })
  const user = (id, value) => ({ id, role: 'user', source: { kind: 'user' }, content: [textBlock(value)] })
  const call = (id) => ({
    id: 'a-' + id, role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
    content: [{ type: 'tool-call', id: 'c' + id, name: 'run_code', arguments: {} }],
  })
  const result = (id) => ({
    id: 'r-' + id, role: 'tool', toolCallId: 'c' + id, isError: false, source: { kind: 'tool', callId: 'c' + id },
    content: [textBlock('x'.repeat(1000))],
  })
  const list = [user('u1', 'first'), call('1'), result('1'), user('u2', 'second'), call('2'), result('2'), call('3'), result('3')]
  const first = await finish(host, 's-inc', list, { summary: 'item1' })
  assert.match(first, /已完成：item1/)
  list.push(call('4'), result('4'))
  const second = await finish(host, 's-inc', list, { summary: 'item2', includePrevious: true })
  assert.match(second, /已完成：item2/)
  assert.doesNotMatch(second, /在此前用户消息之前/)
})

test('0.3.3 P0-3: includePrevious counts results before the latest user message once', async () => {
  const host = mount({ logDir: newDir(), mode: 'observe', keepRecentImages: 0, keepRecentResults: 0 })
  const user = (id, value) => ({ id, role: 'user', source: { kind: 'user' }, content: [textBlock(value)] })
  const call = (id) => ({
    id: 'a-' + id, role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
    content: [{ type: 'tool-call', id: 'c' + id, name: 'run_code', arguments: {} }],
  })
  const result = (id) => ({
    id: 'r-' + id, role: 'tool', toolCallId: 'c' + id, isError: false, source: { kind: 'tool', callId: 'c' + id },
    content: [textBlock('x'.repeat(1000))],
  })
  const list = [user('u1', 'first'), call('1'), result('1'), user('u2', 'second'), call('2'), result('2')]
  const first = await finish(host, 's-inc2', list, { summary: 'first topic' })
  assert.match(first, /已完成：first topic/)
  list.push(call('3'), result('3'), user('u3', 'third'), call('4'), result('4'))
  const second = await finish(host, 's-inc2', list, { summary: 'second topic', includePrevious: true })
  assert.match(second, /已完成：second topic/)
  assert.match(second, /其中 1 条在此前用户消息之前/)
  assert.doesNotMatch(second, /其中 2 条在此前用户消息之前/)
})

test('0.3.3 P0-5: one fold_step remembers its receipt exactly once', async () => {
  const dir = newDir()
  const tools = new Map()
  const ctx = {
    logger: { warn() {} },
    inject(deps, callback) {
      const scope = {}
      if (deps.includes('tools')) scope.tools = { register: (definition) => tools.set(definition.name, definition) }
      callback(scope)
    },
  }
  const rt = createRuntime(ctx, { logDir: dir, mode: 'observe', keepRecentImages: 0, keepRecentResults: 0, spill: false })
  registerFinishTask(ctx, rt)
  const list = messages()
  const reply = await tools.get('fold_step').execute({ summary: 'one' }, {
    agent: { session: { id: 's-one', deriveMessages: () => list } },
  })
  assert.match(reply, /已完成：one/)
  assert.equal(rt.pendingReceipts.get('s-one')?.length ?? 0, 1, 'the receipt ring holds one copy')
})

test('0.3.3 P0-6: unsafe session ids get distinct paths while safe ids keep the old ones', () => {
  const dir = newDir()
  const rt = createRuntime({ logger: { warn() {} } }, { logDir: dir, spill: false })
  assert.notEqual(rt.spillDir('session/a'), rt.spillDir('session?a'))
  assert.notEqual(rt.reasoningStatePath('session/a'), rt.reasoningStatePath('session?a'))
  assert.notEqual(rt.spillDir('x'.repeat(80) + 'a'), rt.spillDir('x'.repeat(80) + 'b'))
  assert.equal(rt.spillDir('abc-123'), join(dir, 'spill', 'abc-123'))
  assert.equal(rt.reasoningStatePath('abc-123'), join(dir, 'reasoning-abc-123.json'))
})

const runCodeMessages = (description, callId = 'c1', name = 'run_code', args) => [
  { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('go')] },
  {
    id: 'a-1',
    role: 'assistant',
    source: { kind: 'model', provider: 'fake', model: 'm' },
    content: [{
      type: 'tool-call',
      id: callId,
      name,
      arguments: args ?? { description },
    }],
  },
  {
    id: 'r-1',
    role: 'tool',
    toolCallId: callId,
    isError: false,
    source: { kind: 'tool', callId },
    content: [textBlock('done'), image(180000)],
  },
]

test('0.3.4 phase 2: fold_step schema exposes auto and keeps the query semantics', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'observe', keepRecentImages: 0, keepRecentResults: 0 })
  const definition = host.tools.get('fold_step')
  assert.equal(definition.parameters.properties.auto.type, 'boolean')
  assert.equal(definition.parameters.additionalProperties, false)
  assert.match(definition.description, /auto: true/)
  const applyDefinition = mount({ logDir: newDir(), mode: 'apply' }).tools.get('fold_step')
  assert.match(applyDefinition.description, /auto: true/)

  const list = messages()
  const exec = { agent: { id: 's-auto-q', session: { id: 's-auto-q', deriveMessages: () => list } } }
  const empty = await host.tools.get('fold_step').execute({}, exec)
  assert.match(empty, /待清/)
  const off = await host.tools.get('fold_step').execute({ auto: false }, exec)
  assert.match(off, /待清/)
  assert.equal(readdirSync(dir).filter((name) => name.startsWith('marks-')).length, 0,
    'a query and auto:false write no mark')
})

test('0.3.4 phase 2: auto uses the newest claimed run_code description in mark, spill and history', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  const list = runCodeMessages('  跑通  登录\n测试  ')
  const sid = 's-auto-desc'
  const exec = { agent: { id: sid, session: { id: sid, deriveMessages: () => list } } }
  const receipt = await host.tools.get('fold_step').execute({ auto: true }, exec)
  assert.match(receipt, /^已完成：跑通 登录 测试/, 'the receipt carries the compressed description')
  const match = receipt.match(/；原文：(.+?)）$/)
  assert.ok(match, 'the receipt still carries the spill locator: ' + receipt)
  const spilled = JSON.parse(readFileSync(match[1], 'utf8'))
  assert.equal(spilled.summary, '跑通 登录 测试', 'the spill payload uses the same summary')
  const mark = readJsonl(marksFileFor(dir)).find((line) => line.sessionId === sid)
  assert.equal(mark.summary, '跑通 登录 测试')
  const markLog = readJsonl(logFileFor(dir, 'log-s-auto-desc')).find((line) => line.kind === 'mark')
  assert.equal(markLog.auto, true, 'the mark log records that the summary was automatic')

  let captured = null
  host.streamListener().call(
    { adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: sid, messages: list },
    () => 'NEXT',
  )
  assert.ok(captured, 'the next request is rewritten')
  assert.match(JSON.stringify(captured.messages), /\[已完成\] 跑通 登录 测试/,
    'the folded history marker uses the same automatic summary')
})

test('0.3.4 phase 2: auto picks the newest claimed call and falls back when it is not usable', async () => {
  const host = mount({ logDir: newDir(), mode: 'observe', keepRecentImages: 0, keepRecentResults: 0 })
  const run = (sid, list) => host.tools.get('fold_step').execute({ auto: true }, {
    agent: { id: sid, session: { id: sid, deriveMessages: () => list } },
  })
  const twoCalls = [
    { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('go')] },
    { id: 'a-1', role: 'assistant', source: { kind: 'model', provider: 'f', model: 'm' }, content: [{ type: 'tool-call', id: 'c1', name: 'run_code', arguments: { description: '第一步' } }] },
    { id: 'r-1', role: 'tool', toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' }, content: [textBlock('one')] },
    { id: 'a-2', role: 'assistant', source: { kind: 'model', provider: 'f', model: 'm' }, content: [{ type: 'tool-call', id: 'c2', name: 'run_code', arguments: { description: '第二步' } }] },
    { id: 'r-2', role: 'tool', toolCallId: 'c2', source: { kind: 'tool', callId: 'c2' }, content: [textBlock('two')] },
  ]
  const newest = await run('s-auto-multi', twoCalls)
  assert.match(newest, /^已完成：第二步/)

  const newestNotRunCode = [
    ...runCodeMessages('旧描述', 'c1'),
    { id: 'a-2', role: 'assistant', source: { kind: 'model', provider: 'f', model: 'm' }, content: [{ type: 'tool-call', id: 'c2', name: 'read_image', arguments: { description: '不是 run_code' } }] },
    { id: 'r-2', role: 'tool', toolCallId: 'c2', source: { kind: 'tool', callId: 'c2' }, content: [textBlock('image info')] },
  ]
  const fallback = await run('s-auto-other', newestNotRunCode)
  assert.match(fallback, /^已完成：自动收尾（2 条结果）/)

  const emptyDescription = runCodeMessages('旧描述', 'c1').concat([
    { id: 'a-2', role: 'assistant', source: { kind: 'model', provider: 'f', model: 'm' }, content: [{ type: 'tool-call', id: 'c2', name: 'run_code', arguments: { description: '   ' } }] },
    { id: 'r-2', role: 'tool', toolCallId: 'c2', source: { kind: 'tool', callId: 'c2' }, content: [textBlock('blank')] },
  ])
  const empty = await run('s-auto-blank', emptyDescription)
  assert.match(empty, /^已完成：自动收尾（2 条结果）/)
})

test('0.3.4 phase 2: auto clamps a long emoji description without a lone surrogate', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'observe', keepRecentImages: 0, keepRecentResults: 0 })
  const list = runCodeMessages('😀'.repeat(200) + 'x')
  const sid = 's-auto-emoji'
  const reply = await host.tools.get('fold_step').execute({ auto: true }, {
    agent: { id: sid, session: { id: sid, deriveMessages: () => list } },
  })
  assert.match(reply, /^已完成：😀/)
  const mark = readJsonl(marksFileFor(dir)).find((line) => line.sessionId === sid)
  assert.ok(mark.summary.length <= 300, 'clamped to SUMMARY_CODE_UNITS')
  assert.equal(hasLoneSurrogate(mark.summary), false, 'no lone surrogate')
})

test('0.3.4 phase 2: an explicit summary, text or string argument wins over auto', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'observe', keepRecentImages: 0, keepRecentResults: 0 })
  const list = runCodeMessages('自动描述')
  const sid = 's-auto-explicit'
  const exec = { agent: { id: sid, session: { id: sid, deriveMessages: () => list } } }
  const tool = host.tools.get('fold_step')
  const first = await tool.execute({ auto: true, summary: '显式摘要' }, exec)
  assert.match(first, /^已完成：显式摘要/)
  const firstMark = readJsonl(marksFileFor(dir)).filter((line) => line.sessionId === sid).at(-1)
  assert.equal(firstMark.summary, '显式摘要')
  assert.equal(readJsonl(logFileFor(dir, 'log-s-auto-explicit')).filter((line) => line.kind === 'mark').at(-1).auto, undefined,
    'an explicit summary does not claim auto usage')

  const second = await tool.execute({ auto: true, text: '兼容摘要' }, exec)
  assert.match(second, /参数用了 text/)
  assert.match(second, /请在 run_code 内调用 tools\.fold_step\(\{ summary: "…" \}\)/, 'text-field warning teaches the actual path and field')
  assert.match(second, /已完成：兼容摘要/)
  const third = await tool.execute('字符串摘要', exec)
  assert.match(third, /参数是字符串/)
  assert.match(third, /已完成：字符串摘要/)
})

test('0.3.4 phase 2: auto combines with keep and includePrevious without losing the summary', async () => {
  const host = mount({ logDir: newDir(), mode: 'observe', keepRecentImages: 0, keepRecentResults: 0 })
  const sid = 's-auto-combo'
  const list = runCodeMessages('组合步骤')
  const exec = { agent: { id: sid, session: { id: sid, deriveMessages: () => list } } }
  const tool = host.tools.get('fold_step')
  const kept = await tool.execute({ auto: true, keep: true }, exec)
  assert.match(kept, /^已完成：组合步骤/)
  assert.match(kept, /keep:true/)
  list.push({
    id: 'a-2', role: 'assistant', source: { kind: 'model', provider: 'f', model: 'm' },
    content: [{ type: 'tool-call', id: 'c2', name: 'run_code', arguments: { description: '下一步' } }],
  })
  list.push({
    id: 'r-2', role: 'tool', toolCallId: 'c2', source: { kind: 'tool', callId: 'c2' },
    content: [textBlock('more')],
  })
  const crossed = await tool.execute({ auto: true, includePrevious: true }, exec)
  assert.match(crossed, /^已完成：下一步/)
  assert.match(crossed, /本项 1 条结果/)
})

test('0.3.4 phase 2: an auto receipt is discounted and never becomes pending work', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply' })
  const list = runCodeMessages('自动收尾的步骤')
  const sid = 's-auto-receipt'
  const exec = { agent: { id: sid, session: { id: sid, deriveMessages: () => list } } }
  const receipt = await host.tools.get('fold_step').execute({ auto: true }, exec)
  assert.match(receipt, /^已完成：自动收尾的步骤/)
  const noMore = await host.tools.get('fold_step').execute({ auto: true }, exec)
  assert.match(noMore, /^已完成：自动收尾（本项没有新的工具结果）/)
  list.push({
    id: 'a-2', role: 'assistant', source: { kind: 'model', provider: 'f', model: 'm' },
    content: [{ type: 'tool-call', id: 'c2', name: 'fold_step', arguments: { auto: true } }],
  })
  list.push({
    id: 'r-2', role: 'tool', toolCallId: 'c2', isError: false, source: { kind: 'tool', callId: 'c2' },
    content: [textBlock(receipt)],
  })
  const query = await host.tools.get('fold_step').execute({}, exec)
  assert.doesNotMatch(query, /本项已有 1 条结果/)
  assert.match(query, /这一项还没有工具结果，或者都已收尾/)
})

test('0.3.4 phase 2: auto on a lost boundary recovers at the topic floor', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  const sid = 's-auto-lost'
  const list = runCodeMessages('旧项')
  const exec = { agent: { id: sid, session: { id: sid, deriveMessages: () => list } } }
  await host.tools.get('fold_step').execute({ summary: '压缩前' }, exec)
  const rebuilt = runCodeMessages('新描述', 'c9')
  const reply = await host.tools.get('fold_step').execute({ auto: true }, {
    agent: { id: sid, session: { id: sid, deriveMessages: () => rebuilt } },
  })
  assert.match(reply, /^已完成：新描述/, 'auto reads the description of the newly claimed call')
  const mark = readJsonl(marksFileFor(dir)).filter((line) => line.sessionId === sid).at(-1)
  assert.equal(mark.summary, '新描述')
  assert.deepEqual(mark.resultKeys, ['c9'], 'the first fold claims the recovered window')
  const markLog = readJsonl(logFileFor(dir, 'log-s-auto-lost')).filter((line) => line.kind === 'mark').at(-1)
  assert.equal(markLog.boundaryLost, true)
  assert.equal(markLog.results, 1)
  assert.equal(markLog.auto, true)

  let captured = null
  const returned = host.streamListener().call(
    { adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: sid, messages: rebuilt },
    () => 'NEXT',
  )
  assert.equal(returned, 'STREAM')
  assert.match(JSON.stringify(captured.messages), /\[已完成\] 新描述/, 'the very next request sweeps the claimed result')
})

// --- 0.3.7: no escalating nudge pressure; geometric repeat cadence; partial claims -------------
test('0.3.7: the tail hint does not repeat every request and never prints 已催 counts', () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, remindMinResults: 1, remindMinBytes: 2048 })
  const list = messages()
  const captured = []
  for (let turn = 0; turn < 8; turn += 1) {
    host.streamListener().call(
      { adapterStream: (options) => { captured.push(options); return 'STREAM' } },
      { sessionId: 's-backoff', messages: list },
      () => 'NEXT',
    )
  }
  // emitted at streak 1, 3 and 7 only
  assert.equal(hintsIn(dir).length, 3, 'hint cadence is 1/3/7, not every request')
  const hinted = captured.filter((options) => options.messages.some((m) => m.role === 'tool' && m.content.some((b) => b.type === 'text' && b.text.includes('[dsh-task-sweep]'))))
  assert.equal(hinted.length, 3)
  for (const [index, options] of hinted.entries()) {
    const text = JSON.stringify(options.messages)
    if (index === 0) {
      assert.ok(text.includes('检查点：'), '0.3.12: the first hint stays the neutral checkpoint')
      assert.ok(text.includes('原文不再需要就在 run_code 调 tools.fold_step('))
      assert.ok(!/(?<!tools\.)fold_step/.test(text), '0.3.13: emitted checkpoint never teaches a bare call')
    } else {
      assert.ok(text.includes('催办：'), '0.3.12: an ignored checkpoint repeats as the follow-up at streak 3 and 7')
      assert.ok(text.includes('现在就做折叠判断'))
      assert.ok(text.includes('在 run_code 调 tools.fold_step({summary:') && text.includes('tools.fold_step({auto:true})'))
      assert.ok(!/(?<!tools\.)fold_step/.test(text), '0.3.13: emitted follow-up never teaches a bare call')
      assert.ok(text.includes('snoozeTurns:N'))
    }
    assert.ok(!text.includes('待折 '), 'the fixed wording carries no status count')
    assert.ok(!text.includes('已催'), 'no escalating count pressure')
    assert.ok(!text.includes('仅提示'))
    assert.ok(!text.includes('请现在收尾'))
  }
  assert.deepEqual(hintsIn(dir).map((line) => line.streak), [1, 3, 7])
  assert.deepEqual(hintsIn(dir).map((line) => line.hintKind), ['checkpoint', 'followup', 'followup'])
})

test('0.3.7: keepRecent:N claims older results and leaves the newest N for a later fold', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  const tool = host.tools.get('fold_step')
  const list = [
    { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [textBlock('go')] },
    { id: 'a-1', role: 'assistant', source: { kind: 'model', provider: 'f', model: 'm' }, content: [{ type: 'tool-call', id: 'c1', name: 'run_code', arguments: {} }] },
    { id: 'r-1', role: 'tool', toolCallId: 'c1', isError: false, source: { kind: 'tool', callId: 'c1' }, content: [textBlock('a'.repeat(2000))] },
    { id: 'a-2', role: 'assistant', source: { kind: 'model', provider: 'f', model: 'm' }, content: [{ type: 'tool-call', id: 'c2', name: 'run_code', arguments: {} }] },
    { id: 'r-2', role: 'tool', toolCallId: 'c2', isError: false, source: { kind: 'tool', callId: 'c2' }, content: [textBlock('b'.repeat(2000))] },
    { id: 'a-3', role: 'assistant', source: { kind: 'model', provider: 'f', model: 'm' }, content: [{ type: 'tool-call', id: 'c3', name: 'run_code', arguments: {} }] },
    { id: 'r-3', role: 'tool', toolCallId: 'c3', isError: false, source: { kind: 'tool', callId: 'c3' }, content: [textBlock('c'.repeat(2000))] },
  ]
  const sid = 's-partial'
  const exec = { agent: { id: sid, session: { id: sid, deriveMessages: () => list } } }
  const reply = await tool.execute({ summary: '前两步完成', keepRecent: 1 }, exec)
  assert.match(reply, /本项 2 条结果/)
  assert.match(reply, /最新 1 条结果/)
  const marks = readJsonl(marksFileFor(dir)).filter((line) => line.sessionId === sid)
  assert.equal(marks.length, 1)
  assert.deepEqual(marks[0].resultKeys, ['c1', 'c2'])
  assert.equal(marks[0].lastCallId, 'c2', 'boundary sits at the last CLAIMED result')
  assert.equal(marks[0].keptRecent, 1)

  // The next request folds c1/c2 and leaves c3 visible; the newest result is not swept early.
  let captured = null
  host.streamListener().call(
    { adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: sid, messages: list },
    () => 'NEXT',
  )
  const results = captured.messages.filter((m) => m.role === 'tool')
  assert.match(JSON.stringify(results[0].content), /已完成/)
  assert.match(JSON.stringify(results[1].content), /已完成/)
  assert.ok(results[2].content.some((b) => b.type === 'text' && b.text.startsWith('c'.repeat(50))), 'newest result stays raw')

  // A later fold claims the kept result.
  const second = await tool.execute({ summary: '第三步完成' }, exec)
  assert.match(second, /本项 1 条结果/)
  const allMarks = readJsonl(marksFileFor(dir)).filter((line) => line.sessionId === sid)
  assert.equal(allMarks.length, 2)
  assert.deepEqual(allMarks[1].resultKeys, ['c3'])
})

test('0.3.11: the static section folds spent results at once, never for a reminder, never hoarding', () => {
  const host = mount({ logDir: newDir(), mode: 'apply' })
  const text = host.section().text
  const desc = host.tools.get('fold_step').description
  assert.match(text, /pending checkpoint line/i)
  assert.match(text, /decision point, not a command/i)
  assert.match(text, /never fold early just to silence it/i)
  assert.match(text, /do not hoard spent results until the end/i)
  assert.match(text, /Fold as soon as the original is spent/i)
  assert.match(text, /No stage, verification, or reminder has to come first/i)
  assert.match(desc, /^In run_code, await tools\.fold_step\(/, '0.3.13 description teaches the bound call first')
  assert.match(desc, /Fold a spent result at once/)
  assert.match(desc, /no stage, verification or reminder first/)
  assert.match(desc, /never fold just to silence a checkpoint/)
  assert.match(desc, /Keep the original if you will still edit, quote or verify it/)
  assert.ok(!/Call it at each REAL milestone|ONE ITEM = ONE VERIFIED STEP|not a read|merely because you finished reading|Do not fold a lone read/i.test(text + '\n' + desc),
    'the stage-gated / read-forbidding wording is gone from both')
  assert.match(text, /pass keepRecent:N/)
  assert.match(text, /exact paths, numbers and test results|paths and line ranges, seq\/step\/call ids, counts, test results/)
  assert.match(host.tools.get('fold_step').parameters.properties.keepRecent.description, /newest N results/)
  assert.match(host.tools.get('fold_step').parameters.properties.keepRecent.description, /later tools\.fold_step call in run_code claims them/, 'parameter help also names the real path')
  assert.ok(!/已催/.test(text) && !/已催/.test(desc))
  // 0.3.11 compression budget: section 4181 -> <= 2100 chars; description ~1536 -> <= 1000 chars.
  assert.ok(text.length <= 2100 && Buffer.byteLength(text) <= 2100, '0.3.13 section stays within the 0.3.11 budget: ' + text.length + ' chars / ' + Buffer.byteLength(text) + ' B')
  assert.ok(desc.length <= 1000, 'fold_step description compressed to <= 1000 chars (0.3.10 ~1536), got ' + desc.length)
})

test('0.3.9: a lost boundary recovers in ONE fold and the next request sweeps only that topic', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0 })
  const sid = 's-lost-recover'
  const tool = host.tools.get('fold_step')
  const call = (id) => ({
    id: 'a-' + id, role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
    content: [{ type: 'tool-call', id, name: 'run_code', arguments: { description: id } }],
  })
  const result = (id, text, withImage = false) => ({
    id: 'r-' + id, role: 'tool', toolCallId: id, isError: false, source: { kind: 'tool', callId: id },
    content: withImage ? [textBlock(text), image(180000)] : [textBlock(text)],
  })
  const before = runCodeMessages('压缩前旧项')
  await tool.execute({ summary: '压缩前旧项' }, {
    agent: { id: sid, session: { id: sid, deriveMessages: () => before } },
  })
  const restored = [
    { id: 'u-old', role: 'user', source: { kind: 'user' }, content: [textBlock('旧主题')] },
    call('c-old'), result('c-old', 'OLD-TOPIC: ' + 'o'.repeat(3000)),
    { id: 'u-new', role: 'user', source: { kind: 'user' }, content: [textBlock('新主题')] },
    call('c9'), result('c9', 'AGENT-LIST: ' + 'a'.repeat(3000), true),
    call('c10'), result('c10', 'ROUTE-CHECK: ' + 'r'.repeat(3000)),
    { id: 'u-context', role: 'user', source: { kind: 'runtime-context', form: 'snapshot', sections: [] },
      content: [textBlock('Current working directory: E:\\dsh')] },
  ]
  const exec = { agent: { id: sid, session: { id: sid, deriveMessages: () => restored } } }
  const peek = await tool.execute({}, exec)
  assert.match(peek, /待清：2 条结果/)
  assert.doesNotMatch(peek, /只重置边界|边界已随历史重建消失/)

  // includePrevious is deliberately on: a lost anchor cannot license crossing an older topic.
  const reply = await tool.execute({ summary: '恢复项', includePrevious: true }, exec)
  assert.match(reply, /^已完成：恢复项/)
  assert.match(reply, /本项 2 条结果/)
  assert.doesNotMatch(reply, /边界已随历史重建消失|只重置边界/)
  const marks = readJsonl(marksFileFor(dir)).filter((line) => line.sessionId === sid)
  assert.equal(marks.length, 2)
  const mark = marks.at(-1)
  assert.deepEqual(mark.resultKeys, ['c9', 'c10'], 'the first fold claims the recovered window for real')
  assert.equal(mark.lastCallId, 'c10')
  const markLog = readJsonl(logFileFor(dir, 'log-' + sid)).filter((line) => line.kind === 'mark').at(-1)
  assert.equal(markLog.boundaryLost, true, 'the loss stays observable')
  assert.equal(markLog.results, 2)

  let captured = null
  const returned = host.streamListener().call(
    { adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: sid, messages: restored },
    () => 'NEXT',
  )
  assert.equal(returned, 'STREAM', 'the next request is dispatched after the sweep')
  const out = captured.messages
  const outJson = JSON.stringify(out)
  assert.match(outJson, /\[已完成\] 恢复项/)
  assert.ok(!outJson.includes('AGENT-LIST: '), 'c9 original is swept')
  assert.ok(!outJson.includes('ROUTE-CHECK: '), 'c10 original is swept')
  assert.equal(JSON.stringify(out[2].content), JSON.stringify(restored[2].content),
    'the older topic result is untouched')
  assert.ok(outJson.includes('OLD-TOPIC: '), 'the older topic stays visible')
  assert.equal(out.at(-1), restored.at(-1), 'the runtime-context snapshot keeps its identity')
  const sweep = readJsonl(logFileFor(dir, 'log-' + sid)).filter((line) => line.kind === 'sweep').at(-1)
  assert.equal(sweep.results, 2)
  assert.equal(sweep.markAt, mark.at)
})

// --- 0.3.10: measurable hint→mark conversion + fixed checkpoint text -----------------------------
test('0.3.10: audit hint lines carry the wording hash and version, and the report counts the conversion', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, remindMinResults: 1, remindMinBytes: 2048 })
  const list = messages()
  const send = () => host.streamListener().call({ adapterStream: () => 'STREAM' }, { sessionId: 's-conv', messages: list }, () => 'NEXT')
  send()
  await host.tools.get('fold_step').execute({ summary: 'tested item' }, {
    agent: { id: 's-conv', session: { id: 's-conv', deriveMessages: () => list } },
  })
  send()
  const log = logFileFor(dir, 'log-s-conv')
  const hints = readJsonl(log).filter((line) => line.kind === 'hint')
  assert.equal(hints.length, 1, 'one checkpoint, one audit line')
  assert.match(hints[0].hintHash, /^[0-9a-f]{12}$/, 'a wording fingerprint, not an id of the request')
  assert.equal(hints[0].version, VERSION)
  assert.equal(hints[0].results, 1, 'the counts are still in the log for analysis')
  assert.equal(hints[0].bytes, list[2].content[0].text.length + 180000)
  const reportText = await host.tools.get('sweep_report').execute({}, { agent: { id: 's-conv', session: { id: 's-conv' } } })
  assert.match(reportText, /## 提醒转化/)
  assert.match(reportText, /已发 1 条 hint → 3 个请求内出现 mark 的 1 条（100\.0%）/)
  const reportJson = JSON.parse(await host.tools.get('sweep_report').execute({ json: true }, { agent: { id: 's-conv', session: { id: 's-conv' } } }))
  assert.equal(reportJson.conversion.total, 1)
  assert.equal(reportJson.conversion.converted, 1)
  assert.equal(reportJson.conversion.items[0].hintHash, hints[0].hintHash, 'the report hands out the wording hash to group by')
  assert.equal(reportJson.conversion.items[0].streak, hints[0].streak)
  assert.equal(hints[0].hintKind, 'checkpoint', '0.3.12: the first sight is labelled as the neutral checkpoint')
  assert.equal(reportJson.conversion.items[0].hintKind, 'checkpoint', 'the report passes the tier through for per-tier comparison')
  assert.equal(hints[0].version, VERSION)
})

test('0.3.12: checkpoint at streak 1, fixed follow-up at streak 3; a mark resets to the checkpoint', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, remindMinResults: 1, remindMinBytes: 2048 })
  const list = messages()
  const runtime = { adapterStream: () => 'STREAM' }
  const send = () => host.streamListener().call(runtime, { sessionId: 's-stable', messages: list }, () => 'NEXT')
  send()
  // More work arrives with a new pending size: the very next streak-1-slot is not due yet, but
  // the text the gate would emit must be the same fixed checkpoint once it is.
  list.push(
    { id: 'a-more', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
      content: [{ type: 'tool-call', id: 'c-more', name: 'run_code', arguments: {} }] },
    { id: 'r-more', role: 'tool', toolCallId: 'c-more', isError: false, source: { kind: 'tool', callId: 'c-more' },
      content: [textBlock('more output '.repeat(1000))] },
  )
  const before = JSON.stringify(list)
  let captured = null
  const returned = host.streamListener().call({ adapterStream: (o) => { captured = o; return 'STREAM' } },
    { sessionId: 's-stable', messages: list }, () => 'NEXT')
  assert.equal(returned, 'NEXT', 'the second request is silent: next() handles it')
  assert.equal(JSON.stringify(list), before, 'incoming messages are never mutated')
  const hints = hintsIn(dir).filter((line) => line.hintHash)
  assert.equal(hints.length, 1, 'still in backoff after the first checkpoint')
  assert.equal(hints[0].hintKind, 'checkpoint')
  assert.equal(hints[0].version, VERSION)
  assert.equal(captured, null, 'no adapter dispatch: nothing to send')
  host.streamListener().call({ adapterStream: (o) => { captured = o; return 'STREAM' } },
    { sessionId: 's-stable', messages: list }, () => 'NEXT')
  const tail = captured.messages.filter((m) => m.role === 'tool').at(-1).content.at(-1).text
  assert.equal(tail, FOLLOWUP_HINT, '0.3.12: the ignored checkpoint at streak 3 gets the fixed follow-up, though the pending size changed')
  const all = hintsIn(dir).filter((line) => line.hintHash)
  assert.equal(all.length, 2)
  assert.equal(all[0].hintKind, 'checkpoint')
  assert.equal(all[1].hintKind, 'followup')
  assert.deepEqual([all[0].streak, all[1].streak], [1, 3], 'the cadence is unchanged: 1 then 3')
  assert.notEqual(all[0].hintHash, all[1].hintHash, 'checkpoint and follow-up are different wordings')
  assert.equal(all[1].version, VERSION)
  assert.equal(hintsIn(dir).filter((line) => line.kind === 'hint').length, 2, 'not a single hint in between')
  assert.notEqual(all[1].results, all[0].results, 'but the audit log still records that the counts changed')
  // A mark resets the streak: the next request is due again (streak 1), not still in backoff.
  await host.tools.get('fold_step').execute({ summary: 'first item done' }, {
    agent: { id: 's-stable', session: { id: 's-stable', deriveMessages: () => list } },
  })
  list.push(
    { id: 'a-after', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' },
      content: [{ type: 'tool-call', id: 'c-after', name: 'run_code', arguments: {} }] },
    { id: 'r-after', role: 'tool', toolCallId: 'c-after', isError: false, source: { kind: 'tool', callId: 'c-after' },
      content: [textBlock('after the mark '.repeat(500))] },
  )
  host.streamListener().call({ adapterStream: () => 'STREAM' }, { sessionId: 's-stable', messages: list }, () => 'NEXT')
  const afterMark = hintsIn(dir).filter((line) => line.hintHash)
  assert.equal(afterMark.length, 3, 'after a mark the reminder restarts at streak 1')
  assert.equal(afterMark.at(-1).streak, 1)
  assert.equal(afterMark.at(-1).hintHash, afterMark[0].hintHash, 'the text is the same fixed checkpoint')
  assert.equal(afterMark.at(-1).hintKind, 'checkpoint')
  const reportJson = JSON.parse(await host.tools.get('sweep_report').execute({ json: true }, { agent: { id: 's-stable', session: { id: 's-stable' } } }))
  assert.deepEqual(reportJson.conversion.items.map((item) => item.hintKind), ['checkpoint', 'followup', 'checkpoint'])
  assert.deepEqual(reportJson.conversion.items.map((item) => item.version), [VERSION, VERSION, VERSION])
  assert.notEqual(reportJson.conversion.items[0].hintHash, reportJson.conversion.items[1].hintHash)
  const reportText = await host.tools.get('sweep_report').execute({}, { agent: { id: 's-stable', session: { id: 's-stable' } } })
  assert.match(reportText, /streak=1 \[checkpoint\] 待折/)
  assert.match(reportText, /streak=3 \[followup\] 待折/)
})
