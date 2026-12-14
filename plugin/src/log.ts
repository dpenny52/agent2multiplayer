// Logging goes to stderr (stdout is the MCP transport) and to a file, since
// stderr from an MCP server is hard to see while a Claude Code session runs.

import { appendFileSync, mkdirSync } from 'fs'
import { dirname } from 'path'
import { inspect } from 'util'

let logFile: string | undefined

export function setLogFile(path: string) {
  logFile = path
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  } catch {}
}

export function log(...args: unknown[]) {
  const line =
    new Date().toISOString() +
    ' [' + process.pid + '] ' +
    args.map(a => (typeof a === 'string' ? a : inspect(a, { depth: 4, breakLength: Infinity }))).join(' ') +
    '\n'
  process.stderr.write(line)
  if (logFile) {
    try {
      appendFileSync(logFile, line)
    } catch {}
  }
}
