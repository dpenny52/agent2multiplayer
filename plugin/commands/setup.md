---
description: Connect the multiplayer plugin to your Slack workspace
allowed-tools: mcp__plugin_multiplayer_slack__setup
---

Call the `setup` tool from the multiplayer plugin's `slack` MCP server. If the user passed "reset" in $ARGUMENTS, call it with `reset: true`.

It opens the Slack app creation page and asks the user for tokens in a form; the tokens never go through you. When it returns, relay its result to the user briefly, including the launch command it suggests.
