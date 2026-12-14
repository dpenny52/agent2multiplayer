// Mirrors one Claude Code session's activity into one Slack thread, Claude Tag style:
// each turn becomes a streamed message with task cards for tool calls and markdown
// for Claude's text. Slack streams cap at 10 minutes / 12k chars / 50 tasks, so we
// roll over to a fresh streamed message before hitting any of those.

import { log } from './log.ts'
import { splitMarkdown } from './format.ts'

export interface SlackCaller {
  call(method: string, args: Record<string, unknown>): Promise<any>
}

export type Chunk =
  | { type: 'markdown_text'; text: string }
  | {
      type: 'task_update'
      id: string
      title: string
      status: 'pending' | 'in_progress' | 'complete' | 'error'
      details?: string
      output?: string
    }

export interface MirrorTarget {
  channel: string
  threadTs: string
  /** Streaming into a channel requires a recipient; we use the host. */
  recipientUserId: string
  recipientTeamId: string
}

export const LIMITS = {
  maxAgeMs: 9 * 60 * 1000,
  maxChars: 11_000,
  maxTasks: 45,
  chunkText: 3_000,
}

interface StreamState {
  ts: string
  startedAt: number
  chars: number
  taskIds: Set<string>
}

interface OpenTask {
  title: string
  details?: string
}

export class ThreadMirror {
  private queue: Promise<unknown> = Promise.resolve()
  private stream: StreamState | null = null
  /** Tasks shown as in_progress that haven't finished yet. */
  private openTasks = new Map<string, OpenTask>()
  /** Text already sent during this turn, so Stop's final message isn't duplicated. */
  private sentTexts = new Set<string>()
  /** Set when streaming is unavailable; everything goes out as plain messages. */
  private fallback = false
  private statusSet = false
  closed = false

  constructor(
    private slack: SlackCaller,
    private target: MirrorTarget,
    private now: () => number = Date.now,
  ) {}

  /** Run Slack calls strictly in order, never throwing into the caller. */
  private enqueue(fn: () => Promise<unknown>): Promise<void> {
    const next = this.queue.then(fn).catch(err => log('mirror error', err))
    this.queue = next
    return next.then(() => undefined)
  }

  /** Resolves when everything queued so far has been sent. */
  flush(): Promise<void> {
    return this.queue.then(() => undefined)
  }

  // ---- public event API (all fire-and-forget, ordered) ----

  /**
   * Post a standalone message in the thread. By default this closes the live stream
   * first so the post lands after it; `keepStream` leaves the stream open (Slack would
   * otherwise mark its in-progress tasks as errors), e.g. for a permission prompt that
   * belongs in the middle of a running tool call.
   */
  post(text: string, extra: Record<string, unknown> = {}, opts: { keepStream?: boolean } = {}): Promise<any> {
    let result: any
    return this.enqueue(async () => {
      if (!opts.keepStream) await this.endStream()
      result = await this.slack.call('chat.postMessage', {
        channel: this.target.channel,
        thread_ts: this.target.threadTs,
        text,
        unfurl_links: false,
        unfurl_media: false,
        ...extra,
      })
    }).then(() => result)
  }

  /** Show "is working…" under the thread while Claude thinks. Cleared by Slack when we reply. */
  working(status = 'is working…'): Promise<void> {
    return this.enqueue(async () => {
      if (this.statusSet) return
      this.statusSet = true
      await this.slack
        .call('assistant.threads.setStatus', {
          channel_id: this.target.channel,
          thread_ts: this.target.threadTs,
          status,
        })
        .catch(err => log('setStatus failed (ignored)', err?.data?.error ?? err))
    })
  }

  text(markdown: string): Promise<void> {
    const t = markdown.trim()
    if (!t) return Promise.resolve()
    return this.enqueue(async () => {
      if (this.sentTexts.has(t)) return
      this.sentTexts.add(t)
      for (const piece of splitMarkdown(t + '\n', LIMITS.chunkText)) {
        await this.append([{ type: 'markdown_text', text: piece }])
      }
    })
  }

  toolStart(id: string, title: string, details?: string): Promise<void> {
    return this.enqueue(async () => {
      this.openTasks.set(id, { title, details })
      await this.append([{ type: 'task_update', id, title, status: 'in_progress', ...(details ? { details } : {}) }])
    })
  }

  toolEnd(id: string, ok: boolean, output?: string, fallbackTitle?: string): Promise<void> {
    return this.enqueue(async () => {
      const task = this.openTasks.get(id)
      this.openTasks.delete(id)
      const title = task?.title ?? fallbackTitle
      if (!title) return
      await this.append([
        {
          type: 'task_update',
          id,
          title,
          status: ok ? 'complete' : 'error',
          ...(task?.details ? { details: task.details } : {}),
          ...(output ? { output } : {}),
        },
      ])
    })
  }

