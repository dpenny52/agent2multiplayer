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
  | { type: 'blocks'; blocks: any[] }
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

/** Slack errors that mean streaming can't work for this share; anything else is per-call. */
const STREAMING_UNAVAILABLE = new Set([
  'unknown_method',
  'method_deprecated',
  'not_allowed_token_type',
  'missing_scope',
  'not_allowed',
  'feature_not_enabled',
  'user_not_found',
  'team_not_found',
  'invalid_recipient',
])

export const LIMITS = {
  /** Slack ends a stream 10 minutes after it starts; roll over a bit before that. */
  maxAgeMs: Number(process.env.SLACK_MP_STREAM_MAX_AGE_MS) || 9 * 60 * 1000,
  maxChars: 11_000,
  maxTasks: 45,
  maxBlocks: 45,
  chunkText: 3_000,
  /** Max chunks per Slack call. */
  batchChunks: 20,
  /** How long to gather chunks before sending them together. */
  coalesceMs: 250,
}

/** Merge a batch: later updates to a task replace earlier ones in place; adjacent text joins up. */
export function coalesce(chunks: Chunk[]): Chunk[] {
  const out: Chunk[] = []
  const taskAt = new Map<string, number>()
  for (const c of chunks) {
    if (c.type === 'task_update') {
      const i = taskAt.get(c.id)
      if (i !== undefined) {
        out[i] = { ...(out[i] as typeof c), ...c }
        continue
      }
      taskAt.set(c.id, out.length)
      out.push(c)
    } else if (c.type === 'blocks') {
      out.push(c)
    } else {
      const prev = out[out.length - 1]
      if (prev?.type === 'markdown_text' && prev.text.length + c.text.length <= LIMITS.chunkText) {
        out[out.length - 1] = { type: 'markdown_text', text: prev.text + c.text }
      } else out.push(c)
    }
  }
  return out
}

interface StreamState {
  ts: string
  startedAt: number
  chars: number
  taskIds: Set<string>
  blockIds: Set<string>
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

  private ageTimer: ReturnType<typeof setInterval>

  constructor(
    private slack: SlackCaller,
    private target: MirrorTarget,
    private now: () => number = Date.now,
  ) {
    this.ageTimer = setInterval(() => this.checkAge(), 20_000)
    ;(this.ageTimer as any).unref?.()
  }

  /** Run Slack calls strictly in order, never throwing into the caller. */
  private enqueue(fn: () => Promise<unknown>): Promise<void> {
    const next = this.queue.then(fn).catch(err => log('mirror error', err))
    this.queue = next
    return next.then(() => undefined)
  }

  // Chunks are buffered briefly and sent in batches: a burst of quick tool calls
  // would otherwise blow through chat.appendStream's rate limit. Batches are taken
  // synchronously at call time, so ordering against post()/turnEnd() is preserved.
  private buf: Chunk[] = []
  private flushTimer: ReturnType<typeof setTimeout> | null = null

