// Inbound Slack messages only reach Claude if the session was started with this
// plugin enabled as a channel. MCP gives the server no way to ask, so look at the
// command line of the `claude` process we run under.

import { spawnSync } from 'child_process'
import { readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

export const PLUGIN_SPEC = 'plugin:multiplayer@agent2multiplayer'
export const LAUNCH_COMMAND = `claude --dangerously-load-development-channels ${PLUGIN_SPEC}`

function procInfo(pid: number): { ppid: number; args: string } | undefined {
  const r = spawnSync('ps', ['-o', 'ppid=,args=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 })
  const m = r.stdout?.trim().match(/^(\d+)\s+(.*)$/s)
  return m ? { ppid: Number(m[1]), args: m[2] } : undefined
}

let cachedArgs: string | null | undefined

/** Command line of the `claude` process this server runs under, if we can find it. */
export function claudeArgs(): string | undefined {
  if (cachedArgs !== undefined) return cachedArgs ?? undefined
  cachedArgs = null
  let pid = process.ppid
  for (let depth = 0; depth < 6 && pid > 1; depth++) {
    const info = procInfo(pid)
    if (!info) break
    const args = info.args
    if (/(^|\/)claude(\s|$)/.test(args.split(/\s+/)[0]) || /\bclaude(\.js)?\s/.test(args)) {
      cachedArgs = args
      break
    }
    pid = info.ppid
  }
  return cachedArgs ?? undefined
}

/** True/false if we found the parent `claude` process, undefined if we couldn't tell. */
export function channelEnabled(): boolean | undefined {
  if (process.env.SLACK_MP_ASSUME_CHANNEL === '1') return true
  const args = claudeArgs()
  if (args === undefined) return undefined
  const flag = args.search(/--(dangerously-load-development-)?channels\b/)
  return flag >= 0 && /\bmultiplayer\b/.test(args.slice(flag))
}

/** Whether this session continues an earlier conversation (--continue / --resume). */
export function resumedConversation(): boolean {
  return /\s(--continue|-c|--resume|-r)(\s|=|$)/.test(' ' + (claudeArgs() ?? '') + ' ')
}

/** `claude-mp` if the user's shell has that alias (setup offers it), else the full command. */
export function suggestedLaunch(): string {
  const shell = (process.env.SHELL ?? '').split('/').pop()
  const rcs =
    process.env.SLACK_MP_RC_FILE ? [process.env.SLACK_MP_RC_FILE]
    : shell === 'zsh' ? ['.zshrc']
    : shell === 'bash' ? ['.bashrc', '.bash_profile']
    : shell === 'fish' ? ['.config/fish/config.fish']
    : []
  for (const rc of rcs) {
    try {
      const text = readFileSync(rc.startsWith('/') ? rc : join(homedir(), rc), 'utf8')
      if (/^\s*alias\s+claude-mp[= ]/m.test(text)) return 'claude-mp'
    } catch {}
  }
  return LAUNCH_COMMAND
}

/** The permission mode the session was launched with, if the flags say. */
export function launchPermissionMode(): string | undefined {
  const args = claudeArgs() ?? ''
  if (/--dangerously-skip-permissions\b/.test(args)) return 'bypassPermissions'
  return args.match(/--permission-mode[ =](\S+)/)?.[1]
}