  /** Never stream this text (e.g. the /share turn's reply, which can surface late from the transcript). */
  ignoreText(markdown?: string) {
    const t = markdown?.trim()
    if (t) this.sentTexts.add(t)
  }

  /** Turn finished: send the final text (unless already streamed) and close the stream. */
  turnEnd(finalText?: string): Promise<void> {
    const p = finalText ? this.text(finalText) : Promise.resolve()
    return p.then(() =>
      this.enqueue(async () => {
        // Anything still open didn't report back (interrupted, denied…). Close it out.
        for (const [id, task] of this.openTasks) {
          await this.append([{ type: 'task_update', id, title: task.title, status: 'error', output: 'Did not finish' }])
        }
        this.openTasks.clear()
        await this.endStream()
        // The transcript can lag behind Stop, so this turn's final text may still
        // show up on the next read; keep it in the dedupe set for one more turn.
        this.sentTexts.clear()
        if (finalText?.trim()) this.sentTexts.add(finalText.trim())
        this.statusSet = false
      }),
    )
  }

  /** Stop any stream, e.g. on shutdown. */
  close(): Promise<void> {
    return this.enqueue(async () => {
      await this.endStream()
      this.closed = true
    })
  }

  // ---- stream plumbing (only call from inside enqueue) ----

  private async endStream(): Promise<void> {
    const s = this.stream
    this.stream = null
    if (!s) return
    try {
      await this.slack.call('chat.stopStream', { channel: this.target.channel, ts: s.ts })
    } catch (err: any) {
      if (err?.data?.error !== 'message_not_in_streaming_state') log('stopStream failed', err?.data?.error ?? err)
    }
  }

  private needsRollover(s: StreamState, chunks: Chunk[]): boolean {
    let chars = 0
    let newTasks = 0
    for (const c of chunks) {
      if (c.type === 'markdown_text') chars += c.text.length
      else if (!s.taskIds.has(c.id)) newTasks++
    }
    return (
      this.now() - s.startedAt > LIMITS.maxAgeMs ||
      s.chars + chars > LIMITS.maxChars ||
      s.taskIds.size + newTasks > LIMITS.maxTasks
    )
  }

  private track(s: StreamState, chunks: Chunk[]) {
    for (const c of chunks) {
      if (c.type === 'markdown_text') s.chars += c.text.length
      else s.taskIds.add(c.id)
    }
  }

  private async append(chunks: Chunk[], retried = false): Promise<void> {
    if (this.fallback) return this.appendFallback(chunks)

    if (this.stream && this.needsRollover(this.stream, chunks)) {
      await this.endStream()
    }

    // A task finishing in a new stream needs its card re-created there; that's just
    // a task_update with the full title, which every chunk we send already carries.
    try {
      if (!this.stream) {
        const res = await this.slack.call('chat.startStream', {
          channel: this.target.channel,
          thread_ts: this.target.threadTs,
          recipient_user_id: this.target.recipientUserId,
          recipient_team_id: this.target.recipientTeamId,
          task_display_mode: 'timeline',
          chunks,
        })
        this.stream = { ts: res.ts, startedAt: this.now(), chars: 0, taskIds: new Set() }
        this.track(this.stream, chunks)
        return
      }
      await this.slack.call('chat.appendStream', { channel: this.target.channel, ts: this.stream.ts, chunks })
      this.track(this.stream, chunks)
    } catch (err: any) {
      const code = err?.data?.error ?? String(err)
      if (!retried && (code === 'message_not_in_streaming_state' || code === 'msg_too_long')) {
        // Slack already finalized it (timeout) or we misjudged the size: start a fresh stream.
        this.stream = null
        return this.append(chunks, true)
      }
      if (['unknown_method', 'not_allowed_token_type', 'method_deprecated', 'invalid_arguments', 'missing_scope'].includes(code)) {
        log('streaming unavailable, falling back to plain messages:', code)
        this.fallback = true
        this.stream = null
        return this.appendFallback(chunks)
      }
      throw err
    }
  }

  /** Without streaming: text goes out as messages; only finished tool calls get a one-liner. */
  private async appendFallback(chunks: Chunk[]): Promise<void> {
    const lines: string[] = []
    for (const c of chunks) {
      if (c.type === 'markdown_text') lines.push(c.text)
      else if (c.status === 'complete') lines.push(`✓ ${c.title}`)
      else if (c.status === 'error') lines.push(`✗ ${c.title}`)
    }
    const text = lines.join('\n').trim()
    if (!text) return
    await this.slack.call('chat.postMessage', {
      channel: this.target.channel,
      thread_ts: this.target.threadTs,
      text,
      blocks: [{ type: 'markdown', text }],
      unfurl_links: false,
    })
  }
}
