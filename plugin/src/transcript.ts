// Hooks don't carry the text Claude writes between tool calls, so we tail the
// session transcript (JSONL) for new assistant text blocks.

import { openSync, readSync, fstatSync, closeSync } from 'fs'

export class TranscriptTail {
  private offset = -1
  private partial = ''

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
    if (this.offset < 0) this.seekToEnd()
    let fd: number
    try {
      fd = openSync(this.path, 'r')
    } catch {
      return []
    }
    let chunk = ''
    try {
      const size = fstatSync(fd).size
      if (size < this.offset) {
        // File was replaced or truncated; start over from its current end.
        this.offset = size
        this.partial = ''
        return []
      }
      if (size === this.offset) return []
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
    for (const line of lines) {
      if (!line.trim()) continue
      let entry: any
      try {
        entry = JSON.parse(line)
      } catch {
        continue
      }
      if (entry?.type !== 'assistant' || entry.isSidechain) continue
      const content = entry.message?.content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) texts.push(block.text)
      }
    }
    return texts
  }
}
