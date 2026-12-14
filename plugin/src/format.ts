// Turns Claude Code tool calls into short, human task-card titles for Slack.

import { relative, isAbsolute } from 'path'

const TITLE_MAX = 200
const DETAIL_MAX = 1500
const OUTPUT_MAX = 1500

export function clip(s: string, max: number): string {
  s = s.trim()
  if (s.length <= max) return s
  return s.slice(0, max - 1) + '…'
}

/** Keep the tail end of long output, since that's usually where results/errors are. */
export function clipTail(s: string, max: number): string {
  s = s.trim()
  if (s.length <= max) return s
  return '…' + s.slice(s.length - max + 1)
}

function rel(p: unknown, cwd?: string): string {
  if (typeof p !== 'string' || !p) return ''
  if (cwd && isAbsolute(p)) {
    const r = relative(cwd, p)
    if (r && !r.startsWith('..')) return r
  }
  return p.replace(/^\/Users\/[^/]+/, '~')
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

export interface TaskText {
  title: string
  details?: string
}

/** Describe a tool call for a task card. */
export function describeTool(name: string, input: Record<string, unknown> | undefined, cwd?: string): TaskText {
  const i = input ?? {}
  let title: string
  let details: string | undefined
  switch (name) {
    case 'Bash': {
      const cmd = str(i.command)
      title = str(i.description) || `Run \`${clip(cmd.split('\n')[0], 80)}\``
      details = cmd ? '```\n' + clip(cmd, DETAIL_MAX - 8) + '\n```' : undefined
      break
    }
    case 'Read':
      title = `Read ${rel(i.file_path, cwd)}`
      break
    case 'Write':
      title = `Write ${rel(i.file_path, cwd)}`
      break
    case 'Edit':
    case 'MultiEdit':
      title = `Edit ${rel(i.file_path, cwd)}`
      break
    case 'NotebookEdit':
      title = `Edit notebook ${rel(i.notebook_path, cwd)}`
      break
    case 'Grep':
      title = `Search for \`${clip(str(i.pattern), 60)}\`` + (i.path ? ` in ${rel(i.path, cwd)}` : '')
      break
    case 'Glob':
      title = `Find files matching \`${clip(str(i.pattern), 60)}\``
      break
    case 'WebFetch':
      title = `Fetch ${clip(str(i.url), 120)}`
      break
    case 'WebSearch':
      title = `Search the web for “${clip(str(i.query), 100)}”`
      break
    case 'Task':
    case 'Agent':
      title = `Subagent: ${str(i.description) || 'working'}`
      details = i.prompt ? clip(str(i.prompt), DETAIL_MAX) : undefined
      break
    case 'TodoWrite':
      title = 'Update plan'
      break
    case 'AskUserQuestion': {
      // Claude is asking the host something; show it so the thread can weigh in.
      const qs = Array.isArray(i.questions) ? (i.questions as any[]) : []
      const first = qs[0]
      title = `❓ ${str(first?.question) || 'Claude has a question'} (answer in the terminal)`
      details = qs
        .map(q => [str(q?.question), ...(Array.isArray(q?.options) ? q.options : []).map((o: any) => `• ${str(o?.label)}${o?.description ? ` — ${str(o.description)}` : ''}`)].join('\n'))
        .join('\n\n') || undefined
      break
    }
    case 'ExitPlanMode':
      title = '📋 Plan ready for review'
      details = str(i.plan) ? clip(str(i.plan), DETAIL_MAX) : undefined
      break
    case 'EnterPlanMode':
      title = 'Switch to plan mode'
      break
    case 'Skill':
      title = `Use skill ${str(i.skill) || str(i.command)}`
      break
    default: {
      const m = name.match(/^mcp__(.+?)__(.+)$/)
      if (m) {
        const server = m[1].replace(/^plugin_[^_]+_/, '')
        title = `${server}: ${m[2].replace(/_/g, ' ')}`
      } else {
        title = name
      }
    }
  }
  return { title: clip(title.replace(/\s+/g, ' '), TITLE_MAX), details }
}

/** Summarize a tool result for the task card's output field. */
export function describeResult(name: string, response: unknown): string | undefined {
  if (response == null) return undefined
  if (typeof response === 'string') return response.trim() ? '```\n' + clipTail(response, OUTPUT_MAX - 8) + '\n```' : undefined
  if (typeof response !== 'object') return String(response)
  const r = response as Record<string, unknown>
  if (name === 'Bash') {
    const out = [str(r.stdout), str(r.stderr)].filter(Boolean).join('\n')
    if (r.interrupted) return 'Interrupted'
    return out.trim() ? '```\n' + clipTail(out, OUTPUT_MAX - 8) + '\n```' : undefined
  }
  if (name === 'Read' || name === 'Write' || name === 'Edit' || name === 'MultiEdit') return undefined
  if (name === 'AskUserQuestion' && r.answers && typeof r.answers === 'object') {
    const answers = Object.values(r.answers as Record<string, unknown>).map(String).filter(Boolean)
    return answers.length ? `Answer: ${clip(answers.join('; '), OUTPUT_MAX - 10)}` : undefined
  }
  if (name === 'Grep' && typeof r.numFiles === 'number') return `${r.numFiles} file${r.numFiles === 1 ? '' : 's'}`
  if (name === 'Glob' && typeof r.numFiles === 'number') return `${r.numFiles} file${r.numFiles === 1 ? '' : 's'}`
  return undefined
}

/** Parse a tool_input that might arrive as an object, a JSON string, or a hook template that wasn't substituted. */
export function parseMaybeJson(v: unknown): Record<string, unknown> | undefined {
  if (v && typeof v === 'object') return v as Record<string, unknown>
  if (typeof v !== 'string' || !v || v.startsWith('${')) return undefined
  try {
    const parsed = JSON.parse(v)
    return parsed && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Slack <@U123> mentions → @name, given a lookup. */
export function resolveMentions(text: string, nameOf: (id: string) => string | undefined): string {
  return text
    .replace(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g, (_, id) => '@' + (nameOf(id) ?? id))
    .replace(/<#[CG][A-Z0-9]+\|([^>]*)>/g, '#$1')
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2 ($1)')
    .replace(/<(https?:[^>]+)>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

/** Extract Slack user ids mentioned in a message. */
export function mentionedUsers(text: string): string[] {
  return [...new Set([...text.matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g)].map(m => m[1]))]
}

/** Split long markdown into pieces under `max`, preferring paragraph/line breaks. */
export function splitMarkdown(text: string, max: number): string[] {
  const out: string[] = []
  let rest = text
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n\n', max)
    if (cut < max * 0.5) cut = rest.lastIndexOf('\n', max)
    if (cut < max * 0.5) cut = rest.lastIndexOf(' ', max)
    if (cut <= 0) cut = max
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n+/, '')
  }
  if (rest) out.push(rest)
  return out
}

/**
 * Slack text is delivered to Claude inside a <channel …> tag. Defang anything that
 * looks like that tag so a participant can't fake a message from someone else.
 */
export function defangTags(text: string): string {
  return text.replace(/<(\/?)(channel|system|command|agent-message|task-notification)\b/gi, '‹$1$2')
}
