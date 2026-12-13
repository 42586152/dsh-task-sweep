#!/usr/bin/env node
/**
 * sweep-report -- CLI for the handoff ledger (0.2.6, plan task 7).
 *
 * Same code the plugin tool runs, so the numbers cannot differ between "ask in the
 * session" and "look at it from a shell". Read-only either way.
 *
 * Usage:
 *   sweep-report                      list the sessions that have an audit log
 *   sweep-report --session <id>       ledger for one session id
 *   sweep-report --file <log.jsonl>   ledger for a log file (anywhere on disk)
 *   sweep-report --last               ledger for the most recently active session
 *   sweep-report --json               machine-readable output
 *   sweep-report --dir <path>         storage dir (default: $DSH_HOME/storages/task-sweep)
 */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { formatReport, formatSessionList, listSessions, reportForSession, reportFromLogFile } from '../lib/report.js'

function defaultDir() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'storages', 'task-sweep')
}

function parseArgs(argv) {
  const out = { json: false, list: false, last: false, dir: '', session: '', file: '', help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const take = () => {
      const next = argv[index + 1]
      index += 1
      return typeof next === 'string' ? next : ''
    }
    if (arg === '--json') out.json = true
    else if (arg === '--list') out.list = true
    else if (arg === '--last') out.last = true
    else if (arg === '--dir') out.dir = take()
    else if (arg === '--session') out.session = take()
    else if (arg === '--file') out.file = take()
    else if (arg === '--help' || arg === '-h') out.help = true
  }
  return out
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const dir = args.dir.length > 0 ? resolve(args.dir) : defaultDir()
  if (args.help) {
    process.stdout.write('sweep-report [--list] [--last] [--session <id>] [--file <log.jsonl>] [--dir <path>] [--json]\n')
    return 0
  }
  if (args.file.length > 0) {
    const report = reportFromLogFile(resolve(args.file))
    process.stdout.write((args.json ? JSON.stringify(report, null, 2) : formatReport(report)) + '\n')
    return 0
  }
  if (args.session.length > 0) {
    const report = reportForSession({ dir, sessionId: args.session })
    process.stdout.write((args.json ? JSON.stringify(report, null, 2) : formatReport(report)) + '\n')
    return 0
  }
  const sessions = listSessions(dir)
  if (args.list || !args.last) {
    process.stdout.write((args.json ? JSON.stringify(sessions, null, 2) : formatSessionList(dir, sessions)) + '\n')
    return 0
  }
  if (sessions.length === 0) {
    process.stdout.write(formatSessionList(dir, sessions) + '\n')
    return 0
  }
  const report = reportFromLogFile(sessions[0].file)
  process.stdout.write((args.json ? JSON.stringify(report, null, 2) : formatReport(report)) + '\n')
  return 0
}

process.exitCode = main()
