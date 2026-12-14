// Hooks don't carry the text Claude writes between tool calls, so we tail the
// session transcript (JSONL) for new assistant text blocks.

import { openSync, readSync, fstatSync, closeSync } from 'fs'

export class TranscriptTail {
  private offset = -1
  private partial = ''
  /** tool_use ids seen in assistant entries, so callers can wait for text that precedes a tool call. */
  readonly seenToolUses = new Set<string>()

  constructor(public readonly path: string) {}

  /** Skip everything currently in the file; only report what's written after this. */
  seekToEnd() {
    try {
      const fd = openSync(this.path, 'r')
      try {
        this.offset = fstatSync(fd).size
      } finally {
        closeSync(fd)
      }
    } catch {
      this.offset = 0
    }
    this.partial = ''
  }

  /** Assistant text blocks (main thread only, not subagents) added since the last call. */
  readNewAssistantText(): string[] {
    return this.read().texts
  }

  /** New main-thread assistant text, and whether the user interrupted (Esc) since the last call. */
  read(): { texts: string[]; interrupted: boolean } {
    if (this.offset < 0) this.seekToEnd()
    let fd: number
    try {
      fd = openSync(this.path, 'r')
    } catch {
      return { texts: [], interrupted: false }
    }
    let chunk = ''
    try {
      const size = fstatSync(fd).size
      if (size < this.offset) {
        // File was replaced or truncated; start over from its current end.
        this.offset = size
        this.partial = ''
        return { texts: [], interrupted: false }
      }
      if (size === this.offset) return { texts: [], interrupted: false }
      const buf = Buffer.alloc(size - this.offset)
      readSync(fd, buf, 0, buf.length, this.offset)
      this.offset = size
      chunk = buf.toString('utf8')
    } finally {
      closeSync(fd)
    }
    const lines = (this.partial + chunk).split('\n')
    this.partial = lines.pop() ?? ''
    const texts: string[] = []
    let interrupted = false
    for (const line of lines) {
      if (!line.trim()) continue
      let entry: any
      try {
        entry = JSON.parse(line)
      } catch {
        continue
      }
      if (entry?.isSidechain) continue
      const content = entry?.message?.content
      if (entry?.type === 'user') {
        const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []
        if (blocks.some((b: any) => b?.type === 'text' && /^\[Request interrupted by user/.test(b.text ?? ''))) interrupted = true
        continue
      }
      if (entry?.type !== 'assistant' || !Array.isArray(content)) continue
      for (const block of content) {
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) texts.push(block.text)
        if (block?.type === 'tool_use' && typeof block.id === 'string') {
          this.seenToolUses.add(block.id)
          if (this.seenToolUses.size > 500) this.seenToolUses.delete(this.seenToolUses.values().next().value!)
        }
      }
    }
    return { texts, interrupted }
  }
}
