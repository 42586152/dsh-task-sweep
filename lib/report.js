/**
 * Handoff ledger (0.2.6, plan task 7): one readable page describing what this session
 * folded, what each channel saved, and what is still pending -- so the next window starts
 * from numbers instead of re-reading a 300 KB audit log.
 *
 * Read-only by construction. It parses files the plugin already wrote (its audit log and
 * its marks file), never the session, never the request: it cannot change what the model
 * sees. The CLI and the plugin tool both call in here, so the two cannot disagree.
 *
 * Accounting rule: a fold is counted ONCE per item, from the mark. The same 12 KB
 * screenshot must not read as "12 KB saved" in each of forty later requests. Per-request
 * numbers come from 'dispatch' records (one per request since 0.1.24) and are reported as
 * named samples -- they re-measure everything already folded, so summing them overstates.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

import { formatBytes, formatTokens, withCommas } from './format.js'
import { safeName } from './marks.js'

export const REPORT_VERSION = 1

/** One JSON object per line; a half-written last line from a crash is skipped. */
export function parseJsonl(text) {
  const out = []
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue
    try {
      const value = JSON.parse(line)
      if (value && typeof value === 'object') out.push(value)
    } catch {
      // a truncated line is not a ledger entry
    }
  }
  return out
}

export function readJsonlFile(file) {
  try {
    return parseJsonl(readFileSync(file, 'utf8'))
  } catch {
    return []
  }
}

export function logFileName(sessionId) {
  return 'log-' + safeName(sessionId) + '.jsonl'
}

export function marksFileName(sessionId) {
  return 'marks-' + safeName(sessionId) + '.jsonl'
}

/**
 * The marks file a log file belongs to. Same safeName suffix, different prefix -- that is
 * why the suffix is appended in the first place.
 */
export function marksFileForLog(logFile) {
  const value = String(logFile ?? '')
  const cut = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'))
  const name = cut >= 0 ? value.slice(cut + 1) : value
  if (!name.startsWith('log-')) return ''
  const dirPart = cut >= 0 ? value.slice(0, cut + 1) : ''
  return dirPart + 'marks-' + name.slice(4)
}

/** 0.3.10: hint→mark conversion is counted in the log's own request order. */
export const HINT_CONVERSION_WINDOW = 3

/**
 * Did a hint turn into a fold_step call soon after it was sent?
 *
 * The audit log records a hint just before its dispatch line, and a mark when the model
 * declares an item. `requestsToMark` is the number of `dispatch` records AFTER that hint
 * and BEFORE the next mark: 0 means the very next assistant action was fold_step, 3 means
 * three more requests had been dispatched before the model finally called it. A mark
 * outside the window is still attributed (late) so the next window cannot take credit for
 * it; a hint with no following mark stays `requestsToMark: null`. Pure and exported so the
 * report and tests share one definition.
 *
 * This measures the SESSION log (one plugin audit file), never a conversation rebuilt
 * from another source. Older logs have no conversion field; the numbers are derived here
 * from the hint/mark/dispatch lines they already have, which is what makes the 0.3.9
 * baseline measurable without re-running it.
 * @param events - parsed audit-log lines in file order.
 * @param options - { window } requests allowed before a mark counts as converted.
 * @returns { window, total, converted, unconverted, late, withoutMark, rate, items }
 */
const isAutoMark = event => event?.kind === 'mark' && event.origin === 'task-action'

