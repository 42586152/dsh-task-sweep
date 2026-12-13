import { SECTION_NAME, SECTION_ORDER, CONTEXT_NAME, CONTEXT_ORDER, SECTION_TEXT, SECTION_TEXT_OBSERVE } from '../meta.js'

export function registerPrompt(ctx, rt) {
  const { cfg, pluginLog, contextText } = rt
  try {
    ctx.inject(['systemPrompt'], (scope) => {
      try {
        const prompt = scope?.systemPrompt
        if (!prompt || typeof prompt.section !== 'function') return
        // cfg is resolved once at mount, so this is a per-session constant: no flip-flop,
        // no rewritten runtime-context snapshot (the 0.1.15 warning was about prompt.context).
        const section = cfg.mode === 'observe' ? SECTION_TEXT_OBSERVE : SECTION_TEXT
        prompt.section({ name: SECTION_NAME, order: SECTION_ORDER, text: section })
        // 0.1.15: off unless asked for. A section that appears and disappears with every
        // fold rewrites the runtime-context snapshot, and that snapshot is re-sent whole.
        if (cfg.contextReminder === true && typeof prompt.context === 'function') {
          prompt.context({ name: CONTEXT_NAME, order: CONTEXT_ORDER, text: contextText })
        }
      } catch (error) {
        pluginLog.warn('register system prompt', error)
      }
    })
  } catch (error) {
    pluginLog.warn('inject systemPrompt', error)
  }
}

