// Thin wrapper over Slack's Web API + Socket Mode. Both SDKs log to the console
// by default, which would corrupt the MCP stdio transport, so they get our logger.

import { WebClient, LogLevel, type Logger } from '@slack/web-api'
import { SocketMode, type Envelope } from './socket.ts'
import { log } from './log.ts'
import { writeFileSync } from 'fs'

function makeLogger(name: string): Logger {
  let level = LogLevel.WARN
  const order = [LogLevel.ERROR, LogLevel.WARN, LogLevel.INFO, LogLevel.DEBUG]
  const at = (l: LogLevel) => order.indexOf(l) <= order.indexOf(level)
  return {
    debug: (...m: any[]) => at(LogLevel.DEBUG) && log(`[${name}]`, ...m),
    info: (...m: any[]) => at(LogLevel.INFO) && log(`[${name}]`, ...m),
    warn: (...m: any[]) => at(LogLevel.WARN) && log(`[${name}] warn`, ...m),
    error: (...m: any[]) => log(`[${name}] error`, ...m),
    setLevel: (l: LogLevel) => {
      level = l
    },
    getLevel: () => level,
    setName: () => {},
  } as Logger
}

export interface SlackEvent {
  type: string // events_api | interactive | ...
  body: any
}

export interface SlackUser {
  id: string
  name: string // handle
  displayName: string
  realName: string
  isBot: boolean
  deleted: boolean
}

export class SlackClient {
  readonly web: WebClient
  private socket: SocketMode | null = null
  private userCache = new Map<string, SlackUser>()
  private allUsers: SlackUser[] | null = null
  private identity: { userId: string; teamId: string; botId?: string; url?: string; name?: string } | null = null

  constructor(
    botToken: string,
    private appToken: string,
  ) {
    this.web = new WebClient(botToken, { logger: makeLogger('web-api'), retryConfig: { retries: 3 } })
  }

  call(method: string, args: Record<string, unknown>): Promise<any> {
    return this.web.apiCall(method, args)
  }

  async whoami() {
    if (!this.identity) {
      const r: any = await this.web.auth.test()
      this.identity = { userId: r.user_id, teamId: r.team_id, botId: r.bot_id, url: r.url, name: r.user }
    }
    return this.identity
  }

  /** Open the Socket Mode connection (idempotent). Envelopes are acked before the handler runs. */
  async connect(onEvent: (e: SlackEvent) => void | Promise<void>) {
    if (this.socket) return
    const socket = new SocketMode(this.appToken, (env: Envelope) => onEvent({ type: env.type, body: env.payload }))
    this.socket = socket
    try {
      await socket.start()
    } catch (err) {
      this.socket = null
      throw err
    }
  }

  /** Download a private Slack file (needs files:read) to `dest`. */
  async download(url: string, dest: string): Promise<void> {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${this.web.token}` } })
    if (!res.ok) throw new Error(`download failed: ${res.status}`)
    const type = res.headers.get('content-type') ?? ''
    // Without files:read Slack answers with its HTML login page instead of the file.
    if (type.includes('text/html')) throw new Error('missing files:read scope (got an HTML page)')
    writeFileSync(dest, new Uint8Array(await res.arrayBuffer()), { mode: 0o600 })
  }

  async disconnect() {
    const s = this.socket
    this.socket = null
    if (s) await s.stop()
  }

  private toUser(u: any): SlackUser {
    return {
      id: u.id,
      name: u.name ?? '',
      displayName: u.profile?.display_name ?? '',
      realName: u.real_name ?? u.profile?.real_name ?? '',
      isBot: !!u.is_bot || u.id === 'USLACKBOT',
      deleted: !!u.deleted,
    }
  }

  async user(id: string): Promise<SlackUser | undefined> {
    const hit = this.userCache.get(id)
    if (hit) return hit
    try {
      const r: any = await this.web.users.info({ user: id })
      const u = this.toUser(r.user)
      this.userCache.set(id, u)
      return u
    } catch (err: any) {
      log('users.info failed', id, err?.data?.error ?? err)
      return undefined
    }
  }

  cachedName(id: string): string | undefined {
    const u = this.userCache.get(id)
    return u ? label(u) : undefined
  }

  async listUsers(): Promise<SlackUser[]> {
    if (this.allUsers) return this.allUsers
    const out: SlackUser[] = []
    let cursor: string | undefined
    do {
      const r: any = await this.web.users.list({ limit: 200, cursor })
      for (const m of r.members ?? []) {
        const u = this.toUser(m)
        out.push(u)
        this.userCache.set(u.id, u)
      }
      cursor = r.response_metadata?.next_cursor || undefined
    } while (cursor)
    this.allUsers = out
    return out
  }

  /** Resolve "@alice", "Alice Smith", "alice" or "U123" to a user. */
  async resolveUser(ref: string): Promise<SlackUser | undefined> {
    const raw = ref.trim()
    const mention = raw.match(/^<@([UW][A-Z0-9]+)(?:\|[^>]*)?>$/)
    if (mention) return this.user(mention[1])
    if (/^[UW][A-Z0-9]{6,}$/.test(raw)) return this.user(raw)
    const q = raw.replace(/^@/, '').toLowerCase()
    if (!q) return undefined
    const users = (await this.listUsers()).filter(u => !u.deleted && !u.isBot)
    const exact = (s: string) => s.toLowerCase() === q
    return (
      users.find(u => exact(u.name)) ??
      users.find(u => exact(u.displayName)) ??
      users.find(u => exact(u.realName)) ??
      users.find(u => u.displayName.toLowerCase().replace(/\s+/g, '') === q.replace(/\s+/g, '')) ??
      users.find(u => u.realName.toLowerCase().split(/\s+/)[0] === q)
    )
  }

  /** Resolve "#eng" / "eng" / "C123" to a channel ID the bot can see. */
  async resolveChannel(ref: string): Promise<{ id: string; name: string; isMember: boolean } | undefined> {
    const raw = ref.trim()
    const link = raw.match(/^<#([CG][A-Z0-9]+)(?:\|[^>]*)?>$/)
    const id = link?.[1] ?? (/^[CG][A-Z0-9]{6,}$/.test(raw) ? raw : undefined)
    if (id) {
      try {
        const r: any = await this.web.conversations.info({ channel: id })
        return { id, name: r.channel?.name ?? id, isMember: !!r.channel?.is_member }
      } catch (err: any) {
        log('conversations.info failed', id, err?.data?.error ?? err)
        return undefined
      }
    }
    const name = raw.replace(/^#/, '').toLowerCase()
    let cursor: string | undefined
    do {
      const r: any = await this.web.conversations.list({
        types: 'public_channel,private_channel',
        exclude_archived: true,
        limit: 1000,
        cursor,
      })
      const hit = (r.channels ?? []).find((c: any) => c.name?.toLowerCase() === name)
      if (hit) return { id: hit.id, name: hit.name, isMember: !!hit.is_member }
      cursor = r.response_metadata?.next_cursor || undefined
    } while (cursor)
    return undefined
  }
}

export function label(u: SlackUser): string {
  return u.displayName || u.realName || u.name || u.id
}
