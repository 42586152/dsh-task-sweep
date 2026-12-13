import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  formatReport,
  formatSessionList,
  handleReportRequest,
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

test('a folded item is counted once, not once per request', () => {
  // The failure this prevents: the same 176 KB screenshot reading as "176 KB saved" in
  // each of forty later requests, which is how a ledger turns into a sales brochure.
  const report = summarizeSession({
    sessionId: 's-1',
    events: [dispatch(), dispatch({ ts: 1797136616501 }), dispatch({ ts: 1797136716501 })],
    marks: [mark(), mark({ at: 1797136816501, summary: 'done two', swept: { results: 2, images: 0, bytes: 8000, tokens: 2000 }, bytes: 9000 })],
  })
  assert.equal(report.totals.items, 2)
  assert.equal(report.totals.savedBytes, 176000 + 8000, 'each item contributes its own swept bytes exactly once')
  assert.equal(report.totals.savedTokens, 44000 + 2000)
  assert.equal(report.totals.results, 4 + 2)
  assert.equal(report.requests.total, 3, 'requests are counted separately from items')
})

test('totals only count what was really swept, never the claim', () => {
  // A mark claims 180 KB but the sweep kept the newest image: the ledger must report 0.
  const report = summarizeSession({
    sessionId: 's-1',
    events: [],
    marks: [mark({ images: 1, bytes: 180000, swept: { results: 0, images: 0, bytes: 0, tokens: 0 } })],
  })
  assert.equal(report.totals.bytes, 180000, 'the claim is still reported, under its own heading')
  assert.equal(report.totals.savedBytes, 0, 'but nothing is credited as saved')
  assert.equal(report.items[0].savedTokens, 0)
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
  assert.equal(report.totals.savedBytes, 250)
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
  assert.equal(json.totals.savedBytes, 176000)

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
