---
description: Share this session into a Slack thread so teammates can talk to Claude
argument-hint: "[@person ...] [#channel] [what you're working on]"
allowed-tools: mcp__plugin_multiplayer_slack__share_session, mcp__plugin_multiplayer_slack__setup
---

Share this Claude Code session to Slack by calling the `share_session` tool from the multiplayer plugin's `slack` MCP server.

Arguments from the user: $ARGUMENTS

- Every `@name` (or Slack member ID) goes in `invite`.
- A `#channel` goes in `channel`; leave it out otherwise.
- Any other words are a short description of the session: pass them as `topic`.

After the tool returns, reply with one short line: the thread link and who was invited. Mention any people it couldn't find.