export function hintConversion(events, options = {}) {
  const list = Array.isArray(events) ? events : []
  const autoMarks = list.filter(isAutoMark).length
  const askedWindow = Number(options?.window)
  const window = Number.isFinite(askedWindow) && askedWindow >= 1
    ? Math.trunc(askedWindow)
    : HINT_CONVERSION_WINDOW
  // Prefix count of dispatch lines: the interval between a hint and its next mark can be
  // answered without walking the log again for every hint.
  const prefix = new Array(list.length + 1).fill(0)
  for (let index = 0; index < list.length; index += 1) {
    prefix[index + 1] = prefix[index] + (list[index]?.kind === 'dispatch' ? 1 : 0)
  }
  const items = []
  let markPointer = -1
  for (let index = 0; index < list.length; index += 1) {
    const event = list[index]
    if (event?.kind !== 'hint') continue
    if (markPointer < index) {
      markPointer = index
      // 0.3.13: an automatic task-action boundary is not a response to a hint. Skip
      // it when finding the next manual boundary so hint conversion is not inflated.
      while (markPointer < list.length && (list[markPointer]?.kind !== 'mark' || isAutoMark(list[markPointer]))) markPointer += 1
    }
    const nextMarkIndex = markPointer < list.length ? markPointer : -1
    const requestsToMark = nextMarkIndex >= 0 ? prefix[nextMarkIndex] - prefix[index + 1] : null
    const nextMarkAt = nextMarkIndex >= 0 ? num(list[nextMarkIndex].ts) || null : null
    items.push({
      at: num(event.ts),
      streak: num(event.streak),
      results: num(event.results),
      bytes: num(event.bytes),
      saveTokens: num(event.saveTokens),
      requestsToMark,
      nextMarkAt,
      converted: requestsToMark !== null && requestsToMark <= window,
      // Kept for a reader comparing two wordings or two builds: old hint lines omit them.
      ...(typeof event.hintHash === 'string' ? { hintHash: event.hintHash } : {}),
      // 0.3.12: checkpoint vs follow-up wording; passed through only when the hint line has it.
      ...(typeof event.hintKind === 'string' ? { hintKind: event.hintKind } : {}),
      ...(typeof event.version === 'string' ? { version: event.version } : {}),
    })
  }
  const total = items.length
  const converted = items.filter((item) => item.converted).length
  const late = items.filter((item) => !item.converted && item.requestsToMark !== null).length
  return {
    window,
    total,
    converted,
    unconverted: total - converted,
    late,
    withoutMark: total - converted - late,
    rate: total > 0 ? converted / total : null,
    autoMarks,
    items,
  }
}

function stamp(ts) {
  const n = Number(ts)
  if (!Number.isFinite(n) || n <= 0) return '-'
  const d = new Date(n)
  const pad = (value) => String(value).padStart(2, '0')
  return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
}

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/** Items, from the marks file when it exists, else from the log's own mark records. */
function itemsOf(events, marks) {
  const fromMarks = Array.isArray(marks) ? marks : []
  if (fromMarks.length > 0) {
    return fromMarks.map((mark) => {
      const swept = mark?.swept && typeof mark.swept === 'object' ? mark.swept : null
      const bytes = num(mark?.bytes)
      return {
        at: num(mark?.at),
        summary: String(mark?.summary ?? ''),
        kept: mark?.keep === true,
        results: Array.isArray(mark?.resultKeys) ? mark.resultKeys.length : num(mark?.results),
        images: num(mark?.images),
        // The only additive number there is: what THIS item claimed (its own results' bytes).
        bytes,
        tokens: Math.round(bytes / 3.8),
        // Kept for the record, never summed: 'swept' is the whole-window planRewrite sample
        // taken at the moment of this mark, so it already includes every earlier item.
        windowSampleBytes: swept === null ? 0 : num(swept.bytes),
        mode: typeof mark?.mode === 'string' ? mark.mode : '',
        ...(mark?.origin === 'task-action' ? { origin: 'task-action', taskAction: typeof mark.taskAction === 'string' ? mark.taskAction : '', taskEventSeq: num(mark.taskEventSeq) } : {}),
      }
    })
  }
  return events
    .filter((event) => event.kind === 'mark')
    .map((event) => ({
      at: num(event.ts),
      summary: String(event.summary ?? ''),
      kept: event.keep === true,
      results: num(event.sweptResults),
      images: num(event.sweptImages),
      bytes: num(event.bytes),
      tokens: Math.round(num(event.bytes) / 3.8),
      windowSampleBytes: num(event.saveBytes),
      mode: '',
      ...(event.origin === 'task-action' ? { origin: 'task-action', taskAction: typeof event.taskAction === 'string' ? event.taskAction : '', taskEventSeq: num(event.taskEventSeq) } : {}),
    }))
}