  private push(...chunks: Chunk[]) {
    if (this.closed) return
    this.buf.push(...chunks)
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null
        this.sendLater()
      }, LIMITS.coalesceMs)
    }
  }

  /** Take what's buffered now and queue it to be sent. */
  private sendLater(): Promise<void> {
    const batch = coalesce(this.buf.splice(0))
    if (!batch.length) return this.queue.then(() => undefined)
    return this.enqueue(() => this.sendChunks(batch))
  }

  private async sendChunks(chunks: Chunk[]) {
    let slice: Chunk[] = []
    let chars = 0
    for (const c of chunks) {
      const len = c.type === 'markdown_text' ? c.text.length : 0
      if (slice.length && (slice.length >= LIMITS.batchChunks || chars + len > LIMITS.chunkText)) {
        await this.append(slice)
        slice = []
        chars = 0
      }
      slice.push(c)
      chars += len
    }
    if (slice.length) await this.append(slice)
  }

  /** Resolves when everything so far (including anything buffered) has been sent. */
  flush(): Promise<void> {
    return this.sendLater()
  }

  // ---- public event API (all fire-and-forget, ordered) ----

  /**
   * Post a standalone message in the thread. By default this closes the live stream
   * first so the post lands after it; `keepStream` leaves the stream open (Slack would
   * otherwise mark its in-progress tasks as errors), e.g. for a permission prompt that
   * belongs in the middle of a running tool call.
   */
  post(text: string, extra: Record<string, unknown> = {}, opts: { keepStream?: boolean } = {}): Promise<any> {
    if (this.closed) return Promise.resolve(undefined)
    let result: any
    this.sendLater()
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
    if (this.statusSet || this.closed) return Promise.resolve()
    this.statusSet = true
    return this.enqueue(async () => {
      await this.slack
        .call('assistant.threads.setStatus', {
          channel_id: this.target.channel,
          thread_ts: this.target.threadTs,
          status,
        })
        .catch(err => log('setStatus failed (ignored)', err?.data?.error ?? err))
    })
  }

  text(markdown: string) {
    const t = markdown.trim()
    if (!t || this.sentTexts.has(t)) return
    this.sentTexts.add(t)
    for (const piece of splitMarkdown(t + '\n', LIMITS.chunkText)) this.push({ type: 'markdown_text', text: piece })
  }

  toolStart(id: string, title: string, details?: string) {
    this.openTasks.set(id, { title, details })
    this.push({ type: 'task_update', id, title, status: 'in_progress', ...(details ? { details } : {}) })
  }

  toolEnd(id: string, ok: boolean, output?: string, fallbackTitle?: string) {
    const task = this.openTasks.get(id)
    this.openTasks.delete(id)
    const title = task?.title ?? fallbackTitle
    if (!title) return
    this.push({
      type: 'task_update',
      id,
      title,
      status: ok ? 'complete' : 'error',
      ...(task?.details ? { details: task.details } : {}),
      ...(output ? { output } : {}),
    })
  }

  /** Never stream this text (e.g. the /share turn's reply, which can surface late from the transcript). */
  ignoreText(markdown?: string) {
    const t = markdown?.trim()
    if (t) this.sentTexts.add(t)
  }

  /** Turn finished: send the final text (unless already streamed) and close the stream. */
  turnEnd(finalText?: string): Promise<void> {
    if (finalText) this.text(finalText)
    // Anything still open didn't report back (interrupted, denied…). Close it out.
    for (const [id, task] of this.openTasks) {
      this.push({ type: 'task_update', id, title: task.title, status: 'error', output: 'Did not finish' })
    }
    this.openTasks.clear()
    // The transcript can lag behind Stop, so this turn's final text may still show
    // up on the next read; keep it in the dedupe set for one more turn.
    this.sentTexts.clear()
    if (finalText?.trim()) this.sentTexts.add(finalText.trim())
    this.statusSet = false
    this.sendLater()
    return this.enqueue(() => this.endStream())
  }

  /** Stop any stream, e.g. on shutdown. */
  close(): Promise<void> {
    this.sendLater()
    clearInterval(this.ageTimer)
    return this.enqueue(async () => {
      await this.endStream()
      this.closed = true
    })
  }

  // ---- stream plumbing (only call from inside enqueue) ----

  /**
   * Close the current streamed message so a new one can start (Slack caps a stream's
   * age, length and task count). Slack marks unfinished tasks as failed when a stream
   * closes, so they're closed as "continues below" here and returned, to be reopened
   * at the top of the next message.
   */
  private async rollover(): Promise<Chunk[]> {
    const s = this.stream
    if (!s) return []
    const open = [...this.openTasks].filter(([id]) => s.taskIds.has(id))
    if (open.length) {
      try {
        await this.slack.call('chat.appendStream', {
          channel: this.target.channel,
          ts: s.ts,
          chunks: open.map(([id, t]) => ({ type: 'task_update', id, title: `${t.title} (continues below ↓)`, status: 'complete' })),
        })
      } catch (err: any) {
        log('rollover close-out failed', err?.data?.error ?? err)
      }
    }
    await this.endStream()
    const reopen: Chunk[] = open.map(([id, t]) => ({ type: 'task_update', id, title: t.title, status: 'in_progress', ...(t.details ? { details: t.details } : {}) }))
    if (this.sticky.size) reopen.push({ type: 'blocks', blocks: [...this.sticky.values()] })
    return reopen
  }

  /** Called periodically: roll over before Slack's own stream timeout fails open tasks. */
  private checkAge() {
    const s = this.stream
    if (!s || this.now() - s.startedAt < LIMITS.maxAgeMs) return
    void this.enqueue(async () => {
      if (this.stream !== s) return
      const reopen = await this.rollover()
      if (reopen.length) await this.append(reopen)
    })
  }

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
    let newBlocks = 0
    for (const c of chunks) {
      if (c.type === 'markdown_text') chars += c.text.length
      else if (c.type === 'blocks') newBlocks += c.blocks.filter(b => !s.blockIds.has(b.block_id)).length
      else if (!s.taskIds.has(c.id)) newTasks++
    }
    // A chunk that only replaces blocks already in this message must go to this message.
    if (!chars && !newTasks && !newBlocks) return false
    return (
      this.now() - s.startedAt > LIMITS.maxAgeMs ||
      s.chars + chars > LIMITS.maxChars ||
      s.taskIds.size + newTasks > LIMITS.maxTasks ||
      s.blockIds.size + newBlocks > LIMITS.maxBlocks
    )
  }

  private track(s: StreamState, chunks: Chunk[]) {
    for (const c of chunks) {
      if (c.type === 'markdown_text') s.chars += c.text.length
      else if (c.type === 'blocks') for (const b of c.blocks) s.blockIds.add(b.block_id)
      else s.taskIds.add(c.id)
    }
  }

  /** Whether output is streaming (so blocks can be placed inline and replaced later). */
  get streaming(): boolean {
    return !this.fallback
  }

  /** Whether the open streamed message holds a block (or will, once the buffer is sent). */
  holds(blockId: string): boolean {
    if (this.fallback) return false
    return (
      !!this.stream?.blockIds.has(blockId) ||
      this.buf.some(c => c.type === 'blocks' && c.blocks.some(b => b.block_id === blockId))
    )
  }

  /** block_id → ts of the plain message it was posted in (fallback mode). */
  private postedBlocks = new Map<string, string>()

  /** If a block went out as its own message (no streaming), that message's ts. */
  postedMessageFor(blockId: string): string | undefined {
    return this.postedBlocks.get(blockId)
  }

  /** Blocks that must stay visible (open approval prompts): carried into the next message on rollover. */
  private sticky = new Map<string, any>()

  /**
   * Add Block Kit blocks inline in the stream; sending blocks with existing block_ids
   * replaces them. `sticky` blocks are re-posted at the top of the next streamed
   * message if this one rolls over while they're still needed.
   */
  blocks(blocks: any[], opts: { sticky?: boolean } = {}) {
    for (const b of blocks) {
      if (!b.block_id) continue
      if (opts.sticky) this.sticky.set(b.block_id, b)
      else this.sticky.delete(b.block_id)
    }
    this.push({ type: 'blocks', blocks })
  }

  private async append(chunks: Chunk[], retried = false): Promise<void> {
    if (!chunks.length) return
    if (this.fallback) return this.appendFallback(chunks)

    // Block replacements for this message (e.g. a prompt's outcome) must land in it,
    // even if the rest of the batch is about to roll over into a new message.
    const s0 = this.stream
    if (s0 && !retried) {
      const isReplacement = (c: Chunk) => c.type === 'blocks' && c.blocks.every(b => s0.blockIds.has(b.block_id))
      const replacements = chunks.filter(isReplacement)
      if (replacements.length && replacements.length < chunks.length) {
        await this.append(replacements)
        chunks = chunks.filter(c => !isReplacement(c))
      }
    }

    let reopen: Chunk[] = []
    if (this.stream && this.needsRollover(this.stream, chunks)) {
      reopen = await this.rollover()
      // A task finishing (or a prompt being answered) in this batch doesn't need reopening first.
      reopen = reopen.filter(r => !chunks.some(c => c.type === 'task_update' && r.type === 'task_update' && c.id === r.id))
      reopen = reopen.flatMap((r): Chunk[] => {
        if (r.type !== 'blocks') return [r]
        const replaced = new Set(chunks.flatMap(c => (c.type === 'blocks' ? c.blocks.map(b => b.block_id) : [])))
        const keep = r.blocks.filter(b => !replaced.has(b.block_id))
        return keep.length ? [{ type: 'blocks' as const, blocks: keep }] : []
      })
      chunks = [...reopen, ...chunks]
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
        this.stream = { ts: res.ts, startedAt: this.now(), chars: 0, taskIds: new Set(), blockIds: new Set() }
        this.track(this.stream, chunks)
        return
      }
      await this.slack.call('chat.appendStream', { channel: this.target.channel, ts: this.stream.ts, chunks })
      this.track(this.stream, chunks)
    } catch (err: any) {
      const code = err?.data?.error ?? String(err)
      if (!retried && this.stream && (code === 'message_not_in_streaming_state' || code === 'msg_too_long')) {
        // Slack already finalized it (timeout) or we misjudged the size: start a fresh
        // stream, reopening anything still running in the old one.
        let reopen: Chunk[]
        if (code === 'msg_too_long') reopen = await this.rollover()
        else {
          const old = this.stream
          this.stream = null
          reopen = [...this.openTasks]
            .filter(([id]) => old.taskIds.has(id))
            .map(([id, t]) => ({ type: 'task_update', id, title: t.title, status: 'in_progress', ...(t.details ? { details: t.details } : {}) }))
          if (this.sticky.size) reopen.push({ type: 'blocks', blocks: [...this.sticky.values()] })
        }
        reopen = reopen.filter(r => !(r.type === 'task_update' && chunks.some(c => c.type === 'task_update' && c.id === r.id)))
        return this.append([...reopen, ...chunks], true)
      }
      if (STREAMING_UNAVAILABLE.has(code)) {
        // Streaming doesn't work here at all (old workspace, missing scope, recipient
        // gone…): switch to plain messages for the rest of the share.
        log('streaming unavailable, falling back to plain messages:', code)
        await this.endStream()
        this.fallback = true
        return this.appendFallback(chunks)
      }
      if (err?.data?.error && chunks.some(c => c.type === 'blocks')) {
        // Probably a block Slack didn't like. Send the rest without it, and the
        // blocks as their own message (best effort).
        log('stream rejected a batch with blocks, retrying without them:', code)
        const rest = chunks.filter(c => c.type !== 'blocks')
        if (rest.length) await this.append(rest, true).catch(e => log('retry failed', e?.data?.error ?? e))
        await this.appendFallback(chunks.filter(c => c.type === 'blocks'))
        return
      }
      throw err
    }
  }

  /**
   * Without streaming: text goes out as messages, finished tool calls get a one-liner,
   * and Block Kit content (approval prompts) gets its own message.
   */
  private async appendFallback(chunks: Chunk[]): Promise<void> {
    let lines: string[] = []
    const send = async () => {
      const text = lines.join('\n').trim()
      lines = []
      if (!text) return
      await this.slack.call('chat.postMessage', {
        channel: this.target.channel,
        thread_ts: this.target.threadTs,
        text,
        blocks: [{ type: 'markdown', text }],
        unfurl_links: false,
      })
    }
    for (const c of chunks) {
      if (c.type === 'markdown_text') lines.push(c.text)
      else if (c.type === 'blocks') {
        await send()
        try {
          const res = await this.slack.call('chat.postMessage', {
            channel: this.target.channel,
            thread_ts: this.target.threadTs,
            text: 'Claude needs a decision',
            blocks: c.blocks,
          })
          for (const b of c.blocks) if (b.block_id && res?.ts) this.postedBlocks.set(b.block_id, res.ts)
        } catch (err: any) {
          log('posting blocks failed', err?.data?.error ?? err)
        }
      } else if (c.status === 'complete') lines.push(`✓ ${c.title}`)
      else if (c.status === 'error') lines.push(`✗ ${c.title}`)
    }
    await send()
  }
}
