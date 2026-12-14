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

test('a turn streams task cards and text into one message, then stops the stream', async () => {
  m.toolStart('a', 'Read x.ts')
  m.text('Looking good.')
  m.toolEnd('a', true, 'ok')
  await m.turnEnd('All done.')
  expect(slack.methods()).toEqual(['chat.startStream', 'chat.appendStream', 'chat.appendStream', 'chat.appendStream', 'chat.stopStream'])
  const start = slack.of('chat.startStream')[0]
  expect(start.thread_ts).toBe('1.0')
  expect(start.recipient_user_id).toBe('UHOST')
  expect(start.chunks[0]).toMatchObject({ type: 'task_update', id: 'a', status: 'in_progress' })
  const appends = slack.of('chat.appendStream')
  expect(appends[1].chunks[0]).toMatchObject({ type: 'task_update', id: 'a', status: 'complete', output: 'ok' })
  expect(appends[2].chunks[0].text).toContain('All done.')
})

test("the final message isn't repeated if it was already streamed from the transcript", async () => {
  m.text('Same words')
  await m.turnEnd('Same words')
  const texts = slack.calls.flatMap(c => c.args.chunks ?? []).filter((c: any) => c.type === 'markdown_text')
  expect(texts).toHaveLength(1)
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
  expect(posts).toEqual(['✓ Run tests', 'Tests pass'])
})

test('unfinished tool calls are closed out as errors when the turn ends', async () => {
  m.toolStart('a', 'Long thing')
  await m.turnEnd()
  const last = slack.of('chat.appendStream').at(-1)
  expect(last.chunks[0]).toMatchObject({ id: 'a', status: 'error' })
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
  const chunks = slack.calls.flatMap(c => c.args.chunks ?? [])
  expect(chunks.length).toBeGreaterThan(1)
  for (const c of chunks) expect(c.text.length).toBeLessThanOrEqual(LIMITS.chunkText + 1)
})
