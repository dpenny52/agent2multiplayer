#!/usr/bin/env bun
// Multiplayer for Claude Code: a channel MCP server that shares the running local
// session into a Slack thread.
//
//   Slack thread  ──(Socket Mode)──▶  this server  ──notifications/claude/channel──▶  session
//   session hooks ──(mcp_tool hook_event)──▶  this server  ──(chat.*Stream)──▶  Slack thread
//
// Stdout is the MCP transport, so nothing in this process may write to it.

import { log, setLogFile } from './log.ts'

// Some dependencies log with console.*; keep them off stdout.
console.log = console.info = console.debug = console.warn = (...a: unknown[]) => log(...a)

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { hostname } from 'os'
import { readConfig, missingConfig, LOG_FILE, STATE_DIR } from './config.ts'
import { SlackClient, type SlackEvent } from './slack.ts'
import { Peers, threadKeyOf } from './peers.ts'
import { runSetup } from './setup.ts'
import { channelEnabled, launchPermissionMode, resumedConversation } from './launch.ts'
import { Share, SERVER_INSTRUCTIONS, type PermissionRequest, type ShareRecord } from './share.ts'
import { createHash } from 'crypto'
import { mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync, statSync } from 'fs'
import { join } from 'path'

setLogFile(LOG_FILE)
const config = readConfig()
log('starting', { cwd: process.cwd(), project: process.env.CLAUDE_PROJECT_DIR, hasBot: !!config.botToken, hasApp: !!config.appToken })

const mcp = new Server(
  { name: 'slack', version: '0.4.4' },
  {
    capabilities: {
      tools: {},
      experimental: {
        'claude/channel': {},
        // Safe to declare: only the host's Slack account can answer a permission
        // prompt (buttons and "yes abcde" replies are checked against SLACK_HOST_USER).
        'claude/channel/permission': {},
      },
    },
    instructions: SERVER_INSTRUCTIONS,
  },
)

const projectDir = process.env.CLAUDE_PROJECT_DIR || process.cwd()
let slack: SlackClient | null = null
let share: Share | null = null

// Events for threads another local session owns get forwarded to it, and vice versa.
const peers = new Peers(STATE_DIR, e => void share?.onSlackEvent(e))
peers.sweep()

async function route(e: SlackEvent) {
  const key = threadKeyOf(e)
  if (!key) return
  if (peers.owns(key)) return share?.onSlackEvent(e)
  await peers.forward(e, key)
}

// One remembered share per project, so `--continue` can reattach to its thread.
const SHARE_FILE = join(STATE_DIR, 'shares', createHash('sha1').update(projectDir).digest('hex').slice(0, 16) + '.json')
const RESUME_WINDOW_MS = 30 * 60 * 1000

function saveShare(rec: ShareRecord | null) {
  try {
    if (!rec) return rmSync(SHARE_FILE, { force: true })
    mkdirSync(join(STATE_DIR, 'shares'), { recursive: true, mode: 0o700 })
    writeFileSync(SHARE_FILE, JSON.stringify(rec), { mode: 0o600 })
  } catch (err) {
    log('saving share state failed', err)
  }
}

function loadShare(): ShareRecord | undefined {
  try {
    return JSON.parse(readFileSync(SHARE_FILE, 'utf8'))
  } catch {
    return undefined
  }
}

function newShare(): Share {
  return new Share(getSlack(), config, {
    connect: () => getSlack().connect(route),
    claim: key => peers.claim(key),
    release: key => peers.release(key),
    save: saveShare,
    deliver,
    sendVerdict,
    ownTools: OWN_TOOLS,
    cwd: projectDir,
    host: hostname().replace(/\.local$/, ''),
    inboxDir: join(STATE_DIR, 'inbox'),
    inbound: channelEnabled(),
    permissionMode: launchPermissionMode(),
  })
}

function getSlack(): SlackClient {
  if (!slack) slack = new SlackClient(config.botToken!, config.appToken!)
  return slack
}

async function deliver(content: string, meta: Record<string, string>) {
  await mcp.notification({ method: 'notifications/claude/channel', params: { content, meta } })
}

async function sendVerdict(request_id: string, behavior: 'allow' | 'deny') {
  await mcp.notification({ method: 'notifications/claude/channel/permission', params: { request_id, behavior } })
}

// ---- permission relay ----

mcp.setNotificationHandler(
  z.object({
    method: z.literal('notifications/claude/channel/permission_request'),
    params: z.object({
      request_id: z.string(),
      tool_name: z.string(),
      description: z.string(),
      input_preview: z.string(),
    }),
  }) as any,
  async ({ params }: { params: PermissionRequest }) => {
    if (share?.active) await share.onPermissionRequest(params)
  },
)

// ---- tools ----

const OWN_TOOLS = new Set(['share_session', 'stop_sharing', 'share_status', 'hook_event', 'setup'])