function latest(events, kind) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index].kind === kind) return events[index]
  }
  return null
}

function latestOf(events, kinds) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (kinds.includes(events[index].kind)) return events[index]
  }
  return null
}

/**
 * Aggregate one session's trail. Pure: same input, same numbers, no filesystem access
 * (the callers read the files), which is what makes it testable against a fixture.
 */
export function summarizeSession(input = {}) {
  const events = Array.isArray(input.events) ? input.events : []
  const marks = Array.isArray(input.marks) ? input.marks : []
  const items = itemsOf(events, marks)
  const dispatches = events.filter((event) => event.kind === 'dispatch')
  const lastDispatch = dispatches.length > 0 ? dispatches[dispatches.length - 1] : null
  let maxSave = null
  for (const dispatch of dispatches) {
    if (maxSave === null || num(dispatch.saveBytes) > num(maxSave.saveBytes)) maxSave = dispatch
  }
  const withReasoning = dispatches.filter((event) => num(event.reasoning) > 0)
  const maxReasoning = withReasoning.reduce((best, event) => Math.max(best, num(event.reasoning)), 0)
  const sweepRecord = latestOf(events, ['sweep', 'observe'])
  const hint = latest(events, 'hint')
  const peek = latest(events, 'peek')
  const snooze = latest(events, 'snooze')
  const errors = events.filter((event) => event.kind === 'error')

  const totals = items.reduce((sum, item) => ({
    results: sum.results + item.results,
    images: sum.images + item.images,
    bytes: sum.bytes + item.bytes,
    tokens: sum.tokens + item.tokens,
  }), { results: 0, images: 0, bytes: 0, tokens: 0 })

  const modes = new Set()
  for (const event of events) {
    if (event.kind === 'observe') modes.add('observe')
    if (event.kind === 'sweep') modes.add('apply')
    if (event.kind === 'dispatch' && typeof event.mode === 'string') modes.add(event.mode)
  }
  for (const item of items) if (item.mode === 'apply' || item.mode === 'observe') modes.add(item.mode)

  // Whichever channel spoke last is what the next window inherits.
  let pending = null
  if (hint !== null && (peek === null || num(hint.ts) >= num(peek.ts))) {
    pending = { at: num(hint.ts), source: 'hint', results: num(hint.results), bytes: num(hint.bytes), saveTokens: num(hint.saveTokens) }
  } else if (peek !== null) {
    pending = {
      at: num(peek.ts),
      source: 'peek',
      results: num(peek.results),
      bytes: num(peek.saveBytes),
      saveTokens: 0,
      sweepable: num(peek.sweepable),
      images: num(peek.images),
      boundaryLost: peek.boundaryLost === true,
    }
  }

  const times = events.map((event) => num(event.ts)).filter((value) => value > 0)
  const report = {
    v: REPORT_VERSION,
    session: {
      id: String(input.sessionId ?? ''),
      logFile: String(input.logFile ?? ''),
      marksFile: String(input.marksFile ?? ''),
      records: events.length,
      firstAt: times.length > 0 ? Math.min(...times) : 0,
      lastAt: times.length > 0 ? Math.max(...times) : 0,
    },
    mode: modes.size === 0 ? 'unknown' : modes.size === 1 ? [...modes][0] : 'mixed',
    requests: {
      total: dispatches.length,
      withFold: dispatches.filter((event) => num(event.results) > 0 || num(event.reasoning) > 0).length,
      withReasoning: withReasoning.length,
      maxReasoningPerRequest: maxReasoning,
      last: lastDispatch === null ? null : {
        at: num(lastDispatch.ts),
        mode: String(lastDispatch.mode ?? ''),
        messages: num(lastDispatch.messages),
        results: num(lastDispatch.results),
        images: num(lastDispatch.images),
        bytesBefore: num(lastDispatch.bytesBefore),
        bytesAfter: num(lastDispatch.bytesAfter),
        saveBytes: num(lastDispatch.saveBytes),
        saveTokens: num(lastDispatch.saveTokens),
        reasoning: num(lastDispatch.reasoning),
        reasoningReset: num(lastDispatch.reasoningReset),
      },
      maxSave: maxSave === null ? null : {
        at: num(maxSave.ts),
        saveBytes: num(maxSave.saveBytes),
        saveTokens: num(maxSave.saveTokens),
      },
    },
    items,
    totals: { items: items.length, kept: items.filter((item) => item.kept).length, auto: items.filter((item) => item.origin === 'task-action').length, ...totals },
    skips: sweepRecord === null ? null : {
      at: num(sweepRecord.ts),
      protectedSkipped: num(sweepRecord.protectedSkipped),
      tooSmall: num(sweepRecord.tooSmall),
      referencedSkipped: num(sweepRecord.referencedSkipped),
      errorSkipped: num(sweepRecord.errorSkipped),
      unknownToolSkipped: num(sweepRecord.unknownToolSkipped),
    },
    pending,
    // 0.3.10 (P0): did a hint turn into a fold_step call soon after it was sent?
    conversion: hintConversion(events),
    snooze: snooze === null ? null : { at: num(snooze.ts), turns: num(snooze.turns) },
    errors: errors.slice(-5).map((event) => ({ at: num(event.ts), where: String(event.where ?? ''), error: String(event.error ?? '') })),
    errorCount: errors.length,
  }
  report.checks = checksOf(report, {
    marks: marks.length,
    logMarks: events.filter((event) => event.kind === 'mark').length,
  })
  return report
}

