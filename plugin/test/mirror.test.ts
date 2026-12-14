import { test, expect, beforeEach } from 'bun:test'
import { ThreadMirror, LIMITS } from '../src/mirror.ts'
import { FakeSlackApi, slackError } from './fakes.ts'

const target = { channel: 'C1', threadTs: '1.0', recipientUserId: 'UHOST', recipientTeamId: 'T1' }
let slack: FakeSlackApi
let now: number
let m: ThreadMirror

beforeEach(() => {
  slack = new FakeSlackApi()
  now = 1_000_000
  m = new ThreadMirror(slack, target, () => now)
})

const allChunks = () => slack.calls.flatMap(c => c.args.chunks ?? [])

test('a turn streams task cards and text into one message, then stops the stream', async () => {
  m.toolStart('a', 'Read x.ts')
  await m.flush()
  m.text('Looking good.')
  m.toolEnd('a', true, 'ok')
  await m.turnEnd('All done.')
  expect(slack.methods()).toEqual(['chat.startStream', 'chat.appendStream', 'chat.stopStream'])
  const start = slack.of('chat.startStream')[0]
  expect(start.thread_ts).toBe('1.0')
  expect(start.recipient_user_id).toBe('UHOST')
  expect(start.chunks[0]).toMatchObject({ type: 'task_update', id: 'a', status: 'in_progress' })
  const [append] = slack.of('chat.appendStream')
  expect(append.chunks).toEqual([
    { type: 'markdown_text', text: 'Looking good.\n' },
    expect.objectContaining({ type: 'task_update', id: 'a', status: 'complete', output: 'ok' }),
    { type: 'markdown_text', text: 'All done.\n' },
  ])
})

test('bursts of events are batched into few Slack calls, keeping the latest state per task', async () => {
  for (let i = 0; i < 30; i++) {
    m.toolStart(`t${i}`, `Read file ${i}`)
    m.toolEnd(`t${i}`, true)
  }
  await m.turnEnd('done')
  const streamCalls = slack.calls.filter(c => c.method === 'chat.startStream' || c.method === 'chat.appendStream')
  expect(streamCalls.length).toBeLessThanOrEqual(3)
  const tasks = allChunks().filter((c: any) => c.type === 'task_update')
  expect(tasks).toHaveLength(30)
  expect(tasks.every((t: any) => t.status === 'complete')).toBe(true)
})

test("the final message isn't repeated if it was already streamed from the transcript", async () => {
  m.text('Same words')
  await m.turnEnd('Same words')
  const texts = allChunks().filter((c: any) => c.type === 'markdown_text')
  expect(texts.map((t: any) => t.text)).toEqual(['Same words\n'])
})

test("last turn's final text is ignored if the lagging transcript surfaces it next turn", async () => {
  await m.turnEnd('Previous answer')
  slack.calls = []
  m.text('Previous answer')
  m.text('New stuff')
  await m.flush()
  const texts = slack.calls.flatMap(c => c.args.chunks ?? []).map((c: any) => c.text)
  expect(texts).toEqual(['New stuff\n'])
})

test('ignoreText suppresses a message entirely', async () => {
  m.ignoreText('OK, shared!')
  m.text('OK, shared!')
  await m.flush()
  expect(slack.calls).toHaveLength(0)
})

test('rolls over to a new streamed message before the 12k character limit', async () => {
  const big = 'x'.repeat(2_900)
  for (let i = 0; i < 5; i++) m.text(big + i)
  await m.flush()
  expect(slack.of('chat.startStream')).toHaveLength(2)
  expect(slack.of('chat.stopStream')).toHaveLength(1)
})

test('rolls over before the 10 minute stream limit', async () => {
  m.text('first')
  await m.flush()
  now += LIMITS.maxAgeMs + 1
  m.text('second')
  await m.flush()
  expect(slack.methods()).toEqual(['chat.startStream', 'chat.stopStream', 'chat.startStream'])
})

test('rolls over before the 50 task limit', async () => {
  for (let i = 0; i < LIMITS.maxTasks + 3; i++) m.toolStart(`t${i}`, `task ${i}`)
  await m.flush()
  expect(slack.of('chat.startStream')).toHaveLength(2)
})

test('a stream Slack already closed (timeout) is replaced transparently', async () => {
  m.text('one')
  await m.flush()
  slack.handlers['chat.appendStream'] = () => {
    throw slackError('message_not_in_streaming_state')
  }
  m.text('two')
  await m.flush()
  expect(slack.methods()).toEqual(['chat.startStream', 'chat.appendStream', 'chat.startStream'])
})

