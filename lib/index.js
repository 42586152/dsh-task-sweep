/**
 * dsh-task-sweep: the plugin entry.
 *
 * Until 0.3.0, apply() was one 1128-line body that registered four surfaces
 * (system prompt, fold_step, sweep_report, llm/stream) and shared eighteen
 * closures over the session state in between. Nothing here was wrong per se, but
 * the file gave a reader no way to tell "which part does what" and no place to
 * switch a part off.
 *
 * apply() is now assembly only: build one runtime, then hand it to one feature
 * module per surface. Each feature module takes (ctx, rt) and owns its own
 * registration; none of them reaches for module-level state.
 */
import { Config } from './config.js'
import { createRuntime } from './runtime.js'
import { registerFinishTask } from './features/finish-task.js'
import { registerPrompt } from './features/prompt.js'
import { registerReport } from './features/report.js'
import { registerStream } from './features/stream.js'
import { registerFoldOnTask } from './features/fold-on-task.js'
import { NAME } from './meta.js'

export const name = NAME

/**
 * The switches the plugin's settings page (插件组件页) renders.
 *
 * Only the three fold channels are here, on purpose. Folding is the one thing this
 * plugin does; the other twenty-odd keys are tuning knobs for a channel (how many
 * results stay recent, when a spill file expires, how loudly the reminder nags).
 * Exposing those as switches would be a settings page full of controls that no one
 * wants to flip, and flipping one badly breaks folding in a way that is hard to see.
 * They stay in cordis.patch.yml, where they were always set.
 *
 * The schema itself lives in ./config.js: it is hand-written in the Standard
 * Schema shape, because a plugin under E:\dsh\plugins cannot import a value from
 * @deepseek-ai/* (those resolve only inside the profile, and a failed import takes
 * the plugin down at load time). validate() keeps every key it does not know, so
 * declaring three switches does not strip the rest of the yml config: apply() still
 * reads every key resolveConfig() knows. All three default to true, which is exactly
 * the behaviour 0.2.7 had.
 */
export { Config }

/** The surfaces, in registration order. The task-action adapter is opt-in via config. */
const FEATURES = [registerPrompt, registerFinishTask, registerReport, registerStream, registerFoldOnTask]

export function apply(ctx, config) {
  const rt = createRuntime(ctx, config)
  for (const feature of FEATURES) feature(ctx, rt)
}
