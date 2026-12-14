// /multiplayer:setup: get a Slack app connected with as little copy-pasting as
// possible. Tokens are collected through an MCP elicitation form, so they go
// straight to this server's config file and never pass through Claude's context.

import { readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'fs'
import { homedir } from 'os'
import { join, dirname, basename } from 'path'
import { spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebClient } from '@slack/web-api'
import { ENV_FILE, STATE_DIR, type Config } from './config.ts'
import { LAUNCH_COMMAND, channelEnabled } from './launch.ts'
import { log } from './log.ts'

const MANIFEST_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'slack-app-manifest.json')

export function createAppUrl(): string {
  const manifest = readFileSync(MANIFEST_PATH, 'utf8')
  return 'https://api.slack.com/apps?new_app=1&manifest_json=' + encodeURIComponent(JSON.stringify(JSON.parse(manifest)))
}

let linkServer: ReturnType<typeof Bun.serve> | null = null

/** A short localhost link that redirects to `url`, since manifest URLs are ~1.5KB of percent-encoding. */
function shortLink(url: string): string {
  try {
    linkServer?.stop(true)
    linkServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.redirect(url, 302) })
    const server = linkServer
    setTimeout(() => server.stop(true), 30 * 60 * 1000).unref?.()
    return `http://127.0.0.1:${server.port}/new-slack-app`
  } catch {
    return url
  }
}

function gitEmail(cwd: string): string | undefined {
  const r = spawnSync('git', ['-C', cwd, 'config', 'user.email'], { encoding: 'utf8', timeout: 2000 })
  return r.status === 0 ? r.stdout.trim() || undefined : undefined
}

export function writeEnv(values: Record<string, string | undefined>) {
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 })
  let existing = ''
  try {
    existing = readFileSync(ENV_FILE, 'utf8')
  } catch {}
  const lines = existing.split('\n').filter(l => l.trim() && !Object.keys(values).some(k => l.startsWith(k + '=')))
  for (const [k, v] of Object.entries(values)) if (v) lines.push(`${k}=${v}`)
  writeFileSync(ENV_FILE, lines.join('\n') + '\n', { mode: 0o600 })
  for (const [k, v] of Object.entries(values)) if (v) process.env[k] = v
}

type Form = Record<string, { type: 'string'; title: string; description?: string; default?: string }>

async function ask(mcp: Server, message: string, fields: Form, required: string[]): Promise<Record<string, string> | null> {
  const res: any = await mcp.elicitInput({
    mode: 'form',
    message,
    requestedSchema: { type: 'object', properties: fields, required },
  } as any)
  if (res.action !== 'accept') return null
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(res.content ?? {})) if (typeof v === 'string') out[k] = v.trim()
  return out
}

const ALIAS_LINE = `alias claude-mp='${LAUNCH_COMMAND}'`

/** Add `alias claude-mp=…` to the user's shell config, if they want it. Returns a status line. */
async function offerAlias(mcp: Server): Promise<string | undefined> {
  const shell = basename(process.env.SHELL ?? '')
  const rc =
    process.env.SLACK_MP_RC_FILE ??
    (shell === 'zsh' ? join(homedir(), '.zshrc') : shell === 'bash' ? join(homedir(), '.bashrc') : undefined)
  if (!rc) return undefined
  let current = ''
  try {
    current = readFileSync(rc, 'utf8')
  } catch {}
  if (/alias claude-mp=/.test(current)) return '✓ You already have a `claude-mp` alias.'
  const res: any = await mcp
    .elicitInput({
      mode: 'form',
      message: `Slack messages only reach sessions started with a long flag. Add a short \`claude-mp\` command for it to ${rc.replace(homedir(), '~')}?`,
      requestedSchema: {
        type: 'object',
        properties: { add_alias: { type: 'boolean', title: 'Add the claude-mp alias', default: true } },
        required: ['add_alias'],
      },
    } as any)
    .catch(() => null)
  if (res?.action !== 'accept' || !res.content?.add_alias) return undefined
  try {
    appendFileSync(rc, `${current.endsWith('\n') || !current ? '' : '\n'}\n# Claude Code multiplayer: Slack messages reach sessions started with this\n${ALIAS_LINE}\n`)
    return `✓ Added \`claude-mp\` to ${rc.replace(homedir(), '~')}.`
  } catch (err) {
    return `! Couldn't write ${rc}: ${String(err)}. Add this yourself: ${ALIAS_LINE}`
  }
}

