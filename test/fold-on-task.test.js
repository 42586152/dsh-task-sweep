import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../lib/index.js'
import { Config } from '../lib/config.js'
import { confirmedBefore, taskSummaryFromRecords } from '../lib/features/fold-on-task.js'
import { SUMMARY_CODE_UNITS } from '../lib/meta.js'
import { hasLoneSurrogate } from '../lib/text.js'

const TASK_RECORD = 'plugin:dsh-deep-ptc-mode/task'
const textBlock = (text) => ({ type: 'text', text })
const newDir = () => mkdtempSync(join(tmpdir(), 'task-sweep-autotask-'))
const writer = Symbol.for('cosmokit.volatile.write')

function validated(overrides = {}) {
  const out = Config['~standard'].validate({
    logDir: newDir(), mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, ...overrides,
  })
  assert.equal(out.issues, undefined)
  return out.value
}

function mount(config = {}) {
  const hooks = []
  const tools = new Map()
  const prompts = []
  const warnings = []
  const ctx = {
    logger: { warn: (...args) => warnings.push(args.map(String).join(' ')) },
    on(eventName, listener) { hooks.push({ eventName, listener }); return () => {} },
    inject(deps, callback) {
      const scope = {}
      if (deps.includes('tools')) scope.tools = { register: (definition) => tools.set(definition.name, definition) }
      if (deps.includes('systemPrompt')) {
        scope.systemPrompt = {
          section: (definition) => { prompts.push(definition); return () => {} },
          context: (definition) => { prompts.push(definition); return () => {} },
        }
      }
      callback(scope)
    },
  }
  apply(ctx, { contextReminder: false, remindMinResults: 1000, ...config })
  return {
    hooks, tools, warnings,
    listeners: (name) => hooks.filter((row) => row.eventName === name).map((row) => row.listener),
    tool: (name) => tools.get(name),
    streamListener: () => hooks.find((row) => row.eventName === 'llm/stream')?.listener,
  }
}

function makeSession(id, messages, confirmed = true) {
  const events = []
  const session = {
    id, events, messages,
    get seq() { return events.length },
    eventAt: (seq) => events[seq],
    deriveMessages: () => session.messages,
  }
  if (confirmed) events.push({ type: TASK_RECORD, seq: 0, time: 1, ignorable: true, data: confirmRecord() })
  return session
}

const confirmRecord = () => ({ v: 1, op: 'confirm', items: [{ id: 'A1', section: 'acceptance', text: 'done' }], via: 'new' })

function appendRecord(session, data) {
  const event = { type: TASK_RECORD, seq: session.events.length, time: 1, ignorable: true, data }
  session.events.push(event)
  return event
}

const progressRecord = (...rows) => ({
  v: 1, op: 'progress', done: rows.map(([id, evidence]) => ({ id, evidence })),
})
const closeRecord = ({ status = 'done', title = '任务标题', summary = '全部验收通过', v = 1 } = {}) => ({
  v: 1, op: 'close', closed: { status, title, ...(summary === undefined ? {} : { summary }), v, at: '2026-12-18T12:00:00.000Z' },
})

const taskExec = (session, callId, action) => ({
  name: 'task', callId, arguments: { action }, agent: { id: 'a-' + session.id, session },
  signal: { aborted: false },
})

async function pre(host, exec) {
  return host.listeners('tools/pre-execute').reduce(
    (previous, listener) => previous.then(async () => {
      let downstreamCalled = false
      const chosen = await listener(exec, async () => { downstreamCalled = true; return { kind: 'allow' } })
      assert.equal(downstreamCalled, true, 'task automation is an observing hook and must reach next()')
      return chosen
    }),
    Promise.resolve(),
  )
}

async function result(host, exec, isError = false) {
  const value = { isError, content: [textBlock(isError ? 'Error: rejected' : 'ok')] }
  let out
  for (const listener of host.listeners('tools/result')) out = await listener(exec, value)
  return out
}

/** Simulate the real order: pre-execute watermark, task writes its records, success result. */
async function runTask(host, session, callId, action, records = [], isError = false) {
  const exec = taskExec(session, callId, action)
  await pre(host, exec)
  for (const data of records) appendRecord(session, data)
  await result(host, exec, isError)
  return exec
}

