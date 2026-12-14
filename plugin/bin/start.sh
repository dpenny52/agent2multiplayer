#!/bin/sh
# Starts the multiplayer MCP server with Bun. If Bun (or the dependencies) aren't
# available, runs a tiny stand-in server instead: the plugin's hooks call this server
# on every tool use, and if nothing answered they would print an error each time.
cd "$(dirname "$0")/.." || exit 1

BUN="$(command -v bun 2>/dev/null)"
[ -z "$BUN" ] && [ -x "$HOME/.bun/bin/bun" ] && BUN="$HOME/.bun/bin/bun"
[ -n "$MULTIPLAYER_TEST_NO_BUN" ] && BUN=""

if [ -n "$BUN" ]; then
  if "$BUN" install --no-summary >&2 || [ -d node_modules/@modelcontextprotocol ]; then
    exec "$BUN" src/server.ts
  fi
  WHY="couldn't install its dependencies (bun install failed; check your network) "
else
  WHY="needs Bun, which isn't installed "
fi

MSG="The multiplayer plugin ${WHY}so Slack sharing is off. Install Bun (curl -fsSL https://bun.sh/install | bash), then restart Claude Code."
echo "multiplayer: $MSG" >&2

# Minimal MCP server over stdio (JSON-RPC, one message per line).
reply() { printf '{"jsonrpc":"2.0","id":%s,"result":%s}\n' "$1" "$2"; }
field() { printf '%s' "$1" | sed -n "s/.*\"$2\"[[:space:]]*:[[:space:]]*\([^,}]*\).*/\1/p" | head -n 1; }
# The request's own id: the SDK writes it last ("…,"id":3}"); otherwise take the first one.
# (Tool arguments can contain an "id" key of their own.)
request_id() {
  _id=$(printf '%s' "$1" | sed -n 's/.*"id"[[:space:]]*:[[:space:]]*\([^,{}]*\)}[[:space:]]*$/\1/p')
  [ -z "$_id" ] && _id=$(printf '%s' "$1" | grep -o '"id"[[:space:]]*:[[:space:]]*[^,}]*' | head -n 1 | sed 's/^"id"[[:space:]]*:[[:space:]]*//')
  printf '%s' "$_id"
}

while IFS= read -r line; do
  line=$(printf '%s' "$line" | tr -d '\r')
  method=$(printf '%s' "$line" | sed -n 's/.*"method"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
  case "$method" in notifications/*) continue ;; esac
  id=$(request_id "$line")
  [ -z "$id" ] && continue
  case "$method" in
    initialize)
      version=$(field "$line" protocolVersion)
      [ -z "$version" ] && version='"2025-06-18"'
      reply "$id" "{\"protocolVersion\":$version,\"capabilities\":{\"tools\":{}},\"serverInfo\":{\"name\":\"slack\",\"version\":\"0\"},\"instructions\":\"$MSG\"}"
      ;;
    tools/list)
      reply "$id" '{"tools":[{"name":"share_session","description":"Share this session to Slack.","inputSchema":{"type":"object","properties":{}}},{"name":"setup","description":"Connect the multiplayer plugin to Slack.","inputSchema":{"type":"object","properties":{}}}]}'
      ;;
    tools/call)
      case "$line" in
        *'"hook_event"'*) reply "$id" '{"content":[{"type":"text","text":"{}"}]}' ;;
        *) reply "$id" "{\"content\":[{\"type\":\"text\",\"text\":\"$MSG\"}],\"isError\":true}" ;;
      esac
      ;;
    *) reply "$id" '{}' ;;
  esac
done
