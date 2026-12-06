/**
 * text.js + the summary path: never let a lone surrogate reach the session history.
 *
 * MEASURED FAILURE (2026-12-06, BUG-REPORT-20261206-lone-surrogate.md): a finish_task
 * summary was cut with rawSummary.slice(0, 300). Code units, not characters — so when
 * code unit 300 happened to be the first half of an emoji, the mark stored a lone high
 * surrogate. That summary is written back into the outgoing history as
 * '[已完成] <summary>', JSON.stringify happily emits it as \\ud83d, and the endpoint
 * answered 400 to every later request of that session. The session never healed by
 * itself: the broken character was in its history.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../lib/index.js'
import { createMarkStore } from '../lib/marks.js'
import { sweptText } from '../lib/rewrite.js'
import {
  clampText,
  hasLoneSurrogate,
  sanitizeLoneSurrogates,
  sliceCodeUnitsSafe,
} from '../lib/text.js'

const HIGH = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/
const LOW = /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const astral = [0x1f512, 0x1f600, 0x20000, 0xe0001, 0x1d11e]

const textBlock = (value) => ({ type: 'text', text: value })

/** Exactly the shape that broke: the cut point lands inside a surrogate pair. */
const brokenSummary = 'a'.repeat(299) + '\u{1F512}' + 'tail'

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
    content: [textBlock('some output')],
  },
]

function mount(config) {
  const tools = new Map()
  const ctx = {
    logger: { warn: () => {} },
    on: () => () => {},
    inject(deps, callback) {
      const scope = {}
      if (deps.includes('tools')) scope.tools = { register: (d) => tools.set(d.name, d) }
      if (deps.includes('systemPrompt')) {
        scope.systemPrompt = { section: () => () => {}, context: () => () => {} }
      }
      callback(scope)
    },
  }
  apply(ctx, config || {})
  return { tools }
}

const newDir = () => mkdtempSync(join(tmpdir(), 'task-sweep-surrogate-'))

function readJsonl(path) {
  const out = []
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line))
    } catch {
      // half-written last line: the real loader skips it too
    }
  }
  return out
}

const marksFileFor = (dir) => join(dir, readdirSync(dir).find((n) => n.startsWith('marks-') && n.endsWith('.jsonl')))

// ---------------------------------------------------------------------------
// the helpers

test('sliceCodeUnitsSafe drops the dangling half instead of keeping it', () => {
  const cut = sliceCodeUnitsSafe(brokenSummary, 300)
  assert.equal(hasLoneSurrogate(cut), false, 'no lone surrogate survives the cut')
  assert.equal(cut.length, 299, 'one whole character is dropped, not half of it')
  assert.equal(cut, 'a'.repeat(299))
})

test('the raw slice really did break, so this is not a test of nothing', () => {
  const raw = brokenSummary.slice(0, 300)
  assert.equal(raw.charCodeAt(raw.length - 1), 0xd83d, 'code unit 300 is a lone high surrogate')
  assert.ok(HIGH.test(raw), 'which is exactly the bug')
})

test('JSON round-trip of a safe slice always parses, for every astral character', () => {
  for (const cp of astral) {
    const ch = String.fromCodePoint(cp)
    const pairUnits = ch.length
    assert.equal(pairUnits, 2, 'every astral character is a surrogate pair')
    for (let n = 1; n <= 6; n += 1) {
      // limit n+1 lands INSIDE the pair: the character must be dropped whole.
      const cut = sliceCodeUnitsSafe('x'.repeat(n) + ch + 'y', n + 1)
      assert.equal(hasLoneSurrogate(cut), false, 'cp ' + cp.toString(16) + ' n=' + n)
      assert.equal(cut, 'x'.repeat(n), 'half a character is not kept')
      assert.doesNotThrow(() => JSON.parse(JSON.stringify({ text: cut })))

      // limit n+2 is an exact fit: the whole character must survive.
      const fit = sliceCodeUnitsSafe('x'.repeat(n) + ch + 'y', n + pairUnits)
      assert.equal(fit, 'x'.repeat(n) + ch, 'an exact fit keeps the character whole')
      assert.equal(hasLoneSurrogate(fit), false)
    }
  }
})

test('sliceCodeUnitsSafe leaves short text and exact fits untouched', () => {
  assert.equal(sliceCodeUnitsSafe('short', 300), 'short')
  assert.equal(sliceCodeUnitsSafe('\u{1F512}', 2), '\u{1F512}', 'an exact pair fit is not a cut')
  assert.equal(sliceCodeUnitsSafe('', 300), '')
  assert.equal(sliceCodeUnitsSafe(null, 300), '')
  assert.equal(sliceCodeUnitsSafe('abc', 0), '')
})