function datasetMessages() {
  return [
    { id: 'u1', role: 'user', source: { kind: 'user' }, content: [textBlock('请完成任务')] },
    { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' }, content: [
      { type: 'tool-call', id: 'c1', name: 'run_code', arguments: { code: 'console.log(1);'.repeat(100), description: '读取大表' } },
    ] },
    { id: 'r1', role: 'tool', toolCallId: 'c1', isError: false, source: { kind: 'tool', callId: 'c1' },
      content: [textBlock('OLD-RESULT-PAYLOAD '.repeat(300))] },
  ]
}

const markRecords = (dir) => {
  const name = readdirSync(dir).find((entry) => entry.startsWith('marks-') && entry.endsWith('.jsonl'))
  if (name === undefined) return []
  return readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}
const auditLines = (dir, sid, kind) => {
  const name = readdirSync(dir).find((entry) => entry.startsWith('log-' + sid + '-') && entry.endsWith('.jsonl'))
  if (name === undefined) return []
  return readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((line) => line.kind === kind)
}
const runStream = (host, session, messages) => {
  let captured = null
  host.streamListener().call(
    { adapterStream: (options) => { captured = options; return 'STREAM' } },
    { sessionId: session.id, messages },
    () => 'NEXT',
  )
  return captured
}

test('auto task fold: switch defaults off and an off host leaves action records alone', async () => {
  const cfg = validated({ remindMinResults: 1000 })
  assert.equal(cfg.foldOnTaskAction.get(), false)
  const dir = cfg.logDir
  const host = mount(cfg)
  const list = datasetMessages()
  const session = makeSession('s-autotask-off', list)
  await runTask(host, session, 't-off', 'progress', [progressRecord(['A1', '测试通过'])])
  assert.equal(markRecords(dir).length, 0, 'default-off must not create an automatic boundary')
  assert.equal(auditLines(dir, 's-autotask-off', 'auto-task').length, 0)
  assert.equal(runStream(host, session, list), null, 'no mark, no automatic rewrite or dispatch')
})

test('auto task fold: the runtime switch is a strict boolean opt-in', async () => {
  for (const value of ['true', 1, {}, 'false', null]) {
    const dir = newDir()
    const host = mount({ logDir: dir, mode: 'apply', foldOnTaskAction: value, remindMinResults: 1000 })
    const session = makeSession('s-autotask-strict-' + String(value), datasetMessages())
    await runTask(host, session, 't-strict', 'progress', [progressRecord(['A1', '严格布尔检查'])])
    assert.equal(markRecords(dir).length, 0, 'only the boolean true opts in, got ' + JSON.stringify(value))
  }
})

test('auto task fold: a live flip enables it without restart, and off stops new boundaries', async () => {
  const cfg = validated({ remindMinResults: 1000 })
  const dir = cfg.logDir
  const host = mount(cfg)
  const list = datasetMessages()
  const session = makeSession('s-autotask-live', list)
  await runTask(host, session, 't-live-1', 'progress', [progressRecord(['A1', '第一次验证'])])
  assert.equal(markRecords(dir).length, 0, 'still off at first action')
  cfg.foldOnTaskAction[writer](true)
  await runTask(host, session, 't-live-2', 'progress', [progressRecord(['A2', '第二次验证'])])
  assert.equal(markRecords(dir).length, 1, 'a live boolean enables the next action')
  cfg.foldOnTaskAction[writer](false)
  await runTask(host, session, 't-live-3', 'progress', [progressRecord(['A3', '第三次验证'])])
  assert.equal(markRecords(dir).length, 1, 'turning it off stops new automatic marks immediately')
})

test('auto task fold: successful progress creates a boundary sourced from evidence and folds before the next request', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, foldOnTaskAction: true, remindMinResults: 1000 })
  const list = datasetMessages()
  const session = makeSession('s-autotask-progress', list)
  await runTask(host, session, 't-progress-1', 'progress', [progressRecord(['G1', '检查 42 项，全部通过'], ['A1', '文件已生成'])])
  const marks = markRecords(dir)
  assert.equal(marks.length, 1)
  assert.equal(marks[0].summary, 'G1: 检查 42 项，全部通过；A1: 文件已生成')
  assert.equal(marks[0].origin, 'task-action')
  assert.equal(marks[0].taskAction, 'progress')
  assert.equal(marks[0].taskEventSeq, 1, 'confirm record is seq 0; the progress record is next')
  assert.equal(marks[0].lastCallId, 'c1')
  assert.deepEqual(marks[0].resultKeys, ['c1'])
  const log = auditLines(dir, 's-autotask-progress', 'mark')[0]
  assert.equal(log.origin, 'task-action')
  assert.equal(log.taskAction, 'progress')
  assert.equal(log.summarySource, 'progress-evidence')
  const folded = auditLines(dir, 's-autotask-progress', 'auto-task')
  assert.equal(folded.at(-1).outcome, 'folded')
  assert.equal(existsSync(marks[0].spill), true, 'auto sits on the same spill path')
  assert.match(readFileSync(marks[0].spill, 'utf8'), /OLD-RESULT-PAYLOAD/)
  const captured = runStream(host, session, list)
  assert.ok(captured, 'the next request is rewritten')
  const text = JSON.stringify(captured.messages)
  assert.match(text, /\[已完成\] G1: 检查 42 项，全部通过；A1: 文件已生成/)
  assert.ok(!text.includes('OLD-RESULT-PAYLOAD'), 'the old result is gone from the outgoing copy')
  assert.ok(text.includes('_swept'), 'the run_code body folds on the same shared boundary')
  assert.equal(JSON.stringify(list).includes('OLD-RESULT-PAYLOAD'), true, 'the in-memory input is never mutated')
})

