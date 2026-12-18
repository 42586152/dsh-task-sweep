import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  formatReport,
  formatSessionList,
  handleReportRequest,
  hintConversion,
  HINT_CONVERSION_WINDOW,
  listSessions,
  logFileName,
  marksFileName,
  marksFileForLog,
  parseJsonl,
  summarizeSession,
} from '../lib/report.js'

function newDir() {
  return mkdtempSync(join(tmpdir(), 'task-sweep-report-'))
}

function mark(over) {
  return {
    v: 1,
    sessionId: 's-1',
    at: 1797136516501,
    summary: 'done one',
    keep: false,
    resultKeys: ['c1'],
    images: 1,
    bytes: 180000,
    mode: 'apply',
    swept: { results: 4, images: 1, bytes: 176000, tokens: 44000 },
    ...over,
  }
}

function dispatch(over) {
  return {
    ts: 1797136516501,
    kind: 'dispatch',
    mode: 'apply',
    messages: 14,
    results: 0,
    images: 0,
    bytesBefore: 388209,
    bytesAfter: 385120,
    saveBytes: 3089,
    saveTokens: 773,
    reasoning: 1,
    ...over,
  }
}

test('parseJsonl keeps whole objects and drops a half-written last line', () => {
  const text = '{"a":1}\n\n{"b":2}\n{"c":'
  assert.deepEqual(parseJsonl(text), [{ a: 1 }, { b: 2 }])
  assert.deepEqual(parseJsonl(''), [])
  assert.deepEqual(parseJsonl(undefined), [])
})

test('per-item numbers are the additive ones: claim bytes, not the window sample', () => {
  // The bug this locks down (found by running the ledger on a real session): mark.swept is
  // the WHOLE-WINDOW planRewrite sample taken at that mark, so summing it re-counts every
  // earlier item -- a 246 KB session reported 765 KB "saved". Only mark.bytes is additive.
  const report = summarizeSession({
    sessionId: 's-1',
    events: [dispatch(), dispatch({ ts: 1797136616501 }), dispatch({ ts: 1797136716501 })],
    marks: [mark(), mark({ at: 1797136816501, summary: 'done two', resultKeys: ['c2', 'c3'], swept: { results: 2, images: 0, bytes: 999999, tokens: 2 }, bytes: 9000 })],
  })
  assert.equal(report.totals.items, 2)
  assert.equal(report.totals.bytes, 180000 + 9000, 'claims are additive and mean something')
  assert.equal(report.totals.tokens, Math.round(180000 / 3.8) + Math.round(9000 / 3.8))
  assert.equal(report.totals.results, 3, 'result counts come from resultKeys: 1 + 2')
  assert.equal(report.requests.total, 3, 'requests are counted separately from items')
  // The window sample is kept per item for the record, but never added up.
  assert.equal(report.items[1].windowSampleBytes, 999999)
  assert.equal(report.totals.windowSampleBytes, undefined, 'no total is offered for a number that cannot be summed')
})

test('the ledger refuses to present a session total as the sum of its samples', () => {
  // Real shape: claims 259 KB, per-mark window samples 786 KB. Whichever way the record was
  // written, the printed page must not offer "saved" as a sum of the samples.
  const report = summarizeSession({
    sessionId: 's-1',
    events: [],
    marks: [
      mark({ at: 1, bytes: 101390, swept: { results: 23, images: 0, bytes: 3261, tokens: 815 } }),
      mark({ at: 2, bytes: 14445, swept: { results: 7, images: 0, bytes: 1519, tokens: 380 } }),
      mark({ at: 3, bytes: 70667, swept: { results: 22, images: 0, bytes: 156798, tokens: 39200 } }),
    ],
  })
  assert.equal(report.totals.bytes, 186502)
  const text = formatReport(report)
  assert.doesNotMatch(text, /合计：[^\n]*预计省/, 'no "expected saving" total on the item block')
  assert.match(text, /累计认领 182 KB/, 'the additive number is what gets totalled')
})