function checksOf(report, source) {
  const checks = []
  const items = report.totals.items
  const fromMarks = source.marks > 0
  if (fromMarks) {
    checks.push(items === source.marks
      ? { level: 'ok', text: '账本 ' + items + ' 项 = 存储里的 mark 记录 ' + source.marks + ' 条' }
      : { level: 'bad', text: '账本 ' + items + ' 项，但 mark 记录有 ' + source.marks + ' 条：有一边读漏了' })
    // The marks file is the authority; the log is a second opinion. Trimming or rotation
    // makes them disagree, and that disagreement is worth one line, not an alarm.
    if (source.logMarks > 0 && source.logMarks !== source.marks) {
      checks.push({
        level: 'warn',
        text: '日志里的 mark 事件 ' + source.logMarks + ' 条，marks 文件 ' + source.marks + ' 条（裁剪或轮转时会出现这种差，以 marks 文件为准）',
      })
    }
  } else if (source.logMarks > 0) {
    checks.push({
      level: 'warn',
      text: '没有 marks 文件：' + items + ' 项取自日志里的 ' + source.logMarks + ' 条 mark 事件（细节可能比 marks 文件少）',
    })
  }
  if (report.requests.total === 0) {
    checks.push({ level: 'warn', text: '没有任何 dispatch 记录：插件可能刚挂载，或这个会话没走过 llm/stream' })
  } else if (items > 0) {
    checks.push({ level: 'ok', text: '请求记录 ' + report.requests.total + ' 条，其中 ' + report.requests.withFold + ' 次真的折了东西' })
  }
  if (items > 0 && report.requests.total === 0) {
    checks.push({ level: 'warn', text: '有 mark 但没有请求记录：省量只有收尾时的预估，没有实测对照' })
  }
  const last = report.requests.last
  // Two numbers can legitimately describe the same session: what the items claimed (additive,
  // per mark) and what a request actually dropped (measured, whole request, includes anything
  // else in it). They only need to be in the same league; a wide gap means one is blind.
  if (last !== null && report.totals.items > 0) {
    const claimed = report.totals.bytes
    const measured = last.saveBytes
    if (measured > claimed * 1.5 + 65536) {
      checks.push({
        level: 'warn',
        text: '最近一次请求实测省 ' + formatBytes(measured) + '，逐项认领才 ' + formatBytes(claimed)
          + '：差值来自请求里不属于任何已收尾项的内容（或 marks 不是全量）。两个数都别当成"会话总省量"去加。',
      })
    } else if (claimed > 0 && measured === 0 && last.results === 0) {
      checks.push({ level: 'warn', text: '最近一次请求什么都没折（marks 可能压在更早的历史上）' })
    }
  }
  if (last !== null && last.bytesBefore > 0 && last.bytesAfter > last.bytesBefore) {
    checks.push({ level: 'bad', text: '最近一次请求变大了（' + last.bytesBefore + ' → ' + last.bytesAfter + ' B）：折叠不该让请求变大' })
  }
  const conversion = report.conversion
  if (conversion && conversion.total > 0 && conversion.converted === 0) {
    checks.push({
      level: 'warn',
      text: '已发 ' + conversion.total + ' 条 hint，' + conversion.window + ' 个请求内的转化 ' + conversion.converted
        + ' 条：提醒没有变成 fold_step 调用（看 提醒转化 一节；不要靠加大催促力度修）',
    })
  }
  if (report.mode === 'observe') {
    checks.push({ level: 'warn', text: 'observe 模式：所有省量都是估算，实际请求没被改过' })
  }
  if (report.errorCount > 0) {
    checks.push({ level: 'warn', text: '日志里有 ' + report.errorCount + ' 条 error 记录（最后一条：' + (report.errors[report.errors.length - 1]?.where ?? '') + '）' })
  }
  return checks
}

