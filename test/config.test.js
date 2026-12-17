import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Config } from '../lib/config.js'
import { VERSION } from '../lib/meta.js'
import { resolveConfig } from '../lib/rewrite.js'

// 0.3.0: the settings page is the Host's auto-generated one. It renders exactly the
// fields marked volatile, so these tests pin both the page (3 toggles) and the YAML
// contract (every other key survives validation untouched).

const standard = () => Config['~standard']
const tree = () => JSON.parse(JSON.stringify(Config))

test('the page offers exactly the three fold channels', () => {
  const fields = tree().dict
  assert.deepEqual(Object.keys(fields).sort(), ['foldReasoning', 'foldToolArgs', 'foldToolOutput'])
  for (const [name, field] of Object.entries(fields)) {
    assert.equal(field.type, 'boolean', name + ' is a switch')
    assert.equal(field.meta.volatile, true, name + ' applies without a reload')
    assert.equal(field.meta.default, true, name + ' defaults to on (unchanged behaviour)')
    assert.equal(typeof field.meta.description, 'string', name + ' explains itself')
    assert.ok(field.meta.description.length > 8, name + ' has a real description')
  }
})

test('the schema speaks the Standard Schema interface the loader validates with', () => {
  assert.equal(typeof standard().validate, 'function')
  assert.equal(standard().version, 1)
})

test('validation preserves every key the page does not show', () => {
  const yaml = { mode: 'apply', minBytes: 1024, protectTools: ['read'], foldReasoning: false, futureKey: 'kept' }
  const out = standard().validate(yaml)
  assert.equal(out.value.mode, 'apply')
  assert.equal(out.value.minBytes, 1024)
  assert.deepEqual(out.value.protectTools, ['read'])
  assert.equal(out.value.futureKey, 'kept', 'an unknown key must not be dropped')
  // The switch is kept, as a live reference the Host can write through.
  assert.equal(out.value.foldReasoning.get(), false, 'the switch itself is kept')
})

test('a non-boolean switch value is refused with an issue, not silently coerced', () => {
  const out = standard().validate({ foldToolOutput: 'no' })
  assert.ok(Array.isArray(out.issues) && out.issues.length === 1)
  assert.match(out.issues[0].message, /foldToolOutput/)
})

test('an empty config means every channel is on', () => {
  const out = standard().validate(undefined)
  const cfg = resolveConfig(out.value)
  assert.equal(cfg.foldReasoning, true)
  assert.equal(cfg.foldToolOutput, true)
  assert.equal(cfg.foldToolArgs, true)
})

test('a switch that is off reaches resolveConfig as off', () => {
  const out = standard().validate({ foldToolOutput: false })
  assert.equal(resolveConfig(out.value).foldToolOutput, false)
})

test('the folded-away duplicate defaults for the other channels never appear as switches', () => {
  const keys = Object.keys(tree().dict)
  for (const hidden of ['mode', 'minBytes', 'protectTools', 'keepRecentImages', 'hintShowSaving']) {
    assert.ok(!keys.includes(hidden), hidden + ' stays a YAML-only setting')
  }
})

test('0.3.10: the reported VERSION matches package.json', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(VERSION, pkg.version)
  assert.equal(VERSION, '0.3.10')
})