test('sanitizeLoneSurrogates repairs both halves and leaves real text alone', () => {
  const high = String.fromCharCode(0xd83d)
  const low = String.fromCharCode(0xdc00)
  assert.equal(sanitizeLoneSurrogates('a' + high + 'b'), 'a\uFFFDb')
  assert.equal(sanitizeLoneSurrogates('a' + low + 'b'), 'a\uFFFDb')
  assert.equal(sanitizeLoneSurrogates('ok \u{1F512} ok'), 'ok \u{1F512} ok', 'a real pair is not touched')
  assert.equal(sanitizeLoneSurrogates(''), '')
  assert.equal(hasLoneSurrogate('ok'), false)
  assert.equal(hasLoneSurrogate('a' + high), true)
})

test('clampText cuts then scrubs, and is idempotent', () => {
  const once = clampText(brokenSummary, 300)
  assert.equal(hasLoneSurrogate(once), false)
  assert.equal(clampText(once, 300), once, 'a second pass changes nothing')
  assert.equal(clampText('a'.repeat(10), 5), 'aaaaa')
})

// ---------------------------------------------------------------------------
// the real path: finish_task -> mark file -> rewritten history

test('a summary cut inside an emoji never reaches the mark file as a lone surrogate', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'observe' })
  const list = messages()
  const reply = await host.tools.get('finish_task').execute(
    { summary: brokenSummary },
    { agent: { id: 's-sx', session: { id: 's-sx', deriveMessages: () => list } } },
  )

  const mark = readJsonl(marksFileFor(dir))[0]
  assert.equal(hasLoneSurrogate(mark.summary), false, 'the stored summary is clean')
  assert.equal(mark.summary, 'a'.repeat(299), 'and it is the character-safe prefix')
  assert.equal(hasLoneSurrogate(reply), false, 'the receipt the model reads is clean too')
  assert.equal(reply.includes(String.fromCharCode(0xd83d)), false)

  // The file itself must be valid UTF-8: a lone surrogate has no UTF-8 encoding.
  const bytes = readFileSync(marksFileFor(dir))
  assert.equal(bytes.includes(Buffer.from([0xef, 0xbf, 0xbd])), false, 'no replacement char was needed')
  assert.doesNotThrow(() => new TextDecoder('utf-8', { fatal: true }).decode(bytes), 'file is valid UTF-8')
})

test('a summary with an intact emoji keeps it whole', async () => {
  const dir = newDir()
  const host = mount({ logDir: dir, mode: 'observe' })
  const list = messages()
  const summary = '\u{1F512} 锁好了 ' + 'x'.repeat(288) + '\u{1F600}'
  await host.tools.get('finish_task').execute(
    { summary },
    { agent: { id: 's-keep', session: { id: 's-keep', deriveMessages: () => list } } },
  )
  const mark = readJsonl(marksFileFor(dir))[0]
  assert.equal(hasLoneSurrogate(mark.summary), false)
  assert.ok(mark.summary.startsWith('\u{1F512} 锁好了'), 'leading emoji untouched')
})

test('sweptText scrubs a lone surrogate that already reached the mark', () => {
  const high = String.fromCharCode(0xd83d)
  const out = sweptText('a' + high + 'b', null)
  assert.equal(hasLoneSurrogate(out), false, 'the history text is the last line of defence')
  assert.equal(out, sweptText('a\uFFFDb', null))
})

test('the marks loader heals a summary written by the buggy version', () => {
  const dir = newDir()
  const lone = 'a'.repeat(299) + String.fromCharCode(0xd83d)
  const bad = { v: 1, sessionId: 's-old', at: 1, summary: lone, keep: false, resultKeys: ['c1'] }
  writeFileSync(marksFileFor_direct(dir), JSON.stringify(bad) + '\n', 'utf8')

  // On disk the lone surrogate is the ESCAPE \ud83d, and JSON.parse turns it back into a
  // lone surrogate — which is what then went into the history. Both halves are checked so
  // this test is provably exercising a real repair and not an empty file.
  const onDisk = readFileSync(marksFileFor_direct(dir), 'utf8')
  assert.ok(onDisk.includes('\\ud83d'), 'the file carries the escape the buggy version wrote')
  assert.equal(hasLoneSurrogate(JSON.parse(onDisk.trim()).summary), true, 'which parses back into a lone surrogate')

  const store = createMarkStore({ dir })
  const latest = store.latest('s-old')
  assert.ok(latest, 'the mark is still loaded')
  assert.equal(hasLoneSurrogate(latest.summary), false, 'repaired on load: the session can continue')
  assert.equal(latest.summary, 'a'.repeat(299) + '\uFFFD')
  assert.deepEqual(latest.resultKeys, ['c1'], 'keys are untouched')
})

function marksFileFor_direct(dir) {
  return join(dir, 'marks-s-old-00000000.jsonl')
}
