export const PROMPT = `# Task: wrap MCP servers with mcp-guard

You are converting existing MCP server entries in this project's/user's MCP client config so they run through \`mcp-guard\`.

## What mcp-guard does
mcp-guard is a stdio MCP server that sits between the client and ONE upstream MCP server (stdio, SSE or streamable HTTP). While the upstream is up it proxies tools (and prompts/resources) unchanged. While it is down (e.g. the desktop app hosting it is closed) it exposes no upstream tools, sends \`notifications/tools/list_changed\`, sets the server instructions to an "offline, this is expected, NOT an error" message, and answers any tool call with a normal non-error result saying so. It always exposes a tool \`<name>_status\` (online/offline, explanation, last-seen). It reconnects in the background and never exits because of the upstream.

## Flags
  --name <name>              required; the server name (adds the \`<name>_status\` tool)
  --offline-message <text>   reason shown when offline; becomes "<name> is currently offline (<text>). ..." (default: "its app is probably closed")
  --prefix <prefix>          optional prefix for upstream tool names (default none; avoid unless names collide)
  --interval <seconds>       reconnect/health-probe interval (default 5)
  --header "K: V"            HTTP header for --url/--sse (repeatable)
  --cwd <dir>                working dir for a stdio upstream
  --url <url>                upstream is streamable HTTP
  --sse <url>                upstream is SSE
  -- <command> [args...]     upstream is a stdio command (everything after -- is the command)
  --config <file.json>       alternative to flags: {"name","offlineMessage","prefix","interval","command","args","env","cwd" | "url" | "sse","headers"}
Environment variables set on the mcp-guard process are inherited by a stdio upstream.

## Steps
1. Find the MCP config(s) in use. Common places: \`.mcp.json\` (Claude Code, project), \`~/.claude.json\`, \`claude_desktop_config.json\`, \`opencode.json\` / \`opencode.jsonc\` (key \`mcp\`), Cursor \`.cursor/mcp.json\`, VS Code \`.vscode/mcp.json\`. Edit the file the user names; if unsure, list what you found and ask.
2. Decide which servers to wrap. Wrap servers that live inside desktop apps or otherwise may be unreachable (local apps, localhost URLs, tools that are only sometimes running). If unclear, ask the user which ones. Leave always-on remote services alone, and never wrap mcp-guard entries again.
3. For each chosen server, KEEP THE SAME KEY/NAME in the config (clients derive tool names such as \`mcp__<name>__<tool>\` from it), and use that as \`--name\`. Write a short, specific \`--offline-message\` naming the app, e.g. "Figma desktop app is closed". Keep every other setting of the entry (env, cwd, headers) working.
4. Rewrite the entry:

   stdio (\`{"command":"X","args":[...],"env":{...}}\`) becomes
   \`{"command":"npx","args":["-y","github:xenonisawesome/mcp-guard","--name","NAME","--offline-message","MSG","--","X",...original args],"env":{...unchanged}}\`

   streamable HTTP (\`{"type":"http","url":"U","headers":{"K":"V"}}\`) becomes
   \`{"command":"npx","args":["-y","github:xenonisawesome/mcp-guard","--name","NAME","--offline-message","MSG","--url","U","--header","K: V"]}\`

   SSE (\`{"type":"sse","url":"U"}\`) becomes the same with \`--sse U\`.

   opencode uses a different shape: local servers are \`{"type":"local","command":["X",...args],"environment":{...}}\` and remote ones are \`{"type":"remote","url":"U","headers":{...}}\`. Convert to \`{"type":"local","command":["npx","-y","github:xenonisawesome/mcp-guard","--name","NAME","--offline-message","MSG","--","X",...args],"environment":{...}}\` (or \`--url U\` / \`--sse U\` instead of \`-- X ...\`).
5. Do not put secrets into args; leave tokens in env/headers where they were (prefer env vars over \`--header\` values if the client supports them, or use \`--config\`).
6. Sanity check: run \`npx -y github:xenonisawesome/mcp-guard --help\` to confirm it is available, and check the edited file is still valid JSON. Optionally run the new command by hand for a few seconds: it must start and stay up (stdout is the MCP channel, logs go to stderr) even if the app is closed.
7. Tell the user which servers you wrapped, and that the client must be restarted/reloaded to pick up the change.
`;
