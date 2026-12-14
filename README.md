<img src="assets/icon.png" width="72" height="72" alt="">

# Multiplayer for Claude Code

[![test](https://github.com/dpenny52/agent2multiplayer/actions/workflows/test.yml/badge.svg)](https://github.com/dpenny52/agent2multiplayer/actions/workflows/test.yml)

**Share your local Claude Code terminal session into a Slack thread.** Teammates chat in the thread, Claude answers them in the *same* session on your laptop (same context, same files), and everything streams into Slack live, Claude Tag style: task cards for every tool call, Claude's narration, and the final answer.

<img src="assets/demo-thread.png" width="520" alt="A Slack thread: Doug asks Claude why the pagination tests fail; Claude's tool calls stream in as task cards, a Bash approval prompt is approved from Slack, Claude finds an off-by-one, fixes it after Doug says go ahead, and the tests pass.">

*A real thread: the question came from Slack, Claude ran in a terminal on a laptop, and both tool approvals were clicked in Slack.*

## Why

Claude Code runs on your machine with your repo, your tools and your shell. Sometimes you want a teammate in the loop: to watch, to steer, or to pick it up from their phone. Today that means screen sharing or copy-pasting. This plugin makes your session a Slack thread instead: no cloud sandbox, no second copy of the repo, one shared conversation.

## Quick start

You need macOS or Linux, [Bun](https://bun.sh) (`curl -fsSL https://bun.sh/install | bash`), and a Slack workspace where you can create apps.

**1. Install the plugin** (in Claude Code):

```
/plugin marketplace add dpenny52/agent2multiplayer
/plugin install multiplayer@agent2multiplayer
```

**2. Connect Slack, once:**

```
/multiplayer:setup
```

This opens Slack's *create app* page with everything pre-filled (pick your workspace → **Create** → **Install to Workspace**), then asks for two tokens in a form. The tokens go straight to `~/.claude/channels/slack-multiplayer/.env`; Claude never sees them. It finds your Slack account from your git email, joins your default channel for you, and offers to add a `claude-mp` command to your shell.

**3. Start Claude Code with the Slack channel turned on.** Channels are a Claude Code research preview, so for now Slack messages only reach sessions started with a flag. That's what `claude-mp` is:

```sh
claude-mp            # = claude --dangerously-load-development-channels plugin:multiplayer@agent2multiplayer
```

(Confirm the "local development" prompt.) On a Team or Enterprise plan, an admin can add `multiplayer@agent2multiplayer` to [`allowedChannelPlugins`](https://code.claude.com/docs/en/channels#restrict-which-channel-plugins-can-run); then plain `claude --channels plugin:multiplayer@agent2multiplayer` works, no prompt.

**4. Share:**

```
/multiplayer:share @alice @bob
```

That's it. Reply in the thread and Claude answers.

## How it works in the thread

- **Who can talk to Claude:** you (the host) and anyone you invite. Invite with `/multiplayer:share @name` or just **@mention them in the thread**. `remove @name` takes them out. Anyone else in the channel can watch; if they post, the bot privately tells them to ask you.
- **What's mirrored:** your terminal prompts, Claude's narration, a task card per tool call (with the command and its output), subagent work (↳), and the final answer, all streamed live. 👀 on a Slack message means Claude has it, ✅ means it answered.
- **Approvals:** when Claude needs permission (run a command, edit a file), the prompt shows up in the terminal as usual *and* in Slack with **Approve / Deny** buttons. Only you can press them (or reply `yes abcde`). Teammates can ask Claude for things, but they can't approve them.
- **Files and screenshots:** drop them in the thread. They're downloaded locally and Claude reads them (images included).
- **Interrupting:** Esc in the terminal stops Claude, and the thread shows it.
- **Ending:** `/multiplayer:unshare`, or just quit Claude Code. The thread is marked ended either way. Quit by accident? `claude-mp --continue` within 30 minutes picks the same thread back up, with the same people.

Started Claude Code without the flag? `/multiplayer:share` still works as a **view-only** mirror and tells you how to restart (`claude-mp --continue` keeps your conversation).

## Commands

| Command | What it does |
| --- | --- |
| `/multiplayer:setup` | Connect to Slack (add `reset` to start over) |
| `/multiplayer:share [@people] [#channel] [topic]` | Share this session; if already shared, invite more people |
| `/multiplayer:unshare` | Stop sharing |
| `/multiplayer:status` | Is this session shared, where, and who can talk to Claude |

## Security model

- A shared session runs **on your machine with your permissions**. Only invite people you'd let type into your terminal.
- **Everything in the session is visible in the thread**, including what you type in the terminal and what tools print. Don't share a session while you're working with secrets.
- Slack messages are gated on the **sender's** identity per thread (not the channel), and messages from anyone not invited never reach Claude.
- Tool approvals from Slack are **host-only**. Claude is told that everything it prints goes to Slack, and to be careful about secrets.
- If you run with permission prompts off (`--dangerously-skip-permissions`, or bypass mode), there's nothing to approve: invited people can get Claude to run anything. The thread header says so while that's the case.
- Tokens are stored with `0600` permissions in `~/.claude/channels/slack-multiplayer/.env` and never pass through the model.

## Under the hood

The plugin is a Claude Code [channel](https://code.claude.com/docs/en/channels): an MCP server that can push events into a running session.

- **Slack → session:** a Socket Mode connection (no public URL needed) receives thread messages and emits them as `notifications/claude/channel`. Permission prompts arrive via the channel permission relay and appear inline in the live message as Block Kit buttons, which are swapped for the outcome once answered.
- **Session → Slack:** plugin hooks (`UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`) call the server directly (`mcp_tool` hooks), and the server tails the session transcript for Claude's narration and for Esc interrupts. Output goes out with Slack's streaming API (`chat.startStream` / `appendStream` / `stopStream`) in timeline mode, rolling over to a new message before Slack's 10-minute / 12k-character / 50-task limits.
- **Several sessions at once:** each sharing session registers its threads locally; Slack spreads events across connections, so they forward each other's events over unix sockets.

## FAQ

**Whose Claude usage do teammates' messages use?** Yours: everything runs in your session, on your plan or API key.

**Can I approve tools from my phone?** Yes. The Approve / Deny buttons work in Slack's mobile app (only for the host).

**What if Claude asks me a question?** It shows up in the thread with its options so everyone can weigh in, but the answer is picked in the terminal.

**Can I share two sessions at once?** Yes, each gets its own thread. They coordinate locally so every Slack message reaches the right one.

**Does anything run in the cloud?** No. The bot connects out to Slack from your machine (Socket Mode); nothing needs a public URL or a server.

## Troubleshooting

- **Slack messages don't reach Claude:** the session wasn't started with the channel flag. Use `claude-mp` (see step 3).
- **"The agentic app experience is changing" banner** in Slack's app settings (apps made from an older version of the manifest): turn off *Agents → Mark this app as an agent app*. The plugin doesn't need it.
- **Logs:** `~/.claude/channels/slack-multiplayer/server.log`.
- **Private channel:** `/invite @claude-mp` in it first (the bot can only auto-join public channels).
- **Files shared in the thread don't reach Claude:** your Slack app predates the `files:read` scope. Add it under *OAuth & Permissions → Bot Token Scopes* and reinstall the app (or create a fresh one with `/multiplayer:setup reset`).

## Development

```sh
git clone https://github.com/dpenny52/agent2multiplayer && cd agent2multiplayer
(cd plugin && bun install && bun test)

# Run Claude Code with your working copy (disable an installed copy first:
# claude plugin disable multiplayer@agent2multiplayer)
claude --plugin-dir ./plugin --dangerously-load-development-channels plugin:multiplayer@inline
```

MIT licensed.