/** Text for one session. Numbers first; the "so what" second. */
export function formatReport(report) {
  const lines = []
  const pushed = (line) => lines.push(line ?? '')
  const label = report.session.id.length > 0 ? report.session.id : (report.session.logFile || 'unknown session')
  pushed('# 会话账本 · ' + label + '（' + report.mode + ' 模式）')
  pushed('日志：' + (report.session.logFile || '(未提供)') + '（' + withCommas(report.session.records) + ' 条记录，最后活动 '
    + stamp(report.session.lastAt) + '）')
  if (report.session.marksFile) pushed('标记：' + report.session.marksFile)
  pushed('')

  const totals = report.totals
  pushed('## 折掉的项（' + totals.items + ' 项' + (totals.auto > 0 ? '，其中 ' + totals.auto + ' 项由任务动作自动折' : '') + (totals.kept > 0 ? '，其中 ' + totals.kept + ' 项 keep:true 保留' : '') + '）')
  if (totals.items === 0) {
    pushed('（还没有任何一项收尾）')
  } else {
    // Summing per-item savings is the trap this line exists to avoid: 'swept' is a whole-window
    // sample, so the same screenshot would be counted in every later mark. Only the bytes each
    // item claimed are additive. Request-level truth is reported below, under 各通道.
    pushed('合计：' + withCommas(totals.results) + ' 条结果 / ' + withCommas(totals.images) + ' 张截图；各次收尾累计认领 '
      + formatBytes(totals.bytes) + ' ≈ ' + formatTokens(totals.tokens) + '（每项只算一次）')
    pushed('')
    pushed('  时间          结果  截图  认领原文')
    void formatTokens
    const widest = report.items.reduce((max, item) => Math.max(max, item.summary.length), 0)
    for (const item of report.items.slice(-40)) {
      const summary = item.summary.length > 60 ? item.summary.slice(0, 57) + '...' : item.summary
      pushed('  ' + stamp(item.at) + '  ' + String(item.results).padStart(4) + '  ' + String(item.images).padStart(4)
        + '  ' + formatBytes(item.bytes).padStart(8) + '  ' + (item.origin === 'task-action' ? '[auto:' + item.taskAction + '] ' : '') + summary)
      void widest
    }
    if (report.items.length > 40) pushed('  …另有 ' + (report.items.length - 40) + ' 项更早，未列出')
  }
  pushed('')

  pushed('## 各通道')
  const last = report.requests.last
  if (last === null) {
    pushed('没有请求记录。')
  } else {
    pushed('最近一次请求（' + stamp(last.at) + '，' + (last.mode || report.mode) + '）：'
      + withCommas(last.bytesBefore) + ' B → ' + withCommas(last.bytesAfter) + ' B，省 '
      + formatBytes(last.saveBytes) + ' ≈ ' + formatTokens(last.saveTokens)
      + (last.images > 0 ? '（' + withCommas(last.images) + ' 张截图）' : ''))
    if (report.requests.maxSave !== null) {
      pushed('单次最大：' + formatBytes(report.requests.maxSave.saveBytes) + ' ≈ '
        + formatTokens(report.requests.maxSave.saveTokens) + '（' + stamp(report.requests.maxSave.at) + '）')
    }
    pushed('请求总数：' + withCommas(report.requests.total) + ' 次，其中 ' + withCommas(report.requests.withFold)
      + ' 次真的折了东西；推理通道折过 ' + withCommas(report.requests.withReasoning) + ' 次，单次最多 '
      + withCommas(report.requests.maxReasoningPerRequest) + ' 条')
  }
  if (report.skips !== null) {
    pushed('最近一次跳过原因：protected ' + report.skips.protectedSkipped + ' / tooSmall ' + report.skips.tooSmall
      + ' / referenced ' + report.skips.referencedSkipped + ' / error ' + report.skips.errorSkipped
      + ' / unknownTool ' + report.skips.unknownToolSkipped)
  }
  pushed('')

  pushed('## 还剩什么')
  if (report.pending === null) {
    pushed(report.requests.total === 0
      ? '没有待折的快照（这个会话还没出现过请求）。'
      : '没有待折快照：最近一次请求那条提醒通道什么都没报（要么折干净了，要么这一项还在门槛下）。')
  } else if (report.pending.boundaryLost === true) {
    pushed('上次快照（' + stamp(report.pending.at) + '）：边界已随历史重建消失；按最后一条真实用户消息之后恢复待折统计。')
  } else {
    pushed('最近待折（' + stamp(report.pending.at) + '，来自 ' + report.pending.source + '）：'
      + withCommas(report.pending.results) + ' 条结果'
      + (report.pending.images ? ' / ' + withCommas(report.pending.images) + ' 张截图' : '')
      + '，' + formatBytes(report.pending.bytes) + (report.pending.saveTokens > 0 ? ' ≈ ' + formatTokens(report.pending.saveTokens) : ''))
  }
  if (report.snooze !== null) pushed('静默：还剩 ' + withCommas(report.snooze.turns) + ' 轮（' + stamp(report.snooze.at) + ' 请求的）')
  pushed('')

  pushed('## 提醒转化')
  const conversion = report.conversion
  if (!conversion || conversion.total === 0) {
    pushed('没有 hint 记录：提醒一条也没发出。')
  } else {
    const rate = conversion.rate === null ? '-' : (conversion.rate * 100).toFixed(1) + '%'
    pushed('已发 ' + withCommas(conversion.total) + ' 条 hint → ' + conversion.window + ' 个请求内出现 mark 的 '
      + withCommas(conversion.converted) + ' 条（' + rate + '）；窗口外才有 mark 的 '
      + withCommas(conversion.late) + ' 条，至今没有后续 mark 的 ' + withCommas(conversion.withoutMark) + ' 条')
    pushed('口径：每条 hint 之后到下一个手动 mark 之间的 dispatch 数（0 = 下一动作就 fold_step）；只按审计日志的先后顺序，不推断模型主观注意力。' + (conversion.autoMarks > 0 ? ' 已排除 ' + conversion.autoMarks + ' 条任务动作自动 mark。' : ''))
    for (const item of conversion.items.slice(-20)) {
      const gap = item.requestsToMark === null ? '无后续 mark' : item.requestsToMark + ' 个请求后 mark (' + (item.converted ? '窗口内' : '窗口外') + ')'
      // 0.3.12: name the fixed wording (checkpoint / followup) when the log carries it;
      // older hint lines have no field and print exactly as before.
      const kind = typeof item.hintKind === 'string' ? ' [' + item.hintKind + ']' : ''
      pushed('  ' + stamp(item.at) + '  streak=' + item.streak + kind + ' 待折 ' + item.results + ' 条/' + formatBytes(item.bytes)
        + '  ' + gap)
    }
    if (conversion.items.length > 20) pushed('  …另有 ' + (conversion.items.length - 20) + ' 条更早的 hint，未列出')
  }
  pushed('')

  pushed('## 自检')
  for (const check of report.checks) {
    pushed((check.level === 'ok' ? '✔ ' : check.level === 'bad' ? '✖ ' : '⚠ ') + check.text)
  }
  return lines.join('\n')
}

