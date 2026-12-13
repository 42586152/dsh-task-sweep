import { handleReportRequest } from '../report.js'
import { textBlocks } from '../meta.js'

export function registerReport(ctx, rt) {
  const { dir, pluginLog } = rt
  // -------------------------------------------------------------------------
  // Handoff ledger (0.2.6, plan task 7): what this session folded, what each channel
  // saved, what is still pending -- so the next window opens with numbers instead of a
  // 300 KB audit log. Deliberately NOT resident: it is consulted at handoff, not every
  // request, and a resident schema would cost every request to save nothing.
  // -------------------------------------------------------------------------
  try {
    ctx.inject(['tools'], (scope) => {
      scope.tools.register({
        name: 'sweep_report',
        description:
        'Read-only ledger of what this session collapsed, what each channel saved and what is still '
        + 'pending (from the audit log + marks files the plugin wrote). Call it at handoff time to start '
        + 'the next window from numbers; it changes nothing. Use { list: true } to see every session log.',
        parameters: {
          type: 'object',
          properties: {
            list: {
              type: 'boolean',
              description: 'List every session that has an audit log, newest first. Default false.',
            },
            session: {
              type: 'string',
              description: 'Session id to report on. Omit for the current session.',
            },
            file: {
              type: 'string',
              description: 'A log file name inside the plugin storage dir (as shown by { list: true }).',
            },
            json: {
              type: 'boolean',
              description: 'Raw JSON instead of the readable text. Default false.',
            },
          },
          additionalProperties: false,
        },
        isConcurrencySafe: () => true,
        output: {
          schema: { type: 'string' },
          render: (_args, value) => textBlocks(value ?? ''),
        },
        async execute(args, exec) {
          const session = exec?.agent?.session
          const sessionId = typeof session?.id === 'string' ? session.id : ''
          return handleReportRequest({ dir, args, sessionId })
        },
      })
    })
  } catch (error) {
    pluginLog.warn('register sweep_report', error)
  }
}