const TOOLS = [
  {
    name: 'share_session',
    description:
      'Share this Claude Code session into a Slack thread so invited teammates can watch and talk to Claude. ' +
      'Use when the user runs /multiplayer:share or asks to share the session to Slack. ' +
      'If already sharing, invites the given people to the existing thread.',
    inputSchema: {
      type: 'object',
      properties: {
        invite: {
          type: 'array',
          items: { type: 'string' },
          description: 'People who may talk to Claude in the thread: Slack handles (@alice), display names, or member IDs (U123…).',
        },
        channel: {
          type: 'string',
          description: 'Channel name (#eng) or ID. Defaults to SLACK_DEFAULT_CHANNEL.',
        },
        topic: { type: 'string', description: 'Optional one-line description of what the session is about.' },
      },
    },
  },
  {
    name: 'stop_sharing',
    description: 'Stop sharing this session to Slack. Use when the user runs /multiplayer:unshare or asks to stop sharing.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'share_status',
    description: 'Show whether this session is shared to Slack, the thread link and who can talk to Claude.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'setup',
    description:
      'Connect the multiplayer plugin to Slack: opens the Slack app creation page and asks the user for tokens in a form. ' +
      'Use when the user runs /multiplayer:setup, or when share_session says Slack is not configured.',
    inputSchema: {
      type: 'object',
      properties: { reset: { type: 'boolean', description: 'Ask for everything again even if already configured.' } },
    },
  },
  {
    name: 'hook_event',
    description: 'Internal plumbing for the multiplayer plugin\'s hooks. Never call this tool yourself.',
    inputSchema: { type: 'object', properties: { event: { type: 'string' } }, additionalProperties: true },
  },
]

// hook_event is only for the plugin's own mcp_tool hooks, which can call it without it
// being listed. Keeping it out of the list means Claude can't be talked into calling it
// (e.g. to post a fake "host typed in the terminal" message).
mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS.filter(t => t.name !== 'hook_event') }))

const text = (t: string, isError = false) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) })

mcp.setRequestHandler(CallToolRequestSchema, async req => {
  const args = (req.params.arguments ?? {}) as Record<string, any>
  try {
    switch (req.params.name) {
      case 'hook_event':
        // Must answer fast and with JSON only: Claude Code reads it as hook output.
        if (share?.active) share.onHook(args)
        return text('{}')

      case 'share_session': {
        if (resuming) await resuming
        const missing = missingConfig(config)
        if (missing.length) {
          return text(`Slack isn't connected yet (missing ${missing.join(', ')}). Call the setup tool now to connect it, then try sharing again.`, true)
        }
        if (share?.active) {
          const r = await share.invite(args.invite ?? [])
          return text(share.summary() + (r ? '\n' + r : ''))
        }
        share = newShare()
        const result = await share.start({ channel: args.channel, invite: args.invite ?? [], topic: args.topic })
        return text(result)
      }

      case 'setup': {
        if (share?.active) return text('Stop sharing first (/multiplayer:unshare), then run setup.', true)
        const r = await runSetup(mcp, config, projectDir, { reset: !!args.reset })
        slack = null // pick up new tokens
        return text(r.text, !r.ok)
      }

      case 'stop_sharing': {
        if (!share?.active) return text('This session is not being shared.')
        await share.stop('The host stopped sharing.')
        share = null
        return text('Stopped sharing. The Slack thread is marked as ended.')
      }

      case 'share_status':
        return text(share?.active ? share.summary() : 'Not sharing. Run /multiplayer:share @people to start.')

      default:
        return text(`unknown tool: ${req.params.name}`, true)
    }
  } catch (err: any) {
    log('tool error', req.params.name, err)
    return text(`${req.params.name} failed: ${err?.data?.error ?? err?.message ?? err}`, true)
  }
})

// Files shared in threads are kept for a few days, then cleaned up.
try {
  const inbox = join(STATE_DIR, 'inbox')
  for (const d of readdirSync(inbox)) {
    const p = join(inbox, d)
    if (Date.now() - statSync(p).mtimeMs > 3 * 24 * 3600 * 1000) rmSync(p, { recursive: true, force: true })
  }
} catch {}

mcp.oninitialized = () => {
  log('mcp initialized', { client: mcp.getClientVersion() })
  maybeResume()
}
await mcp.connect(new StdioServerTransport())

/** A resumed conversation whose share ended when its session exited picks the thread back up. */
let resuming: Promise<void> | null = null
function maybeResume() {
  const rec = loadShare()
  if (!rec?.endedAt || Date.now() - rec.endedAt > RESUME_WINDOW_MS) return
  if (missingConfig(config).length || rec.hostUser !== config.hostUser) return
  // Only the same conversation (its id survives --continue/--resume), not just any
  // session resumed in this project.
  const sameConversation = rec.sessionId ? rec.sessionId === process.env.CLAUDE_CODE_SESSION_ID : resumedConversation()
  if (!sameConversation) return
  resuming = (async () => {
    try {
      share = newShare()
      await share.resume(rec)
    } catch (err) {
      log('resume failed', err)
      share = null
    }
  })().finally(() => {
    resuming = null
  })
}
log('mcp connected')

// ---- shutdown: mark the thread ended so people aren't talking to a dead session ----

let shuttingDown = false
async function shutdown(reason: string) {
  if (shuttingDown) return
  shuttingDown = true
  log('shutting down:', reason)
  setTimeout(() => process.exit(0), 4000).unref()
  try {
    if (share?.active) await share.stop("The host's Claude Code session ended. If they resume it (claude --continue), this thread picks back up.", { resumable: true })
  } catch (err) {
    log('stop on shutdown failed', err)
  }
  try {
    await slack?.disconnect()
  } catch {}
  peers.close()
  process.exit(0)
}
process.stdin.on('end', () => shutdown('stdin end'))
process.stdin.on('close', () => shutdown('stdin close'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGHUP', () => shutdown('SIGHUP'))
process.on('unhandledRejection', err => log('unhandledRejection', err))
process.on('uncaughtException', err => log('uncaughtException', err))
setInterval(() => {
  if (process.stdin.destroyed || process.stdin.readableEnded) shutdown('stdin gone')
}, 5000).unref()
