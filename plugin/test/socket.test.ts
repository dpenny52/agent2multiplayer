import { test, expect, afterEach } from 'bun:test'
import { SocketMode, type Envelope } from '../src/socket.ts'

// A fake Slack Socket Mode endpoint: every apps.connections.open hands out a new
// connection to this server, which says hello and records acks.
function fakeSlack() {
  const sockets: any[] = []
  const acks: string[] = []
  let opens = 0
  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      if (srv.upgrade(req)) return
      return new Response('no', { status: 400 })
    },
    websocket: {
      open(ws) {
        sockets.push(ws)
        ws.send(JSON.stringify({ type: 'hello', num_connections: sockets.length }))
      },
      message(_ws, data) {
        const msg = JSON.parse(String(data))
        if (msg.envelope_id) acks.push(msg.envelope_id)
      },
    },
  })
  const fetchImpl = (async () => {
    opens++
    return new Response(JSON.stringify({ ok: true, url: `ws://localhost:${server.port}/` }))
  }) as unknown as typeof fetch
  return { server, sockets, acks, fetchImpl, opens: () => opens }
}

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms
  while (!cond() && Date.now() < end) await new Promise(r => setTimeout(r, 20))
  return cond()
}

let cleanup: (() => void)[] = []
afterEach(() => {
  for (const c of cleanup.splice(0)) c()
})

test('acks envelopes and hands them to the handler', async () => {
  const slack = fakeSlack()
  const got: Envelope[] = []
  const sm = new SocketMode('xapp-test', e => void got.push(e), slack.fetchImpl)
  cleanup.push(() => void sm.stop(), () => slack.server.stop(true))
  await sm.start()
  slack.sockets[0].send(JSON.stringify({ envelope_id: 'e1', type: 'events_api', payload: { event: { type: 'message' } } }))
  expect(await until(() => got.length === 1)).toBe(true)
  expect(slack.acks).toEqual(['e1'])
  expect(got[0].type).toBe('events_api')
})

test("Slack's refresh 'disconnect' opens a replacement before dropping the old one", async () => {
  const slack = fakeSlack()
  const got: Envelope[] = []
  const sm = new SocketMode('xapp-test', e => void got.push(e), slack.fetchImpl)
  cleanup.push(() => void sm.stop(), () => slack.server.stop(true))
  await sm.start()
  slack.sockets[0].send(JSON.stringify({ type: 'disconnect', reason: 'refresh_requested' }))
  expect(await until(() => slack.sockets.length === 2)).toBe(true)
  // Events on the new connection still arrive and get acked.
  slack.sockets[1].send(JSON.stringify({ envelope_id: 'e2', type: 'events_api', payload: {} }))
  expect(await until(() => got.length === 1)).toBe(true)
  expect(slack.acks).toEqual(['e2'])
  expect(slack.opens()).toBe(2)
})

test('reconnects when the connection drops', async () => {
  const slack = fakeSlack()
  const sm = new SocketMode('xapp-test', () => {}, slack.fetchImpl)
  cleanup.push(() => void sm.stop(), () => slack.server.stop(true))
  await sm.start()
  slack.sockets[0].close()
  expect(await until(() => slack.sockets.length === 2)).toBe(true)
})

test('stop() closes the connection and does not reconnect', async () => {
  const slack = fakeSlack()
  const sm = new SocketMode('xapp-test', () => {}, slack.fetchImpl)
  cleanup.push(() => slack.server.stop(true))
  await sm.start()
  await sm.stop()
  await new Promise(r => setTimeout(r, 300))
  expect(slack.opens()).toBe(1)
})