/** Newest first, one line each: what a fresh window can pick from. */
export function listSessions(dir) {
  const out = []
  let names = []
  try {
    names = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of names) {
    // The plugin's own log is 'log-plugin-<hash>.jsonl' (sessionId 'plugin'); every other
    // 'log-*.jsonl' is a session. Matching on 'session-' instead would miss custom ids.
    if (!name.startsWith('log-') || name.startsWith('log-plugin-') || !name.endsWith('.jsonl')) continue
    const file = join(dir, name)
    let info
    try {
      info = statSync(file)
    } catch {
      continue
    }
    const marksFile = marksFileForLog(file)
    let itemCount = 0
    try {
      itemCount = readJsonlFile(marksFile).length
    } catch {
      itemCount = 0
    }
    out.push({ file, name, bytes: info.size, at: info.mtimeMs, items: itemCount })
  }
  out.sort((a, b) => b.at - a.at)
  return out
}

export function formatSessionList(dir, sessions) {
  if (sessions.length === 0) return '没有找到任何会话日志（目录：' + dir + '）'
  const lines = ['# 会话账本目录 · ' + dir, '（' + sessions.length + ' 个会话，新的在前）', '']
  for (const session of sessions.slice(0, 50)) {
    lines.push('  ' + stamp(session.at) + '  ' + String(session.items).padStart(3) + ' 项  '
      + String(Math.round(session.bytes / 1024)).padStart(6) + ' KB  ' + session.name)
  }
  if (sessions.length > 50) lines.push('  …另有 ' + (sessions.length - 50) + ' 个更早的')
  lines.push('', '用 { file: "<上面的文件名>" } 或 --file 看某一个的账本。')
  return lines.join('\n')
}

