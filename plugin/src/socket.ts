// Minimal Slack Socket Mode client on the runtime's native WebSocket.
// (@slack/socket-mode's keepalive pings rely on undici internals Bun doesn't
// have, so it reconnects every few seconds and can drop events.)
//
// Protocol: apps.connections.open → wss URL → Slack sends {type:"hello"}, then
// envelopes {envelope_id, type, payload}; we ack each with {envelope_id}. Slack
// sends {type:"disconnect"} before rotating a connection; we open the
// replacement first so no events are lost.

import { log } from './log.ts'

export interface Envelope {
  envelope_id?: string
  type: string
  payload?: any
  retry_attempt?: number
  reason?: string
}

type Handler = (env: Envelope) => void | Promise<void>

export class SocketMode {
  /** Reconnect if nothing (events, pongs, Slack's own pings) arrives for this long. */
  static STALE_MS = 3 * 60 * 1000
  private ws: WebSocket | null = null
  private stopped = false
  private backoff = 1000
  private watchdog: ReturnType<typeof setInterval> | null = null
  private lastSeen = Date.now()
  private connecting: Promise<void> | null = null

  constructor(
    private appToken: string,
    private onEnvelope: Handler,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async start(): Promise<void> {
    this.stopped = false
    await this.open()
    if (!this.watchdog) {
      // A socket can look open but be dead (laptop sleep, network change). Ping it,
      // and if nothing at all has come back for a while, swap in a fresh connection.
      this.watchdog = setInterval(() => {
        if (this.stopped) return
        const ws = this.ws
        if (!ws || ws.readyState === WebSocket.CLOSED) return void this.reconnect('socket closed')
        try {
          ;(ws as any).ping?.()
        } catch {}
        if (Date.now() - this.lastSeen > SocketMode.STALE_MS) void this.reconnect('no traffic, assuming a dead connection')
      }, 15_000)
      ;(this.watchdog as any).unref?.()
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.watchdog) clearInterval(this.watchdog)
    this.watchdog = null
    const ws = this.ws
    this.ws = null
    try {
      ws?.close()
    } catch {}
  }

  private async connectionUrl(): Promise<string> {
    const res = await this.fetchImpl('https://slack.com/api/apps.connections.open', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.appToken}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(15_000),
    })
    const body: any = await res.json()
    if (!body.ok) throw new Error(`apps.connections.open failed: ${body.error}`)
    return body.url
  }

  /** Open a new connection; resolves once Slack says hello. Replaces any current one. */
  private open(): Promise<void> {
    if (this.connecting) return this.connecting
    this.connecting = (async () => {
      const url = await this.connectionUrl()
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(url)
        let hello = false
        const timer = setTimeout(() => {
          if (!hello) {
            reject(new Error('socket mode: no hello within 15s'))
            try {
              ws.close()
            } catch {}
          }
        }, 15_000)

        ws.addEventListener('message', ev => {
          this.lastSeen = Date.now()
          let msg: Envelope
          try {
            msg = JSON.parse(String(ev.data))
          } catch {
            return
          }
          if (msg.type === 'hello') {
            hello = true
            clearTimeout(timer)
            if (this.stopped) {
              // stop() ran while this connection was opening.
              try {
                ws.close()
              } catch {}
              return resolve()
            }
            const old = this.ws
            this.ws = ws
            this.backoff = 1000
            if (old && old !== ws) {
              try {
                old.close()
              } catch {}
            }
            log('socket mode connected')
            resolve()
            return
          }
          if (msg.type === 'disconnect') {
            log('socket mode: slack asked to disconnect:', msg.reason)
            if (ws === this.ws) void this.reconnect(`disconnect: ${msg.reason}`)
            return
          }
          if (msg.envelope_id) {
            try {
              ws.send(JSON.stringify({ envelope_id: msg.envelope_id }))
            } catch (err) {
              log('ack failed', err)
            }
          }
          Promise.resolve(this.onEnvelope(msg)).catch(err => log('envelope handler failed', err))
        })

        ws.addEventListener('close', ev => {
          clearTimeout(timer)
          if (!hello) reject(new Error(`socket mode closed before hello (${ev.code})`))
          if (ws === this.ws) {
            this.ws = null
            if (!this.stopped) void this.reconnect(`closed (${ev.code})`)
          }
        })
        ws.addEventListener('error', () => {
          /* close follows */
        })
        // Bun's WebSocket answers pings and surfaces pongs; both mean the link is alive.
        ws.addEventListener('pong' as any, () => {
          this.lastSeen = Date.now()
        })
        ws.addEventListener('ping' as any, () => {
          this.lastSeen = Date.now()
        })
      })
    })().finally(() => {
      this.connecting = null
    })
    return this.connecting
  }

  private async reconnect(why: string) {
    if (this.stopped || this.connecting) return
    log('socket mode reconnecting:', why)
    while (!this.stopped) {
      try {
        await this.open()
        return
      } catch (err) {
        log('socket mode reconnect failed:', String(err), `retrying in ${this.backoff}ms`)
        await new Promise(r => setTimeout(r, this.backoff))
        this.backoff = Math.min(this.backoff * 2, 30_000)
      }
    }
  }
}