test('auto task fold: complete prefers its own summary, then uses accepted evidence, never an empty title', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, foldOnTaskAction: true, remindMinResults: 1000 })
  const list = datasetMessages()
  const session = makeSession('s-autotask-complete', list)
  await runTask(host, session, 't-complete-1', 'complete', [
    progressRecord(['G1', '证据一'], ['A1', '证据二']),
    closeRecord({ summary: '目标交付完成' }),
  ])
  const marks = markRecords(dir)
  assert.equal(marks.length, 1)
  assert.equal(marks[0].summary, '目标交付完成', 'close.summary wins over evidence')
  assert.equal(marks[0].taskAction, 'complete')
  const log = auditLines(dir, 's-autotask-complete', 'mark')[0]
  assert.equal(log.summarySource, 'close-summary')
  assert.equal(log.taskVersion, 1)
  assert.equal(auditLines(dir, 's-autotask-complete', 'auto-task').at(-1).outcome, 'folded')
})

test('auto task fold: complete without a summary uses accepted evidence; a title-only close never invents one', () => {
  const p = { v: 1, op: 'progress', done: [{ id: 'A1', evidence: '测试通过 213/213' }, { id: 'A2', evidence: '输出已落盘' }] }
  const closeNoSummary = { v: 1, op: 'close', closed: { status: 'done', title: '任务标题', v: 2 } }
  assert.deepEqual(taskSummaryFromRecords([{ data: p }, { data: closeNoSummary }], 'complete'), { summary: 'A1: 测试通过 213/213；A2: 输出已落盘', source: 'progress-evidence', taskVersion: 2 })
  assert.equal(taskSummaryFromRecords([{ data: { v: 1, op: 'close', closed: { status: 'done', title: '任务标题', v: 1 } } }], 'complete'), null)
  assert.equal(taskSummaryFromRecords([{ data: p }], 'complete'), null, 'complete requires a committed done close')
  assert.equal(taskSummaryFromRecords([{ data: { v: 1, op: 'close', closed: { status: 'dropped', title: '任务标题', summary: '不折', v: 1 } } }], 'complete'), null)
  assert.equal(taskSummaryFromRecords([{ data: { v: 1, op: 'progress', done: [{ id: 'A1', evidence: '   ' }] } }], 'progress'), null)
})

test('auto task fold: evidence is collapsed to one line and clamped without a lone surrogate', () => {
  const long = '结论 ' + '😀'.repeat(SUMMARY_CODE_UNITS)
  const got = taskSummaryFromRecords([{ data: { v: 1, op: 'progress', done: [{ id: 'A1', evidence: '第一行\n  第二行\t' + long }] } }], 'progress')
  assert.ok(got.summary.startsWith('A1: 第一行 第二行 '))
  assert.ok(got.summary.length <= SUMMARY_CODE_UNITS)
  assert.equal(hasLoneSurrogate(got.summary), false)
  assert.equal(got.source, 'progress-evidence')
})

test('auto task fold: non-completion task actions are not triggers even if a producer writes a plausible record', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, foldOnTaskAction: true, remindMinResults: 1000 })
  const session = makeSession('s-autotask-actions', datasetMessages())
  const actions = ['read', 'ask', 'file', 'propose', 'keep', 'adjust', 'assign', 'report', 'sleep', 'pause', 'source', 'unknown']
  for (const [index, action] of actions.entries()) {
    await runTask(host, session, 't-action-' + index, action, [progressRecord(['A1', '伪造证据']), closeRecord()])
  }
  assert.equal(markRecords(dir).length, 0, 'only progress and complete may open a boundary')
})

