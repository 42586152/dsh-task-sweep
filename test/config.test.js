import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { Config } from '../lib/config.js'
import { VERSION } from '../lib/meta.js'
import { resolveConfig } from '../lib/rewrite.js'

// 0.3.0: the settings page is the Host's auto-generated one. It renders exactly the
// fields marked volatile, so these tests pin both the page (3 toggles) and the YAML
// contract (every other key survives validation untouched).

const standard = () => Config['~standard']
const tree = () => JSON.parse(JSON.stringify(Config))

test('the page offers the three fold channels plus the default-off task-action switch', () => {
  const fields = tree().dict
  assert.deepEqual(Object.keys(fields).sort(), ['foldOnTaskAction', 'foldReasoning', 'foldToolArgs', 'foldToolOutput'])
  for (const [name, field] of Object.entries(fields)) {
    assert.equal(field.type, 'boolean', name + ' is a switch')
    assert.equal(field.meta.volatile, true, name + ' applies without a reload')
    assert.equal(typeof field.meta.description, 'string', name + ' explains itself')
    assert.ok(field.meta.description.length > 8, name + ' has a real description')
    assert.equal(field.meta.default, name === 'foldOnTaskAction' ? false : true, name + ' keeps its old default')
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
  assert.equal(cfg.foldOnTaskAction, false, 'new task-action automation is opt-in even for an absent key')
})

test('0.3.14 candidate: task-action switch is live and only an explicit boolean true enables it', () => {
  const out = standard().validate({})
  assert.equal(out.value.foldOnTaskAction.get(), false)
  const write = Symbol.for('cosmokit.volatile.write')
  out.value.foldOnTaskAction[write](true)
  assert.equal(resolveConfig(out.value).foldOnTaskAction, true, 'a live flip reaches resolveConfig')
  out.value.foldOnTaskAction[write](false)
  assert.equal(resolveConfig(out.value).foldOnTaskAction, false)
  assert.equal(resolveConfig({ foldOnTaskAction: true }).foldOnTaskAction, true)
  for (const bad of ['true', 1, {}]) {
    const refused = standard().validate({ foldOnTaskAction: bad })
    assert.equal(refused.issues?.[0]?.message, 'foldOnTaskAction must be a boolean')
  }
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

test('0.3.14 candidate: the reported VERSION matches package.json', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(VERSION, pkg.version)
  assert.equal(VERSION, '0.3.14')
})

test('0.3.14 candidate: the settings UI renders the task-action switch off and toggles it live', async () => {
  let factory
  const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  runInNewContext(code, { window: { __ModuleLoader__: { load(entry) { factory = entry.factory } } } })
  assert.equal(typeof factory, 'function')
  let snapshot = { status: 'ready', writable: true, revision: 7, value: { foldReasoning: true, foldToolOutput: true, foldToolArgs: true, foldOnTaskAction: false } }
  const calls = []
  const React = {
    createElement(type, props, ...children) { return { type, props: props || {}, children } },
    useState(value) { return [value, () => {}] },
    useSyncExternalStore() { return snapshot },
  }
  const exported = factory((name) => { if (name === 'react') return React; throw new Error('unexpected require ' + name) })
  let registration = null
  exported.apply({ slots: { inject(_name, generator) { const first = generator().next().value; registration = first; }, register(def, component) { return { def, component } } } })
  assert.equal(typeof registration.component, 'function')
  const form = { state: snapshot, getSnapshot: () => snapshot, subscribe: () => () => {}, mutate: async (ops, revision) => { calls.push({ ops, revision }); return true } }
  let tree = registration.component({ view: 'page', form })
  // RowConfig renders SettingsPage: unwrap functional elements until we get the concrete tree (no DOM).
  while (typeof tree.type === 'function') tree = tree.type(tree.props)
  const switches = []
  const visit = (node) => { if (!node || typeof node !== 'object') return; if (Array.isArray(node)) { node.forEach(visit); return } if (typeof node.type === 'function') { visit(node.type(node.props)); return } if (node.type === 'button' && node.props.role === 'switch') switches.push(node); (node.children || []).forEach(visit) }
  visit(tree)
  assert.equal(switches.length, 4)
  const taskSwitch = switches.find((node) => node.props['aria-label'].includes('按任务完成自动折（Deep PTC）'))
  assert.ok(taskSwitch, 'the settings page offers the new switch')
  assert.equal(taskSwitch.props['aria-checked'], 'false', 'it renders off by default in the UI')
  taskSwitch.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(JSON.stringify(calls), JSON.stringify([{ ops: [{ op: 'set', path: ['foldOnTaskAction'], value: true }], revision: 7 }]), 'clicking it writes true through the Host form')
})