export interface SetupResult {
  ok: boolean
  text: string
}

export async function runSetup(mcp: Server, config: Config, cwd: string, opts: { reset?: boolean }): Promise<SetupResult> {
  const lines: string[] = []

  // ---- 1. tokens
  let botToken = opts.reset ? undefined : config.botToken
  let appToken = opts.reset ? undefined : config.appToken
  if (!botToken || !appToken) {
    const link = shortLink(createAppUrl())
    // Offer to open the "create app from manifest" page. Best effort: not every client supports URL mode.
    try {
      const elicitationId = `create-app-${Date.now()}`
      const r: any = await mcp.elicitInput({
        mode: 'url',
        message: 'Create the Slack app: the manifest is pre-filled, just pick your workspace and click Create.',
        url: link,
        elicitationId,
      } as any)
      // There's nothing to wait for on our side; let the client move straight on to the token form.
      if (r?.action === 'accept') await mcp.createElicitationCompletionNotifier(elicitationId)().catch(() => {})
    } catch (err) {
      log('url elicitation unavailable', String(err))
    }
    const got = await ask(
      mcp,
      `Paste your Slack app's two tokens. (App setup page: ${link})`,
      {
        bot_token: {
          type: 'string',
          title: 'Bot User OAuth Token',
          description: 'xoxb-…  From "Install App" in the sidebar: Install to Workspace, then copy it',
        },
        app_token: {
          type: 'string',
          title: 'App-Level Token',
          description: 'xapp-…  From "Basic Information" → App-Level Tokens → Generate, with scope connections:write',
        },
      },
      ['bot_token', 'app_token'],
    )
    if (!got) return { ok: false, text: 'Setup cancelled. Run /multiplayer:setup again whenever you are ready.' }
    botToken = got.bot_token
    appToken = got.app_token
  }
  if (!botToken?.startsWith('xoxb-')) return { ok: false, text: 'That bot token doesn\'t look right: it should start with xoxb-. Run /multiplayer:setup again.' }
  if (!appToken?.startsWith('xapp-')) return { ok: false, text: 'That app-level token doesn\'t look right: it should start with xapp-. Run /multiplayer:setup again.' }

  const web = new WebClient(botToken)
  let team: any
  try {
    team = await web.auth.test()
  } catch (err: any) {
    return { ok: false, text: `Slack rejected the bot token (${err?.data?.error ?? err}). Double-check it and run /multiplayer:setup again.` }
  }
  try {
    const r = await fetch('https://slack.com/api/apps.connections.open', {
      method: 'POST',
      headers: { Authorization: `Bearer ${appToken}` },
    })
    const body: any = await r.json()
    if (!body.ok) throw new Error(body.error)
  } catch (err: any) {
    return {
      ok: false,
      text: `The app-level token didn't work (${err?.message ?? err}). Make sure Socket Mode is on and the token has connections:write, then run /multiplayer:setup again.`,
    }
  }
  writeEnv({ SLACK_BOT_TOKEN: botToken, SLACK_APP_TOKEN: appToken })
  config.botToken = botToken
  config.appToken = appToken
  lines.push(`✓ Connected to the ${team.team} Slack workspace as @${team.user}.`)

  // ---- 2. who is the host?
  let host: any
  if (config.hostUser && !opts.reset) {
    host = (await web.users.info({ user: config.hostUser }).catch(() => null))?.user
  }
  if (!host) {
    const email = gitEmail(cwd)
    if (email) host = (await web.users.lookupByEmail({ email }).catch(() => null))?.user
    if (host) lines.push(`✓ Found you on Slack from your git email (${email}).`)
  }
  while (!host) {
    const got = await ask(
      mcp,
      'Which Slack account is yours? You become the host: the only one who can invite people and approve tools from Slack.',
      { who: { type: 'string', title: 'Your Slack email, @handle or display name' } },
      ['who'],
    )
    if (!got) return { ok: false, text: lines.concat('Setup stopped before picking your Slack account.').join('\n') }
    const q = got.who.replace(/^@/, '').toLowerCase()
    if (q.includes('@')) host = (await web.users.lookupByEmail({ email: q }).catch(() => null))?.user
    if (!host) {
      const all: any[] = []
      let cursor: string | undefined
      do {
        const r: any = await web.users.list({ limit: 200, cursor })
        all.push(...(r.members ?? []))
        cursor = r.response_metadata?.next_cursor || undefined
      } while (cursor)
      host = all.find(
        u =>
          !u.is_bot &&
          !u.deleted &&
          [u.name, u.profile?.display_name, u.real_name, u.profile?.email].some((v: string) => v?.toLowerCase() === q),
      )
    }
    if (!host) lines.push(`✗ Couldn't find "${got.who}" on Slack.`)
  }
  writeEnv({ SLACK_HOST_USER: host.id })
  config.hostUser = host.id
  if (!lines.some(l => l.includes('git email'))) lines.push(`✓ You're @${host.profile?.display_name || host.name} on Slack.`)

  // ---- 3. default channel
  if (!config.defaultChannel || opts.reset) {
    const got = await ask(
      mcp,
      'Which channel should /multiplayer:share post to by default? (You can always pick another: /multiplayer:share #other-channel)',
      { channel: { type: 'string', title: 'Default channel', default: '#claude' } },
      ['channel'],
    )
    const name = (got?.channel || '').replace(/^#/, '').trim()
    if (name) {
      let chan: any
      let cursor: string | undefined
      do {
        const r: any = await web.conversations.list({ types: 'public_channel,private_channel', exclude_archived: true, limit: 1000, cursor })
        chan = (r.channels ?? []).find((c: any) => c.name === name.toLowerCase() || c.id === name)
        cursor = chan ? undefined : r.response_metadata?.next_cursor || undefined
      } while (cursor)
      if (!chan) {
        lines.push(`✗ No channel called #${name} that the bot can see. Create it (or /invite @${team.user} into a private one) and run /multiplayer:setup again, or pass a channel to /multiplayer:share each time.`)
      } else {
        if (!chan.is_member) {
          const joined = await web.conversations.join({ channel: chan.id }).catch(() => null)
          if (!joined) lines.push(`! The bot isn't in #${chan.name} yet. Run /invite @${team.user} in that channel.`)
        }
        writeEnv({ SLACK_DEFAULT_CHANNEL: chan.id })
        config.defaultChannel = chan.id
        lines.push(`✓ Sessions will be shared to #${chan.name} by default.`)
      }
    }
  }

  lines.push('', `Config saved to ${ENV_FILE}.`)
  // ---- 4. offer a `claude-mp` alias for the launch command
  const alias = await offerAlias(mcp)
  if (alias) lines.push(alias)

  if (channelEnabled() === true) {
    lines.push('', '✓ This session can receive Slack messages. Run /multiplayer:share @teammate to start.')
  } else if (alias?.startsWith('✓')) {
    lines.push('', 'Open a new terminal and start Claude Code with `claude-mp` (add --continue to keep this conversation), then run /multiplayer:share @teammate.')
  } else {
    lines.push(
      '',
      'To let Slack messages into a session, start Claude Code with the channel enabled:',
      `  ${LAUNCH_COMMAND}`,
      'Tip: add an alias, e.g. `alias claude-mp="' + LAUNCH_COMMAND + '"`.',
      'Then run /multiplayer:share @teammate in any session.',
    )
  }
  return { ok: true, text: lines.join('\n') }
}