test('falls back to plain messages when streaming is unavailable', async () => {
  slack.handlers['chat.startStream'] = () => {
    throw slackError('unknown_method')
  }
  m.toolStart('a', 'Run tests')
  m.toolEnd('a', true)
  m.text('Tests pass')
  await m.turnEnd()
  const posts = slack.of('chat.postMessage').map(p => p.text)
  expect(posts).toEqual(['✓ Run tests\nTests pass'])
})

test('unfinished tool calls are closed out as errors when the turn ends', async () => {
  m.toolStart('a', 'Long thing')
  await m.flush()
  await m.turnEnd()
  const last = allChunks().at(-1)
  expect(last).toMatchObject({ id: 'a', status: 'error', output: 'Did not finish' })
})

test('post() closes the stream first, unless keepStream is set', async () => {
  m.text('streaming')
  await m.post('separate')
  expect(slack.methods()).toEqual(['chat.startStream', 'chat.stopStream', 'chat.postMessage'])
  slack.calls = []
  m.text('streaming again')
  await m.post('permission prompt', {}, { keepStream: true })
  expect(slack.methods()).toEqual(['chat.startStream', 'chat.postMessage'])
})

test('long text is split into multiple chunks', async () => {
  m.text('para one. '.repeat(500))
  await m.flush()
  const chunks = allChunks()
  expect(chunks.length).toBeGreaterThan(1)
  for (const c of chunks) expect(c.text.length).toBeLessThanOrEqual(LIMITS.chunkText + 1)
})

test('a long-running tool survives the 10-minute rollover: closed as "continues below" and reopened', async () => {
  m.toolStart('long', 'Run the full test suite')
  await m.flush()
  now += LIMITS.maxAgeMs + 1
  ;(m as any).checkAge()
  await m.flush()
  m.toolEnd('long', true, 'all green')
  await m.turnEnd()
  const calls = slack.calls.map(c => [c.method, (c.args.chunks ?? []).map((x: any) => `${x.title}:${x.status}`).join('|')])
  expect(calls).toEqual([
    ['chat.startStream', 'Run the full test suite:in_progress'],
    ['chat.appendStream', 'Run the full test suite (continues below ↓):complete'],
    ['chat.stopStream', ''],
    ['chat.startStream', 'Run the full test suite:in_progress'],
    ['chat.appendStream', 'Run the full test suite:complete'],
    ['chat.stopStream', ''],
  ])
})

test('tasks still running when Slack times a stream out are reopened in the next one', async () => {
  m.toolStart('a', 'Build')
  await m.flush()
  slack.handlers['chat.appendStream'] = () => {
    delete slack.handlers['chat.appendStream']
    throw slackError('message_not_in_streaming_state')
  }
  m.text('still going')
  await m.flush()
  const restart = slack.of('chat.startStream')[1]
  expect(restart.chunks.map((c: any) => c.type + ':' + (c.title ?? ''))).toEqual(['task_update:Build', 'markdown_text:'])
})

test('an unexpected streaming error falls back to plain messages instead of dropping content', async () => {
  slack.handlers['chat.startStream'] = () => {
    throw slackError('user_not_found')
  }
  m.toolStart('a', 'Write notes.md')
  m.blocks([{ type: 'actions', block_id: 'perm_x_a', elements: [] }])
  m.text('waiting on approval')
  await m.flush()
  const posts = slack.of('chat.postMessage')
  expect(posts.some(p => JSON.stringify(p.blocks).includes('perm_x_a'))).toBe(true)
  expect(posts.some(p => p.text.includes('waiting on approval'))).toBe(true)
})

test('an open approval prompt is re-posted into the next message on rollover, and answered there', async () => {
  m.blocks([{ type: 'section', block_id: 'perm_x_q', text: { type: 'mrkdwn', text: 'approve?' } }], { sticky: true })
  await m.flush()
  now += LIMITS.maxAgeMs + 1
  ;(m as any).checkAge()
  await m.flush()
  const restart = slack.of('chat.startStream')[1]
  expect(JSON.stringify(restart.chunks)).toContain('perm_x_q')
  m.blocks([{ type: 'context', block_id: 'perm_x_q', elements: [] }], { sticky: false })
  await m.flush()
  expect(m.holds('perm_x_q')).toBe(true)
  expect(slack.of('chat.appendStream').at(-1).ts).toBe(restart && slack.calls.find(c => c.method === 'chat.startStream' && c.args === restart) ? 't2' : 't2')
})