test('marks file wins over log mark events, and a disagreement is flagged', () => {
  const events = [
    { ts: 1, kind: 'mark', summary: 'from log a', sweptResults: 1, sweptImages: 0, bytes: 10, saveBytes: 10, saveTokens: 1 },
    { ts: 2, kind: 'mark', summary: 'from log b', sweptResults: 1, sweptImages: 0, bytes: 10, saveBytes: 10, saveTokens: 1 },
    { ts: 3, kind: 'mark', summary: 'from log c', sweptResults: 1, sweptImages: 0, bytes: 10, saveBytes: 10, saveTokens: 1 },
  ]
  const same = summarizeSession({ sessionId: 's-1', events, marks: [mark(), mark({ at: 2 }), mark({ at: 3 })] })
  assert.equal(same.totals.items, 3)
  assert.equal(same.checks.filter((check) => check.level === 'bad').length, 0, 'equal counts are not flagged')

  const short = summarizeSession({ sessionId: 's-1', events, marks: [mark()] })
  assert.equal(short.totals.items, 1, 'the marks file is the authority when it exists')
  assert.equal(short.checks.filter((check) => check.level === 'bad').length, 0, 'a shorter marks file is not a defect')
  const warn = short.checks.find((check) => check.level === 'warn' && /日志里的 mark 事件 3 条/.test(check.text))
  assert.ok(warn, 'the disagreement is reported instead of hidden')
  assert.match(warn.text, /以 marks 文件为准/, 'and it says which side wins')
})

test('the ledger falls back to log mark events when there is no marks file', () => {
  const report = summarizeSession({
    sessionId: 's-1',
    events: [{ ts: 5, kind: 'mark', summary: 'from the log', sweptResults: 2, sweptImages: 1, bytes: 300, saveBytes: 250, saveTokens: 62 }],
    marks: [],
  })
  assert.equal(report.totals.items, 1)
  assert.equal(report.totals.bytes, 300, 'the log fallback uses the same accounting')
  assert.equal(report.items[0].windowSampleBytes, 250)
  assert.equal(report.items[0].summary, 'from the log')
})

test('pending follows whichever reminder channel spoke last', () => {
  const hintWins = summarizeSession({
    sessionId: 's-1',
    events: [
      { ts: 10, kind: 'peek', results: 9, saveBytes: 9000, sweepable: 3, images: 1 },
      { ts: 20, kind: 'hint', results: 5, bytes: 5000, saveTokens: 1250 },
    ],
    marks: [mark()],
  })
  assert.equal(hintWins.pending.source, 'hint')
  assert.equal(hintWins.pending.results, 5)
  assert.equal(hintWins.pending.saveTokens, 1250)

  const peekWins = summarizeSession({
    sessionId: 's-1',
    events: [
      { ts: 10, kind: 'hint', results: 5, bytes: 5000, saveTokens: 1250 },
      { ts: 20, kind: 'peek', results: 9, saveBytes: 9000, sweepable: 3, images: 1, boundaryLost: true },
    ],
    marks: [mark()],
  })
  assert.equal(peekWins.pending.source, 'peek')
  assert.equal(peekWins.pending.boundaryLost, true)
  assert.match(formatReport(peekWins), /边界已随历史重建消失/)
})

test('mode is reported as the union of what the recordings say', () => {
  assert.equal(summarizeSession({ sessionId: 's-1', events: [], marks: [mark({ mode: 'observe' })] }).mode, 'observe')
  assert.equal(summarizeSession({ sessionId: 's-1', events: [dispatch()], marks: [mark()] }).mode, 'apply')
  const mixed = summarizeSession({
    sessionId: 's-1',
    events: [dispatch(), { ts: 2, kind: 'observe', mode: 'observe' }],
    marks: [mark()],
  })
  assert.equal(mixed.mode, 'mixed')
  assert.equal(summarizeSession({ sessionId: 's-1', events: [], marks: [] }).mode, 'unknown')
})

