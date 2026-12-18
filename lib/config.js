/**
 * The plugin's configuration surface: the three fold channels plus the opt-in
 * task-action automation switch.
 *
 * A third-party plugin under E:\dsh\plugins cannot import any @deepseek-ai/*
 * value: those resolve only from the profile's own node_modules, and a static
 * import that fails takes the whole plugin down at load time. So the schema is
 * written by hand in the Standard Schema shape the Host already consumes:
 *   - '~standard'.validate(value)  -> { value } or { issues: [...] }
 *   - toJSON()                     -> the JSON tree the settings page renders
 *   - meta.volatile                -> the field may be applied without a reload
 *
 * Only volatile fields reach the generated page (the Host projects a page from
 * the volatile form, so a field without that flag is not offered as a toggle).
 * Every other key in cordis.patch.yml stays a plain YAML setting: it is still
 * handed to apply() untouched, it simply has no switch on the page.
 *
 * validate() must PRESERVE unknown keys. It is the value that becomes the
 * effective config, so dropping a key here would silently reset a setting the
 * operator wrote in YAML.
 */

/** The Host's shared reference key: a registered symbol, so no import is needed. */
const WRITE = Symbol.for('cosmokit.volatile.write')

/**
 * A live reference to one switch.
 *
 * The Host keeps the value here and hands the ref into the config, so flipping the
 * switch on the settings page lands in `ref.get()` without reloading the plugin:
 * `updateVolatile()` calls `ref[WRITE](newValue)` on the ref it already holds.
 * `Symbol.for` is process-wide, which is exactly how the Host finds it.
 * @param value - the initial boolean.
 * @returns a frozen reference the Host can both read and update.
 */
function live(value) {
  let current = value
  return Object.freeze({
    get: () => current,
    [WRITE](next) { current = next },
  })
}

/** One switch: a boolean the page can flip, applied without a reload. */
function toggle(description, initial = true) {
  return { type: 'boolean', meta: { volatile: true, default: initial, description } }
}

/** Detach a descriptor tree; the Host mutates its validation copy in place. */
function descriptor(field) {
  return {
    type: field.type,
    meta: { ...field.meta },
    ...(field.inner ? { inner: descriptor(field.inner) } : {}),
    ...(field.dict
      ? { dict: Object.fromEntries(Object.entries(field.dict).map(([key, value]) => [key, descriptor(value)])) }
      : {}),
    toJSON() { return JSON.parse(JSON.stringify({ ...this, toJSON: undefined })) },
  }
}

const DICT = {
  foldReasoning: toggle('折思考：把已完成项的思考过程替换成一行摘要，降低每次请求体积。'),
  foldToolOutput: toggle('折工具输出：把已完成项的工具结果（截图最占体积）替换成一行摘要，降低每次请求体积。'),
  foldToolArgs: toggle('折工具输入：把已完成项里 run_code 的程序正文替换成 [_swept] 占位。'),
  foldOnTaskAction: toggle('按任务完成自动折（Deep PTC）：任务 action=progress/complete 成功时，用已有证据或完成摘要自动折此前的结果。默认关。', false),
}

const CHANNELS = Object.freeze(Object.keys(DICT))

export const Config = Object.assign(descriptor({ type: 'object', dict: DICT }), {
  '~standard': {
    version: 1,
    vendor: 'dsh-task-sweep',
    /**
     * Coerce the three switches to booleans and keep every other key verbatim.
     * An absent switch means "on": that is the behaviour every existing install
     * already has, so declaring the schema must never change what a session does.
     * @param value - the raw configuration the Host proposes.
     * @returns the accepted configuration, or the reasons it was refused.
     */
    validate(value) {
      if (value === undefined || value === null) return { value: {} }
      if (typeof value !== 'object' || Array.isArray(value)) {
        return { issues: [{ message: 'config must be an object' }] }
      }
      const next = { ...value }
      for (const key of CHANNELS) {
        const raw = next[key]
        // A live field arrives as a reference to its own stored value; read through it so a
        // repeat validation (after a live write) sees the boolean, not the wrapper.
        const plain = raw !== null && typeof raw === 'object' && typeof raw.get === 'function'
          ? raw.get()
          : raw
        if (plain !== undefined && typeof plain !== 'boolean') {
          return { issues: [{ message: String(key) + ' must be a boolean' }] }
        }
        // Each switch becomes a live reference, including one the operator never wrote:
        // an absent key still needs an editable slot, or the page would show no toggle.
        // The initial value is the schema's default: channels on, auto-task off.
        next[key] = live(plain === undefined ? DICT[key].meta.default : plain)
      }
      return { value: next }
    },
  },
})

export default Config
