# mcp-guard

Wrap any MCP server so that when it is offline (say, it lives inside a desktop app that is closed) the agent sees a clear status message instead of confusing errors.

mcp-guard is a stdio MCP server your client connects to. It connects to **one** upstream MCP (stdio command, SSE, or streamable HTTP):

- **Upstream up:** tools (plus prompts and resources) are proxied unchanged. Use `--prefix` to rename them.
- **Upstream down** (connect fails, process exits, health probe fails): zero upstream tools, `notifications/tools/list_changed`, and the server `instructions` become
  *"`<name>` is currently offline (its app is probably closed). This is expected, NOT an error. Its tools are unavailable until it is opened."*
- **Always:** a tiny tool `<name>_status` reports online/offline, the explanation and the last-seen time, for clients that ignore `list_changed`.
- A tool call that arrives while down returns a normal (non-error) result with the offline message.
- Every `--interval` seconds (default 5) it reconnects when down or probes when up. It starts fine with the upstream down and never exits because of it. Logs go to stderr only.

## Install / run

```bash
npx -y github:xenonisawesome/mcp-guard --help
```


```bash
mcp-guard --name foo --offline-message "Foo app is closed" -- npx some-mcp --flag   # stdio
mcp-guard --name foo --url http://localhost:8123/mcp                                 # streamable HTTP
mcp-guard --name foo --sse http://localhost:8123/sse                                 # SSE
mcp-guard --config foo.json
```

| Flag | Meaning |
|---|---|
| `--name` | Server name (required); adds the `<name>_status` tool |
| `--offline-message` | Reason in the offline text (default `its app is probably closed`) |
| `--prefix` | Prefix for upstream tool/prompt names (default none) |
| `--interval` | Seconds between reconnects/probes (default 5) |
| `--header "K: V"` | Extra HTTP header for `--url`/`--sse` (repeatable) |
| `--cwd` | Working directory for a stdio upstream |
| `--config` | JSON file; flags override it |

`<name>_status` is a reserved tool name: an upstream tool with exactly that name is ignored (with a warning on stderr); use `--prefix` to avoid it.

The stdio upstream inherits mcp-guard's environment, so `env` set for mcp-guard in your client config reaches it.

Config file (same keys as the flags, in camelCase):

```json
{
  "name": "foo",
  "offlineMessage": "Foo app is closed",
  "interval": 5,
  "command": "npx",
  "args": ["some-mcp", "--flag"],
  "env": { "FOO_TOKEN": "..." }
}
```

or `"url": "http://localhost:8123/mcp"` / `"sse": "..."` with optional `"headers": {}`.

## Claude Code `.mcp.json`

```json
{
  "mcpServers": {
    "foo": {
      "command": "npx",
      "args": ["-y", "github:xenonisawesome/mcp-guard", "--name", "foo", "--offline-message", "Foo app is closed", "--", "npx", "some-mcp", "--flag"]
    },
    "bar": {
      "command": "npx",
      "args": ["-y", "github:xenonisawesome/mcp-guard", "--name", "bar", "--url", "http://localhost:8123/mcp"]
    },
    "baz": {
      "command": "npx",
      "args": ["-y", "github:xenonisawesome/mcp-guard", "--config", "/path/to/baz.json"]
    }
  }
}
```

Keep the server key the same as before wrapping so tool names (`mcp__foo__...`) don't change.

## Convert existing servers with an agent

```bash
mcp-guard prompt
```

prints a self-contained prompt. Paste it to your agent (or pipe it: `mcp-guard prompt | claude`) and it will find your MCP config (`.mcp.json`, Claude Desktop, opencode, Cursor, VS Code) and rewrite the servers you pick to run through mcp-guard.

## Development

```bash
npm install
npm test   # builds, then runs end-to-end tests against fake stdio and HTTP upstreams that go up and down
```