test('the printed ledger is readable, deterministic and says what it counted', () => {
  const report = summarizeSession({
    sessionId: 'session-abc',
    logFile: '/tmp/log-session-abc.jsonl',
    marksFile: '/tmp/marks-session-abc.jsonl',
    events: [dispatch(), dispatch({ ts: 1797136616501, saveBytes: 400000, saveTokens: 100000 })],
    marks: [mark(), mark({ at: 1797136816501, summary: 'done two', keep: true })],
  })
  const text = formatReport(report)
  assert.match(text, /^# 会话账本 · session-abc（apply 模式）/m)
  assert.match(text, /## 折掉的项（2 项，其中 1 项 keep:true 保留）/)
  assert.match(text, /每项只算一次/, 'the accounting rule is stated, not implied')
  // Two marks, each claiming 180000 bytes (the second one only overrides at/summary/keep).
  assert.match(text, /累计认领 352 KB/, 'the total is the additive claim, not the window sample')
  assert.match(text, /## 各通道/)
  assert.match(text, /单次最大：391 KB/, 'the biggest single request is named')
  assert.match(text, /## 还剩什么/)
  assert.match(text, /## 自检/)
  assert.match(text, /✔ 账本 2 项 = 存储里的 mark 记录 2 条/)
  assert.match(text, /done one/)
  assert.equal(formatReport(report), text, 'same input, same page')
})

test('an empty session still prints a usable page', () => {
  const report = summarizeSession({ sessionId: 's-empty', events: [], marks: [] })
  assert.equal(report.totals.items, 0)
  assert.equal(report.requests.last, null)
  const text = formatReport(report)
  assert.match(text, /还没有任何一项收尾/)
  assert.match(text, /没有请求记录/)
  assert.match(text, /⚠ 没有任何 dispatch 记录/)
})

test('a session with folds but no requests is called out', () => {
  const report = summarizeSession({ sessionId: 's-1', events: [], marks: [mark()] })
  assert.ok(report.checks.some((check) => check.level === 'warn' && /没有请求记录/.test(check.text)))
})

test('a request that grew is reported as a defect', () => {
  const report = summarizeSession({
    sessionId: 's-1',
    events: [dispatch({ bytesBefore: 1000, bytesAfter: 2000, saveBytes: 0 })],
    marks: [mark()],
  })
  assert.ok(report.checks.some((check) => check.level === 'bad' && /折叠不该让请求变大/.test(check.text)))
})

test('marksFileForLog maps a log name to its sibling marks file', () => {
  // Both separators matter: this plugin runs on Windows and the CLI may be handed either.
  assert.equal(marksFileForLog('/x/log-session-a.jsonl'), '/x/marks-session-a.jsonl')
  assert.equal(marksFileForLog('C:\\x\\log-session-a.jsonl'), 'C:\\x\\marks-session-a.jsonl')
  assert.equal(marksFileForLog('log-session-a.jsonl'), 'marks-session-a.jsonl')
  assert.equal(marksFileForLog('/x/other.jsonl'), '')
  assert.equal(marksFileForLog(''), '')
})

test('listSessions reads session logs only, newest first', () => {
  const dir = newDir()
  writeFileSync(join(dir, 'log-session-old.jsonl'), '{"ts":1,"kind":"dispatch"}\n', 'utf8')
  writeFileSync(join(dir, 'log-session-new.jsonl'), '{"ts":2,"kind":"dispatch"}\n', 'utf8')
  writeFileSync(join(dir, 'log-plugin-x.jsonl'), '{"ts":3,"kind":"mounted"}\n', 'utf8')
  writeFileSync(join(dir, 'marks-session-new.jsonl'), JSON.stringify(mark()) + '\n', 'utf8')
  writeFileSync(join(dir, 'snooze-session-new.json'), '{"turns":2}', 'utf8')

  const sessions = listSessions(dir)
  assert.equal(sessions.length, 2, 'the plugin log is not a session')
  assert.ok(sessions.every((session) => session.name.startsWith('log-') && !session.name.startsWith('log-plugin-')))
  assert.equal(sessions.find((session) => /-new/.test(session.name)).items, 1, 'marks count is attached')
  assert.equal(sessions.find((session) => /-old/.test(session.name)).items, 0)
  assert.equal(listSessions(join(dir, 'nope')).length, 0, 'a missing dir is not an exception')

  const text = formatSessionList(dir, sessions)
  assert.match(text, /# 会话账本目录/)
  assert.match(text, /log-session-new\.jsonl/)
})

test('handleReportRequest serves list, session, file and json', () => {
  const dir = newDir()
  const logLines = [
    dispatch(),
    { ts: 3, kind: 'mark', summary: 'done one', sweptResults: 4, sweptImages: 1, bytes: 180000, saveBytes: 176000, saveTokens: 44000 },
    dispatch({ ts: 4 }),
  ].map((line) => JSON.stringify(line)).join('\n')
  // Filenames come from the store's own helpers: safeName appends a content hash, and
  // hardcoding the name here is how a test starts passing against a name nobody writes.
  const logName = logFileName('session-a')
  writeFileSync(join(dir, logName), logLines + '\n', 'utf8')
  writeFileSync(join(dir, marksFileName('session-a')), JSON.stringify(mark({ sessionId: 'session-a' })) + '\n', 'utf8')

  const listed = handleReportRequest({ dir, args: { list: true }, sessionId: 'session-b' })
  assert.ok(listed.includes(logName), 'the listed name is the one the store writes')

  const byId = handleReportRequest({ dir, args: {}, sessionId: 'session-a' })
  assert.match(byId, /已折的项|折掉的项/)
  assert.match(byId, /done one/)

  const byFile = handleReportRequest({ dir, args: { file: logName }, sessionId: '' })
  assert.match(byFile, /done one/, 'a log file works on its own')
  assert.match(byFile, /✔ 账本 1 项 = 存储里的 mark 记录 1 条/, 'its sibling marks file is picked up automatically')

  // A log with no marks sibling: the log's own mark events carry it, and the page says so.
  const lonely = logFileName('session-lonely')
  writeFileSync(join(dir, lonely), logLines + '\n', 'utf8')
  const byLonely = handleReportRequest({ dir, args: { file: lonely }, sessionId: '' })
  assert.match(byLonely, /done one/)
  assert.match(byLonely, /没有 marks 文件/, 'the fallback is labelled as such')

  const json = JSON.parse(handleReportRequest({ dir, args: { json: true }, sessionId: 'session-a' }))
  assert.equal(json.totals.items, 1)
  assert.equal(json.totals.bytes, 180000)

  const unknown = handleReportRequest({ dir, args: {}, sessionId: 'no-such-session' })
  assert.match(unknown, /还没有任何一项收尾/, 'an unknown session is an empty page, not an error')

  const noSession = handleReportRequest({ dir, args: {}, sessionId: '' })
  assert.match(noSession, /拿不到当前会话 id/)

  const escape = handleReportRequest({ dir, args: { file: '../../etc/passwd' }, sessionId: '' })
  assert.match(escape, /只能读插件存储目录里的文件/, 'a relative escape is refused')

  assert.match(handleReportRequest({ dir, args: null, sessionId: 'session-a' }), /done one/, 'garbage args do not throw')
})

test('a broken storage dir is reported, never thrown', () => {
  const notADir = join(newDir(), 'file.txt')
  writeFileSync(notADir, 'x', 'utf8')
  const listing = handleReportRequest({ dir: notADir, args: { list: true }, sessionId: '' })
  assert.match(listing, /没有找到任何会话日志/)
  const one = handleReportRequest({ dir: notADir, args: {}, sessionId: 's' })
  assert.match(one, /还没有任何一项收尾/)
})

test('the ledger and the dispatch records agree on the last request', () => {
  // Acceptance for plan task 7: the numbers match the 'dispatch' lines. Built from a
  // record shaped exactly like the ones in ~/.dsh/storages/task-sweep.
  const real = { ts: 1796560502119, kind: 'dispatch', mode: 'apply', messages: 16, results: 0, images: 0, bytesBefore: 388209, bytesAfter: 385120, saveBytes: 3089, saveTokens: 773, reasoning: 1 }
  const report = summarizeSession({ sessionId: 's-1', events: [real], marks: [] })
  const last = report.requests.last
  assert.equal(last.bytesBefore, real.bytesBefore)
  assert.equal(last.bytesAfter, real.bytesAfter)
  assert.equal(last.saveBytes, real.saveBytes)
  assert.equal(last.saveTokens, real.saveTokens)
  assert.equal(last.reasoning, 1)
  assert.match(formatReport(report), /388,209 B → 385,120 B，省 3 KB ≈ 773 token/)
})

test('exported summary is JSON-serializable (a tool result must be)', () => {
  const report = summarizeSession({ sessionId: 's-1', events: [dispatch()], marks: [mark()] })
  assert.deepEqual(JSON.parse(JSON.stringify(report)), report)
})

test('0.3.3 P0-4: handleReportRequest honors an explicit session argument', () => {
  const dir = newDir()
  const event = (summary, ts) => JSON.stringify({
    ts, kind: 'mark', summary, sweptResults: 1, sweptImages: 0, bytes: 1000, saveBytes: 900, saveTokens: 225,
  })
  writeFileSync(join(dir, logFileName('other-session')), event('OTHER ledger', 1000) + '\n', 'utf8')
  writeFileSync(join(dir, logFileName('current-session')), event('CURRENT ledger', 2000) + '\n', 'utf8')

  const other = handleReportRequest({ dir, args: { session: 'other-session' }, sessionId: 'current-session' })
  assert.match(other, /OTHER ledger/)
  assert.doesNotMatch(other, /CURRENT ledger/)

  const trimmed = handleReportRequest({ dir, args: { session: '  other-session  ' }, sessionId: 'current-session' })
  assert.match(trimmed, /OTHER ledger/, 'surrounding whitespace is trimmed')

  const fallback = handleReportRequest({ dir, args: { session: '' }, sessionId: 'current-session' })
  assert.match(fallback, /CURRENT ledger/)
  assert.doesNotMatch(fallback, /OTHER ledger/, 'an empty session falls back to the current one')
})

// ---------------------------------------------------------------------------
// 0.3.10 (P0): hint→mark conversion is measured, not guessed
// ---------------------------------------------------------------------------
test('0.3.10: hintConversion attributes each hint to its next mark by dispatch count', () => {
  assert.equal(HINT_CONVERSION_WINDOW, 3)
  const ev = [
    { ts: 1, kind: 'hint', streak: 1, results: 2, bytes: 4000, saveTokens: 100 },
    { ts: 2, kind: 'dispatch' },
    { ts: 3, kind: 'dispatch' },
    { ts: 4, kind: 'mark', summary: 'done' },
    { ts: 5, kind: 'hint', streak: 1, results: 1, bytes: 3000, saveTokens: 80 },
    { ts: 6, kind: 'dispatch' },
    { ts: 7, kind: 'dispatch' },
    { ts: 8, kind: 'dispatch' },
    { ts: 9, kind: 'dispatch' },
    { ts: 10, kind: 'mark', summary: 'late' },
    { ts: 11, kind: 'hint', streak: 1, results: 3, bytes: 5000, saveTokens: 90 },
    { ts: 12, kind: 'dispatch' },
  ]
  const c = hintConversion(ev)
  assert.equal(c.window, 3, 'the default window is three requests')
  assert.equal(c.total, 3)
  assert.deepEqual(c.items.map((i) => i.requestsToMark), [2, 4, null])
  assert.deepEqual(c.items.map((i) => i.converted), [true, false, false], '2 requests is in, 4 is late, no mark is unknown')
  assert.equal(c.converted, 1)
  assert.equal(c.late, 1)
  assert.equal(c.withoutMark, 1)
  assert.equal(c.unconverted, 2)
  assert.equal(c.rate, 1 / 3, 'rate counts the hint-level window, not the late mark')
  assert.equal(hintConversion(ev, { window: 4 }).converted, 2, 'window is an option')
  assert.equal(hintConversion(ev, { window: 1 }).converted, 0)
  assert.equal(hintConversion(ev, { window: 0 }).window, 3, 'a nonsense window falls back to the default')
  // Edge shapes never throw and never invent a conversion.
  assert.equal(hintConversion([]).rate, null)
  assert.equal(hintConversion(undefined).total, 0)
  assert.equal(hintConversion([{ kind: 'hint' }]).items[0].requestsToMark, null)
})

test('0.3.10: the conversion is independent of marks-file authority and is JSON-serializable', () => {
  const events = [
    { ts: 1, kind: 'hint', streak: 1, results: 1, bytes: 4000, saveTokens: 100 },
    dispatch({ ts: 2 }), dispatch({ ts: 3 }),
    { ts: 4, kind: 'mark', summary: 'done', results: 1, bytes: 10, saveBytes: 9, saveTokens: 2 },
  ]
  const report = summarizeSession({ sessionId: 's-conv', events, marks: [mark()] })
  assert.equal(report.conversion.total, 1)
  assert.equal(report.conversion.converted, 1)
  assert.equal(report.conversion.items[0].requestsToMark, 2, 'the mark line closes the dispatch count')
  assert.deepEqual(JSON.parse(JSON.stringify(report)), report)
  const text = formatReport(report)
  assert.match(text, /## 提醒转化/)
  assert.match(text, /已发 1 条 hint → 3 个请求内出现 mark 的 1 条（100\.0%）/)
  assert.match(text, /streak=1 待折 1 条\/4 KB  2 个请求后 mark \(窗口内\)/)
  assert.ok(!report.checks.some((check) => /转化 0 条/.test(check.text)), 'a converted hint is not flagged')
})

test('0.3.10: hints that never became marks are called out instead of reading as savings', () => {
  const events = [
    { ts: 1, kind: 'hint', streak: 1, results: 19, bytes: 48973, saveTokens: 7054 },
    { ts: 2, kind: 'dispatch' },
    { ts: 3, kind: 'dispatch' },
  ]
  const report = summarizeSession({ sessionId: 's-zero', events, marks: [] })
  assert.equal(report.conversion.converted, 0)
  assert.equal(report.conversion.withoutMark, 1)
  const text = formatReport(report)
  assert.match(text, /至今没有后续 mark 的 1 条/)
  assert.match(text, /无后续 mark/)
  assert.ok(report.checks.some((check) => /已发 1 条 hint，3 个请求内的转化 0 条/.test(check.text)), 'the failure is named')
  assert.match(formatReport(summarizeSession({ sessionId: 's-none', events: [], marks: [] })), /没有 hint 记录/)
})

test('0.3.12: hintConversion passes hintKind through only when the hint line carries it', () => {
  const events = [
    { ts: 1, kind: 'hint', streak: 1, results: 2, bytes: 4000, saveTokens: 100, hintKind: 'checkpoint', hintHash: 'aaaaaaaaaaaa', version: '0.3.12' },
    { ts: 2, kind: 'dispatch' },
    { ts: 3, kind: 'hint', streak: 3, results: 2, bytes: 4000, saveTokens: 100, hintKind: 'followup', hintHash: 'bbbbbbbbbbbb', version: '0.3.12' },
    { ts: 4, kind: 'hint', streak: 7, results: 3, bytes: 5000, saveTokens: 100 },
  ]
  const c = hintConversion(events)
  assert.deepEqual(c.items.map((item) => item.hintKind), ['checkpoint', 'followup', undefined])
  assert.ok(!('hintKind' in c.items[2]), 'a legacy hint line is never given an invented kind')
  assert.deepEqual(c.items.map((item) => item.hintHash), ['aaaaaaaaaaaa', 'bbbbbbbbbbbb', undefined])
  assert.equal(c.total, 3, 'the summary still counts every hint')
  const report = summarizeSession({ sessionId: 's-kind', events, marks: [] })
  const roundTrip = JSON.parse(JSON.stringify(report))
  assert.deepEqual(roundTrip.conversion.items.map((item) => item.hintKind ?? null), ['checkpoint', 'followup', null], 'JSON keeps the field only on lines that had it')
  assert.ok(!('hintKind' in roundTrip.conversion.items[2]))
  const text = formatReport(report)
  assert.match(text, /streak=1 \[checkpoint\] 待折 2 条\/4 KB/)
  assert.match(text, /streak=3 \[followup\] 待折 2 条\/4 KB/)
  assert.ok(!/streak=7 \[/.test(text), 'a line without a kind prints exactly as before')
})

test('0.3.10: the count is positional: a hint written after its own dispatch sees zero more requests', () => {
  // Real write order: the dispatch line (request carrying the hint) is written before the hint,
  // and a mark is written during that request's processing. No new dispatch line in between = 0.
  const events = [
    { ts: 1, kind: 'dispatch' },
    { ts: 1, kind: 'hint', streak: 1, results: 1, bytes: 3000 },
    { ts: 1, kind: 'mark', summary: 'same ms' },
  ]
  const c = hintConversion(events)
  assert.equal(c.items[0].requestsToMark, 0, 'zero further requests: the mark was the next action')
  assert.equal(c.items[0].converted, true)
  // The opposite shape (a hand-built fixture putting the hint first) still never goes negative.
  const reverse = hintConversion([{ ts: 1, kind: 'hint' }, { ts: 1, kind: 'dispatch' }, { ts: 1, kind: 'mark' }])
  assert.equal(reverse.items[0].requestsToMark, 1, 'one dispatch line sits after the hint line')
})

test('0.3.14 candidate: task-action auto marks do not count as hint conversion', () => {
  const auto = { ts: 3, kind: 'mark', summary: 'auto', origin: 'task-action', taskAction: 'progress' }
  const events = [
    { ts: 1, kind: 'hint', streak: 1, results: 2, bytes: 4000, saveTokens: 100 },
    { ts: 2, kind: 'dispatch' },
    auto,
    { ts: 4, kind: 'dispatch' }, { ts: 5, kind: 'dispatch' }, { ts: 6, kind: 'dispatch' }, { ts: 7, kind: 'dispatch' },
    { ts: 8, kind: 'mark', summary: 'manual' },
  ]
  const c = hintConversion(events)
  assert.equal(c.autoMarks, 1)
  assert.equal(c.items[0].requestsToMark, 5, 'the next manual mark, not the automatic one, closes the count')
  assert.equal(c.items[0].converted, false, 'an auto boundary never makes the hint look converted')
  assert.equal(c.converted, 0)
  // If there is no manual mark at all, the hint stays withoutMark rather than counting the auto one.
  const onlyAuto = hintConversion([{ ts: 1, kind: 'hint' }, { ts: 2, kind: 'dispatch' }, auto])
  assert.equal(onlyAuto.items[0].requestsToMark, null)
  assert.equal(onlyAuto.items[0].converted, false)
  assert.equal(onlyAuto.autoMarks, 1)
})

test('0.3.14 candidate: the ledger labels task-action marks and explains the conversion exclusion', () => {
  const auto = mark({ at: 10, summary: 'G1: 检查通过', origin: 'task-action', taskAction: 'progress', taskEventSeq: 4 })
  const report = summarizeSession({
    sessionId: 's-1',
    events: [
      { ts: 1, kind: 'hint', streak: 1, results: 2, bytes: 4000, saveTokens: 100 },
      { ts: 2, kind: 'dispatch' },
      { ts: 10, kind: 'mark', summary: 'G1: 检查通过', origin: 'task-action', taskAction: 'progress', taskEventSeq: 4, sweptResults: 1, sweptImages: 0, bytes: 180000, saveBytes: 180000, saveTokens: 180000 },
      { ts: 12, kind: 'mark', summary: '手动收尾' },
    ],
    marks: [auto, mark({ at: 12, summary: '手动收尾' })],
  })
  assert.equal(report.totals.auto, 1)
  assert.equal(report.items[0].origin, 'task-action')
  assert.equal(report.conversion.autoMarks, 1)
  const text = formatReport(report)
  assert.match(text, /折掉的项（2 项，其中 1 项由任务动作自动折）/)
  assert.match(text, /\[auto:progress\] G1: 检查通过/)
  assert.match(text, /已排除 1 条任务动作自动 mark/)
})
