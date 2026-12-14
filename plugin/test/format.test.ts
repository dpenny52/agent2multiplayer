import { test, expect } from 'bun:test'
import { describeTool, describeResult, resolveMentions, mentionedUsers, splitMarkdown, parseMaybeJson } from '../src/format.ts'
import { threadKeyOf } from '../src/peers.ts'

test('tool calls get short human titles', () => {
  const cwd = '/Users/me/proj'
  expect(describeTool('Read', { file_path: '/Users/me/proj/src/a.ts' }, cwd).title).toBe('Read src/a.ts')
  expect(describeTool('Bash', { command: 'npm test', description: 'Run the tests' }).title).toBe('Run the tests')
  expect(describeTool('Bash', { command: 'npm test' }).title).toBe('Run `npm test`')
  expect(describeTool('Grep', { pattern: 'TODO' }).title).toBe('Search for `TODO`')
  expect(describeTool('Agent', { description: 'Find callers' }).title).toBe('Subagent: Find callers')
  expect(describeTool('mcp__plugin_linear_linear__create_issue', {}).title).toBe('linear: create issue')
  expect(describeTool('Read', { file_path: '/Users/someone/elsewhere.txt' }, cwd).title).toBe('Read ~/elsewhere.txt')
})

test('bash results keep the tail of long output', () => {
  const out = describeResult('Bash', { stdout: 'x'.repeat(5000) + 'THE END' })!
  expect(out).toContain('THE END')
  expect(out.length).toBeLessThan(1600)
  expect(describeResult('Read', { file: {} })).toBeUndefined()
})

test('Slack markup becomes readable text for Claude', () => {
  const t = resolveMentions('hey <@U1> see <#C9|dev> and <https://x.com|this> &amp; <https://y.com>', id => (id === 'U1' ? 'Alice' : undefined))
  expect(t).toBe('hey @Alice see #dev and this (https://x.com) & https://y.com')
  expect(mentionedUsers('<@U1> <@U2|bob> <@U1>')).toEqual(['U1', 'U2'])
})

test('long markdown splits on paragraph boundaries', () => {
  const parts = splitMarkdown('a'.repeat(60) + '\n\n' + 'b'.repeat(60), 100)
  expect(parts).toEqual(['a'.repeat(60), 'b'.repeat(60)])
})

test('hook inputs may arrive as objects, JSON strings, or unsubstituted templates', () => {
  expect(parseMaybeJson({ a: 1 })).toEqual({ a: 1 })
  expect(parseMaybeJson('{"a":1}')).toEqual({ a: 1 })
  expect(parseMaybeJson('${tool_input}')).toBeUndefined()
  expect(parseMaybeJson('not json')).toBeUndefined()
})

test('events are routed by channel + thread', () => {
  expect(threadKeyOf({ type: 'events_api', body: { event: { channel: 'C1', thread_ts: '1.2' } } })).toBe('C1:1.2')
  expect(threadKeyOf({ type: 'events_api', body: { event: { channel: 'C1', ts: '1.2' } } })).toBeUndefined()
  expect(threadKeyOf({ type: 'interactive', body: { channel: { id: 'C1' }, container: { thread_ts: '1.2' } } })).toBe('C1:1.2')
})

test("Claude's questions and plans are readable in the thread", () => {
  const q = describeTool('AskUserQuestion', {
    questions: [{ question: 'Which database?', options: [{ label: 'Postgres', description: 'safe default' }, { label: 'SQLite' }] }],
  })
  expect(q.title).toBe('❓ Which database? (answer in the terminal)')
  expect(q.details).toContain('• Postgres — safe default')
  expect(q.details).toContain('• SQLite')
  expect(describeTool('ExitPlanMode', { plan: '1. do it' }).details).toBe('1. do it')
})
