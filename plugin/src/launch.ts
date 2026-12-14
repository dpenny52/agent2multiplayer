// Inbound Slack messages only reach Claude if the session was started with this
// plugin enabled as a channel. MCP gives the server no way to ask, so look at the
// command line of the `claude` process we run under.

import { spawnSync } from 'child_process'

export const PLUGIN_SPEC = 'plugin:multiplayer@agent2multiplayer'
export const LAUNCH_COMMAND = `claude --dangerously-load-development-channels ${PLUGIN_SPEC}`

function procInfo(pid: number): { ppid: number; args: string } | undefined {
  const r = spawnSync('ps', ['-o', 'ppid=,args=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 })
  const m = r.stdout?.trim().match(/^(\d+)\s+(.*)$/s)
  return m ? { ppid: Number(m[1]), args: m[2] } : undefined
}

/** True/false if we found the parent `claude` process, undefined if we couldn't tell. */
export function channelEnabled(): boolean | undefined {
  if (process.env.SLACK_MP_ASSUME_CHANNEL === '1') return true
  let pid = process.ppid
  for (let depth = 0; depth < 6 && pid > 1; depth++) {
    const info = procInfo(pid)
    if (!info) return undefined
    const args = info.args
    if (/(^|\/)claude(\s|$)/.test(args.split(/\s+/)[0]) || /\bclaude(\.js)?\s/.test(args)) {
      const flag = args.search(/--(dangerously-load-development-)?channels\b/)
      return flag >= 0 && /\bmultiplayer\b/.test(args.slice(flag))
    }
    pid = info.ppid
  }
  return undefined
}