test('auto task fold: unconfirmed or closed cards never enable automatic folding', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, foldOnTaskAction: true, remindMinResults: 1000 })
  const session = makeSession('s-autotask-unconfirmed', datasetMessages(), false)
  await runTask(host, session, 't-no-confirm', 'progress', [progressRecord(['A1', '未确认就有人写了进度'])], false)
  assert.equal(markRecords(dir).length, 0, 'a progress record without a confirmed card does not fold')
  assert.equal(auditLines(dir, 's-autotask-unconfirmed', 'auto-task').at(-1).outcome, 'not-confirmed')
  const confirmed = makeSession('s-autotask-closed', datasetMessages())
  assert.equal(confirmedBefore(confirmed, confirmed.seq), true)
  appendRecord(confirmed, closeRecord())
  assert.equal(confirmedBefore(confirmed, confirmed.seq), false, 'after a close, a stray progress is not authorised')
  appendRecord(confirmed, { v: 1, op: 'draft', draft: { rev: 1, items: [], next: { G: 1, C: 1, A: 1, K: 1 } } })
  appendRecord(confirmed, confirmRecord())
  assert.equal(confirmedBefore(confirmed, confirmed.seq), true, 'a newer confirmation enables it again')
  const confirmedClear = makeSession('s-autotask-cleared', datasetMessages())
  appendRecord(confirmedClear, { v: 1, op: 'draft', draft: null })
  assert.equal(confirmedBefore(confirmedClear, confirmedClear.seq), true, 'a draft:null with no open draft does not demote a confirmed card')
  appendRecord(confirmed, { v: 1, op: 'draft', draft: { rev: 2, items: [], next: { G: 1, C: 1, A: 1, K: 1 } } })
  assert.equal(confirmedBefore(confirmed, confirmed.seq), false, 'an open draft puts the card back to pending')
  appendRecord(confirmed, { v: 1, op: 'draft', draft: null })
  assert.equal(confirmedBefore(confirmed, confirmed.seq), true, 'clearing the draft restores the previous confirmed card')
  // A cleared draft after a close must not revive a completed task.
  const closedAgain = makeSession('s-autotask-closed-null', datasetMessages())
  appendRecord(closedAgain, closeRecord())
  appendRecord(closedAgain, { v: 1, op: 'draft', draft: { rev: 1, items: [], next: { G: 1, C: 1, A: 1, K: 1 } } })
  appendRecord(closedAgain, { v: 1, op: 'draft', draft: null })
  assert.equal(confirmedBefore(closedAgain, closedAgain.seq), false, 'draft:null after close does not revive the confirmed card')
})

test('auto task fold: a non-task result between task start and result does not consume its watermark', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, foldOnTaskAction: true, remindMinResults: 1000 })
  const session = makeSession('s-autotask-interleaved', datasetMessages())
  const exec = taskExec(session, 't-interleaved', 'progress')
  await pre(host, exec)
  await result(host, { name: 'grep', callId: 'other', arguments: {}, agent: exec.agent, signal: exec.signal }, false)
  appendRecord(session, progressRecord(['A1', '中间穿插了其它结果']))
  await result(host, exec, false)
  assert.equal(markRecords(dir).length, 1, 'the task result itself consumes the watermark and folds')
})

test('auto task fold: no new record, failed result, wrong call id or replay never creates a boundary', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, foldOnTaskAction: true, remindMinResults: 1000 })
  const list = datasetMessages()
  const session = makeSession('s-autotask-replay', list)
  // Old matching record before pre-execute: nothing new was committed by this call.
  appendRecord(session, progressRecord(['A1', '旧记录']))
  await runTask(host, session, 't-replay-a', 'progress', [])
  assert.equal(markRecords(dir).length, 0, 'an existing record before the watermark is not a new event')
  // A record arriving during a failed call must not authorise anything.
  const failed = taskExec(session, 't-replay-b', 'progress')
  await pre(host, failed)
  appendRecord(session, progressRecord(['A1', '失败调用期间写入']))
  await result(host, failed, true)
  assert.equal(markRecords(dir).length, 0, 'isError:true never folds')
  await result(host, failed, false)
  assert.equal(markRecords(dir).length, 0, 'the failed call consumed its watermark; a later result cannot reuse it')
  // A watermark for another call id does not match this result.
  const other = taskExec(session, 't-replay-c', 'progress')
  await pre(host, taskExec(session, 't-different-call', 'progress'))
  appendRecord(session, progressRecord(['A1', '另一调用的记录']))
  await result(host, other, false)
  assert.equal(markRecords(dir).length, 0, 'callId must match the pre-execute watermark')
  // Proper new call succeeds once; a duplicate observer invocation changes nothing.
  await runTask(host, session, 't-replay-good', 'progress', [progressRecord(['A1', '正确调用'])])
  assert.equal(markRecords(dir).length, 1)
  await result(host, taskExec(session, 't-replay-good', 'progress'), false)
  await runTask(host, session, 't-replay-empty', 'progress', [])
  assert.equal(markRecords(dir).length, 1, 'replayed or records-free calls remain idempotent')
})

