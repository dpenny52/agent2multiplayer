// Several local Claude Code sessions can share at once, each with its own Socket
// Mode connection for the same Slack app. Slack spreads events across those
// connections, so a session can receive events for another session's thread.
// Each sharing session registers the threads it owns in a small local registry
// and listens on a unix socket; events for someone else's thread get forwarded
// to the owner.

import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { randomBytes, timingSafeEqual } from 'crypto'
import { join } from 'path'
import { tmpdir } from 'os'
import { connect, createServer, type Server } from 'net'
import { log } from './log.ts'
import type { SlackEvent } from './slack.ts'

interface PeerFile {
  pid: number
  sock: string
  threads: string[]
  /** Shared secret a forwarder must present. The registry lives in the user's 0700 state dir. */
  token: string
}

/** "channel:thread_ts" for an inbound event, or undefined if it isn't about a thread. */
export function threadKeyOf(e: SlackEvent): string | undefined {
  const b = e.body
  if (!b) return undefined
  if (e.type === 'events_api') {
    const ev = b.event
    if (ev?.channel && ev.thread_ts) return `${ev.channel}:${ev.thread_ts}`
    return undefined
  }
  if (e.type === 'interactive') {
    const channel = b.channel?.id ?? b.container?.channel_id
    const ts = b.container?.thread_ts ?? b.message?.thread_ts
    if (channel && ts) return `${channel}:${ts}`
  }
  return undefined
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err: any) {
    return err?.code === 'EPERM'
  }
}

export class Peers {
  private dir: string
  private file: string
  private sockDir: string
  private sockPath: string
  private server: Server | null = null
  private threads = new Set<string>()
  private token = randomBytes(24).toString('hex')

  constructor(
    stateDir: string,
    private onForwarded: (e: SlackEvent) => void,
  ) {
    this.dir = join(stateDir, 'peers')
    this.file = join(this.dir, `${process.pid}.json`)
    // Unix socket paths max out around 104 bytes on macOS, and the state dir can be
    // deep (CLAUDE_CONFIG_DIR), so sockets live in a short per-user temp dir. (On
    // macOS tmpdir() is already per-user; elsewhere it may be a shared /tmp, so
    // listen() checks we own the directory and nobody else can get in.)
    this.sockDir = join(tmpdir(), `claude-mp-${process.getuid?.() ?? 'u'}`)
    this.sockPath = join(this.sockDir, `${process.pid}.sock`)
  }

  /** Remove registrations left behind by sessions that died without cleaning up. */
  sweep() {
    let files: string[]
    try {
      files = readdirSync(this.dir).filter(f => f.endsWith('.json'))
    } catch {
      return
    }
    for (const f of files) {
      const pid = Number(f.replace('.json', ''))
      if (!pid || pid === process.pid || alive(pid)) continue
      try {
        rmSync(join(this.dir, f), { force: true })
        rmSync(join(this.sockDir, `${pid}.sock`), { force: true })
      } catch {}
    }
  }

  owns(key: string): boolean {
    return this.threads.has(key)
  }

  /** Never throws: if peer routing can't start, sharing still works for a single session. */
  async claim(key: string) {
    this.threads.add(key)
    try {
      await this.listen()
      this.write()
    } catch (err) {
      log('peer routing unavailable (only matters when several sessions share at once):', String(err))
    }
  }

  release(key: string) {
    this.threads.delete(key)
    if (this.threads.size) this.write()
    else this.close()
  }

  private write() {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const data: PeerFile = { pid: process.pid, sock: this.sockPath, threads: [...this.threads], token: this.token }
    writeFileSync(this.file, JSON.stringify(data), { mode: 0o600 })
  }

  private listen(): Promise<void> {
    if (this.server) return Promise.resolve()
    mkdirSync(this.sockDir, { recursive: true, mode: 0o700 })
    const st = lstatSync(this.sockDir)
    if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid()) || (st.mode & 0o077) !== 0) {
      return Promise.reject(new Error(`refusing to use ${this.sockDir}: not a private directory owned by this user`))
    }
    try {
      rmSync(this.sockPath, { force: true })
    } catch {}
    return new Promise((resolve, reject) => {
      const server = createServer(conn => {
        let buf = ''
        conn.on('data', d => {
          buf += d.toString('utf8')
          let i
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i)
            buf = buf.slice(i + 1)
            try {
              const msg = JSON.parse(line)
              const given = Buffer.from(String(msg.token ?? ''))
              const mine = Buffer.from(this.token)
              if (given.length !== mine.length || !timingSafeEqual(given, mine)) {
                log('dropped a forwarded event with a bad token')
                conn.destroy()
                return
              }
              this.onForwarded({ type: msg.type, body: msg.body })
            } catch (err) {
              log('bad forwarded event', err)
            }
          }
        })
        conn.on('error', () => {})
      })
      server.on('error', reject)
      server.listen(this.sockPath, () => {
        try {
          chmodSync(this.sockPath, 0o600)
        } catch {}
        this.server = server
        resolve()
      })
    })
  }

  /** Send an event to whichever local session owns its thread. Returns false if nobody does. */
  async forward(e: SlackEvent, key: string): Promise<boolean> {
    let files: string[]
    try {
      files = readdirSync(this.dir).filter(f => f.endsWith('.json'))
    } catch {
      return false
    }
    for (const f of files) {
      let peer: PeerFile
      try {
        peer = JSON.parse(readFileSync(join(this.dir, f), 'utf8'))
      } catch {
        continue
      }
      if (peer.pid === process.pid || !peer.threads?.includes(key)) continue
      if (!alive(peer.pid)) {
        // Stale registration from a crashed session.
        try {
          rmSync(join(this.dir, f), { force: true })
        } catch {}
        continue
      }
      try {
        await new Promise<void>((resolve, reject) => {
          const c = connect(peer.sock, () => {
            c.end(JSON.stringify({ token: peer.token, type: e.type, body: e.body }) + '\n', () => resolve())
          })
          c.on('error', reject)
        })
        log('forwarded event to peer', peer.pid, key)
        return true
      } catch (err) {
        log('forward to peer failed', peer.pid, String(err))
      }
    }
    return false
  }

  close() {
    this.threads.clear()
    try {
      this.server?.close()
    } catch {}
    this.server = null
    for (const p of [this.file, this.sockPath]) {
      try {
        rmSync(p, { force: true })
      } catch {}
    }
  }
}