function insideDir(dir, value) {
  const root = resolve(dir)
  const target = resolve(root, String(value))
  if (target !== root && !target.startsWith(root + sep)) return null
  return target
}

/** Read both files for one session id and summarize. */
export function reportForSession({ dir, sessionId }) {
  const logFile = join(dir, logFileName(sessionId))
  const marksFile = join(dir, marksFileName(sessionId))
  return summarizeSession({
    sessionId,
    logFile,
    marksFile,
    events: readJsonlFile(logFile),
    marks: readJsonlFile(marksFile),
  })
}

/** Summarize a log file someone pointed at; its marks file is the sibling. */
export function reportFromLogFile(file) {
  const marksFile = marksFileForLog(file)
  return summarizeSession({
    sessionId: '',
    logFile: file,
    marksFile: marksFile,
    events: readJsonlFile(file),
    marks: marksFile ? readJsonlFile(marksFile) : [],
  })
}

/**
 * One entry point for the plugin tool and the CLI: resolve what was asked for, print it.
 * Never throws -- a ledger that kills a request would be worse than no ledger.
 */
export function handleReportRequest({ dir, args = {}, sessionId = '' } = {}) {
  try {
    const options = args && typeof args === 'object' ? args : {}
    if (options.list === true) {
      const sessions = listSessions(dir)
      return options.json === true ? JSON.stringify(sessions, null, 2) : formatSessionList(dir, sessions)
    }
    const requested = typeof options.session === 'string' && options.session.trim().length > 0
      ? options.session.trim() : null
    let report
    if (typeof options.file === 'string' && options.file.length > 0) {
      const file = insideDir(dir, options.file)
      if (file === null) {
        return 'sweep_report: 只能读插件存储目录里的文件（' + dir + '）；要跨目录请用 CLI 的 --file。'
      }
      report = reportFromLogFile(file)
    } else if (requested !== null) {
      report = reportForSession({ dir, sessionId: requested })
    } else if (typeof sessionId === 'string' && sessionId.length > 0) {
      report = reportForSession({ dir, sessionId })
    } else {
      return 'sweep_report: 拿不到当前会话 id，也没给 file。用 { list: true } 看有哪些会话日志。'
    }
    return options.json === true ? JSON.stringify(report, null, 2) : formatReport(report)
  } catch (error) {
    return 'sweep_report: 读取失败：' + String(error?.message ?? error)
  }
}