test('auto task fold: a later result is never claimed by the boundary just created', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, foldOnTaskAction: true, remindMinResults: 1000 })
  const list = datasetMessages()
  const session = makeSession('s-autotask-later', list)
  await runTask(host, session, 't-later', 'complete', [progressRecord(['A1', '旧的一步']), closeRecord()])
  assert.equal(markRecords(dir).length, 1, 'the earlier work is folded automatically')
  list.push(
    { id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' }, content: [
      { type: 'tool-call', id: 'c2', name: 'run_code', arguments: { code: 'postCompletionWork()' } },
    ] },
    { id: 'r2', role: 'tool', toolCallId: 'c2', isError: false, source: { kind: 'tool', callId: 'c2' }, content: [textBlock('LATER-RESULT-PAYLOAD')] },
  )
  const captured = runStream(host, session, list)
  const text = JSON.stringify(captured.messages)
  assert.match(text, /\[已完成\] 全部验收通过/)
  assert.ok(text.includes('LATER-RESULT-PAYLOAD'), 'work after the task action is still visible raw')
  assert.equal(markRecords(dir).length, 1, 'reading the next request does not create another boundary')
})

test('auto task fold: nothing sweepable means no empty mark, and observe mode never acts', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 0, foldOnTaskAction: true, remindMinResults: 1000 })
  const tiny = [
    { id: 'u', role: 'user', source: { kind: 'user' }, content: [textBlock('go')] },
    { id: 'a', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' }, content: [{ type: 'tool-call', id: 'cx', name: 'run_code', arguments: { code: '1', description: 'tiny' } }] },
    { id: 'r', role: 'tool', toolCallId: 'cx', isError: false, source: { kind: 'tool', callId: 'cx' }, content: [textBlock('tiny')] },
  ]
  const session = makeSession('s-autotask-small', tiny)
  await runTask(host, session, 't-small', 'progress', [progressRecord(['A1', '已经有效但结果很小'])])
  assert.equal(markRecords(dir).length, 0, 'an automatic action must not manufacture an empty boundary')
  assert.equal(auditLines(dir, 's-autotask-small', 'auto-task').at(-1).outcome, 'no-effect')
  // Observe mode is explicitly selected for observation only: no automatic mark at all.
  const observeDir = newDir()
  const observeHost = mount({ logDir: observeDir, mode: 'observe', keepRecentImages: 0, keepRecentResults: 0, foldOnTaskAction: true, remindMinResults: 1000 })
  const observeSession = makeSession('s-autotask-observe', datasetMessages())
  await runTask(observeHost, observeSession, 't-observe', 'progress', [progressRecord(['A1', '观察模式'])])
  assert.equal(markRecords(observeDir).length, 0)
})

test('auto task fold: with keepRecentResults the newest result stays raw and the older one folds', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'apply', keepRecentImages: 0, keepRecentResults: 1, foldOnTaskAction: true, remindMinResults: 1000 })
  const list = datasetMessages()
  list.push(
    { id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' }, content: [
      { type: 'tool-call', id: 'c2', name: 'run_code', arguments: { code: 'second()' } },
    ] },
    { id: 'r2', role: 'tool', toolCallId: 'c2', isError: false, source: { kind: 'tool', callId: 'c2' }, content: [textBlock('LATEST-RESULT-PAYLOAD '.repeat(100))] },
  )
  const session = makeSession('s-autotask-keep', list)
  await runTask(host, session, 't-keep', 'progress', [progressRecord(['A1', '两条结果'])])
  assert.equal(markRecords(dir).length, 1)
  const captured = runStream(host, session, list)
  const text = JSON.stringify(captured.messages)
  assert.ok(!text.includes('OLD-RESULT-PAYLOAD'), 'older result is folded')
  assert.ok(text.includes('LATEST-RESULT-PAYLOAD'), 'newest result is left for the next step by the existing keepRecent rule')
})
