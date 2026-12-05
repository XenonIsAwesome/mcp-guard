import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

export type Upstream =
  | { type: "stdio"; command: string; args: string[]; env?: Record<string, string>; cwd?: string }
  | { type: "http" | "sse"; url: string; headers?: Record<string, string> };

export interface GuardConfig {
  name: string;
  /** Reason shown in the offline message, e.g. "Foo app is closed". */
  offlineMessage?: string;
  prefix?: string;
  /** Seconds between reconnect attempts / health probes. */
  interval: number;
  upstream: Upstream;
}

export const USAGE = `mcp-guard: keep an agent informed when an MCP server is offline

Usage:
  mcp-guard --name <name> [options] -- <command> [args...]   upstream over stdio
  mcp-guard --name <name> [options] --url <url>              upstream over streamable HTTP
  mcp-guard --name <name> [options] --sse <url>              upstream over SSE
  mcp-guard --config <file.json>
  mcp-guard prompt                                           print an agent prompt that converts an existing MCP config

Options:
  --name <name>              Server name; adds the always-on tool <name>_status (required)
  --offline-message <text>   Reason shown when offline (default: "its app is probably closed")
  --prefix <prefix>          Prefix upstream tool/prompt names (default: none)
  --interval <seconds>       Reconnect/health-probe interval (default: 5)
  --header "K: V"            Extra HTTP header for --url/--sse (repeatable)
  --cwd <dir>                Working directory for the stdio upstream
  --config <file.json>       Read settings from JSON; flags override it
`;

interface FileConfig {
  name?: string;
  offlineMessage?: string;
  prefix?: string;
  interval?: number;
  url?: string;
  sse?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  headers?: Record<string, string>;
}

export function parseConfig(argv: string[]): GuardConfig | "help" {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      name: { type: "string" },
      "offline-message": { type: "string" },
      prefix: { type: "string" },
      interval: { type: "string" },
      url: { type: "string" },
      sse: { type: "string" },
      config: { type: "string" },
      header: { type: "string", multiple: true },
      cwd: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return "help";

  const file: FileConfig = values.config ? JSON.parse(readFileSync(values.config, "utf8")) : {};
  const name = values.name ?? file.name;
  if (!name) throw new Error("--name is required");

  const headers: Record<string, string> = { ...file.headers };
  for (const h of values.header ?? []) {
    const i = h.indexOf(":");
    if (i < 1) throw new Error(`Bad --header "${h}", expected "Key: Value"`);
    headers[h.slice(0, i).trim()] = h.slice(i + 1).trim();
  }

  // Flags win over the config file, so a CLI transport choice replaces the file's.
  const cliTransport = positionals.length > 0 || values.url || values.sse;
  const command = positionals[0] ?? (cliTransport ? undefined : file.command);
  const url = values.url ?? (cliTransport ? undefined : file.url);
  const sse = values.sse ?? (cliTransport ? undefined : file.sse);
  if ([command, url, sse].filter(Boolean).length !== 1) {
    throw new Error("Specify exactly one upstream: -- <command...>, --url <url>, or --sse <url>");
  }

  let upstream: Upstream;
  if (command) {
    const args = positionals.length > 0 ? positionals.slice(1) : (file.args ?? []);
    upstream = { type: "stdio", command, args, env: file.env, cwd: values.cwd ?? file.cwd };
  } else {
    upstream = { type: url ? "http" : "sse", url: (url ?? sse)!, headers };
  }

  const interval = Number(values.interval ?? file.interval ?? 5);
  if (!(interval > 0)) throw new Error("--interval must be a positive number of seconds");

  return {
    name,
    offlineMessage: values["offline-message"] ?? file.offlineMessage,
    prefix: values.prefix ?? file.prefix,
    interval,
    upstream,
  };
}
