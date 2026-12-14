// Config lives in ~/.claude/channels/slack-multiplayer/.env (same convention as the
// official Telegram/Discord channels). Real environment variables win.

import { readFileSync, mkdirSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

export const STATE_DIR =
  process.env.SLACK_MP_STATE_DIR ??
  join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'channels', 'slack-multiplayer')
export const ENV_FILE = join(STATE_DIR, '.env')
export const LOG_FILE = join(STATE_DIR, 'server.log')

export function loadEnvFile(path = ENV_FILE) {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return
  }
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/)
    if (!m) continue
    let v = m[2]
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
    if (process.env[m[1]] === undefined) process.env[m[1]] = v
  }
}

export interface Config {
  botToken?: string
  appToken?: string
  /** Channel used by /share when none is given. */
  defaultChannel?: string
  /** The host's Slack member ID: always allowed, the only one who can approve tools or invite people. */
  hostUser?: string
}

export function readConfig(): Config {
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 })
  loadEnvFile()
  return {
    botToken: process.env.SLACK_BOT_TOKEN || undefined,
    appToken: process.env.SLACK_APP_TOKEN || undefined,
    defaultChannel: process.env.SLACK_DEFAULT_CHANNEL || undefined,
    hostUser: process.env.SLACK_HOST_USER || undefined,
  }
}

export function missingConfig(c: Config): string[] {
  const missing: string[] = []
  if (!c.botToken) missing.push('SLACK_BOT_TOKEN')
  if (!c.appToken) missing.push('SLACK_APP_TOKEN')
  if (!c.hostUser) missing.push('SLACK_HOST_USER')
  return missing
}
