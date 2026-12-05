import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  ErrorCode,
  GetPromptRequestSchema,
  GetPromptResultSchema,
  ListPromptsRequestSchema,
  ListPromptsResultSchema,
  ListResourceTemplatesRequestSchema,
  ListResourceTemplatesResultSchema,
  ListResourcesRequestSchema,
  ListResourcesResultSchema,
  ListToolsRequestSchema,
  ListToolsResultSchema,
  McpError,
  PromptListChangedNotificationSchema,
  ReadResourceRequestSchema,
  ReadResourceResultSchema,
  ResourceListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { GuardConfig } from "./config.js";

const CONNECT_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 5_000;
const CALL_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_REASON = "its app is probably closed";

export const log = (msg: string) => process.stderr.write(`[mcp-guard] ${msg}\n`);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class Guard {
  readonly server: Server;
  readonly statusTool: string;
  private client?: Client;
  private tools: Tool[] = [];
  private lastSeen?: Date;
  private lastError?: string;
  private downstreamReady = false;
  private stopped = false;
  private busy = false;
  private timer?: NodeJS.Timeout;

  constructor(private cfg: GuardConfig, version = "0.0.0") {
    this.statusTool = `${cfg.name}_status`;
    this.server = new Server(
      { name: `mcp-guard:${cfg.name}`, version },
      {
        capabilities: {
          tools: { listChanged: true },
          prompts: { listChanged: true },
          resources: { listChanged: true },
        },
        instructions: this.offlineText(),
      },
    );
    this.server.oninitialized = () => (this.downstreamReady = true);
    this.registerHandlers();
  }

  // ---- messages ----------------------------------------------------------

  private offlineText(): string {
    const reason = this.cfg.offlineMessage ?? DEFAULT_REASON;
    return (
      `${this.cfg.name} is currently offline (${reason}). This is expected, NOT an error. ` +
      `Its tools are unavailable until it is opened.`
    );
  }

  private statusText(): string {
    const seen = this.lastSeen
      ? `${this.lastSeen.toISOString()} (${Math.round((Date.now() - this.lastSeen.getTime()) / 1000)}s ago)`
      : "never (since mcp-guard started)";
    if (this.client) {
      return `${this.cfg.name}: ONLINE\nLast seen: ${seen}\nIts tools are available.`;
    }
    return `${this.cfg.name}: OFFLINE\n${this.offlineText()}\nLast seen: ${seen}\nmcp-guard retries every ${this.cfg.interval}s and will announce when it is back.`;
  }

  private textResult(text: string) {
    return { content: [{ type: "text" as const, text }] };
  }

  // ---- lifecycle ---------------------------------------------------------

  /** Try once to connect, then keep retrying / probing in the background. Never throws. */
  async start(): Promise<void> {
    await this.tick();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    const c = this.client;
    this.client = undefined;
    return c?.close().catch(() => {});
  }

  private schedule() {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.tick(), this.cfg.interval * 1000);
  }

  private async tick() {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      if (this.client) await this.probe(this.client);
      else await this.connect();
    } catch (e) {
      log(`unexpected error: ${errText(e)}`);
    } finally {
      this.busy = false;
      this.schedule();
    }
  }

  private async probe(client: Client) {
    try {
      await client.ping({ timeout: PROBE_TIMEOUT_MS });
      this.lastSeen = new Date();
    } catch (e) {
      this.markDown(client, `health probe failed: ${errText(e)}`);
    }
  }

  private makeTransport(): Transport {
    const u = this.cfg.upstream;
    if (u.type === "stdio") {
      return new StdioClientTransport({
        command: u.command,
        args: u.args,
        cwd: u.cwd,
        // Pass the guard's own environment through, so env set for the guard in the client's config reaches the upstream.
        env: { ...getDefaultEnvironment(), ...(process.env as Record<string, string>), ...u.env },
        stderr: "inherit",
      });
    }
    const headers = u.headers ?? {};
    const requestInit = { headers };
    if (u.type === "http") return new StreamableHTTPClientTransport(new URL(u.url), { requestInit });
    return new SSEClientTransport(new URL(u.url), {
      requestInit,
      eventSourceInit: {
        fetch: (url, init) => fetch(url, { ...init, headers: { ...(init?.headers as Record<string, string>), ...headers } }),
      },
    });
  }

  private async connect() {
    const client = new Client({ name: "mcp-guard", version: "0.1.0" }, { capabilities: {} });
    client.onclose = () => this.markDown(client, "connection closed");
    client.onerror = (e) => log(`upstream error: ${errText(e)}`);
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      if (this.client !== client) return;
      this.tools = await this.fetchTools(client).catch(() => this.tools);
      this.notify("tools");
    });
    client.setNotificationHandler(PromptListChangedNotificationSchema, async () => { if (this.client === client) this.notify("prompts"); });
    client.setNotificationHandler(ResourceListChangedNotificationSchema, async () => { if (this.client === client) this.notify("resources"); });

    try {
      await client.connect(this.makeTransport(), { timeout: CONNECT_TIMEOUT_MS });
      const tools = await this.fetchTools(client);
      if (this.stopped) {
        // stop() ran while we were connecting: not an upstream failure, just don't keep the new client.
        await client.close().catch(() => {});
        return;
      }
      this.client = client;
      this.tools = tools;
    } catch (e) {
      const msg = errText(e);
      if (msg !== this.lastError) log(`upstream unavailable: ${msg}`);
      this.lastError = msg;
      await client.close().catch(() => {});
      return;
    }
    this.lastError = undefined;
    this.lastSeen = new Date();
    this.setInstructions(client.getInstructions());
    log(`upstream online (${this.tools.length} tools)`);
    this.notifyAll();
  }

  private markDown(client: Client, reason: string) {
    if (this.client !== client) return;
    this.client = undefined;
    this.tools = [];
    this.lastError = reason;
    log(`upstream went offline: ${reason}`);
    this.setInstructions(this.offlineText());
    client.close().catch(() => {});
    this.notifyAll();
  }

  /** Instructions are sent at initialize time; the SDK only takes them in the constructor, so update the field. */
  private setInstructions(text: string | undefined) {
    (this.server as unknown as { _instructions?: string })._instructions = text;
  }

  private notifyAll() {
    for (const k of ["tools", "prompts", "resources"] as const) this.notify(k);
  }

  private notify(kind: "tools" | "prompts" | "resources") {
    if (!this.downstreamReady) return;
    const send =
      kind === "tools" ? this.server.sendToolListChanged()
      : kind === "prompts" ? this.server.sendPromptListChanged()
      : this.server.sendResourceListChanged();
    send.catch((e) => log(`could not send ${kind} list_changed: ${errText(e)}`));
  }

  private async fetchTools(client: Client): Promise<Tool[]> {
    if (!client.getServerCapabilities()?.tools) return [];
    const out: Tool[] = [];
    let cursor: string | undefined;
    do {
      const r = await client.request({ method: "tools/list", params: { cursor } }, ListToolsResultSchema);
      out.push(...r.tools);
      cursor = r.nextCursor;
    } while (cursor);
    // The status tool name is reserved: an upstream tool with the same (prefixed) name would be unreachable.
    return out.filter((t) => {
      const clash = this.addPrefix(t.name) === this.statusTool;
      if (clash) log(`ignoring upstream tool "${t.name}": the name is reserved for the status tool (use --prefix)`);
      return !clash;
    });
  }

  // ---- request handling --------------------------------------------------

  private addPrefix(n: string) {
    return (this.cfg.prefix ?? "") + n;
  }

  private stripPrefix(n: string): string | undefined {
    const p = this.cfg.prefix ?? "";
    return n.startsWith(p) ? n.slice(p.length) : undefined;
  }

  /**
   * True only for real transport failures ("the upstream is gone"). An upstream error response, a client-side
   * cancellation, or a result that fails schema parsing leaves a healthy connection alone.
   */
  private isGone(client: Client, e: unknown, signal?: AbortSignal) {
    if (this.client !== client) return true; // already marked down (e.g. onclose fired mid-call)
    if (signal?.aborted) return false;
    if (e instanceof McpError) return e.code === ErrorCode.ConnectionClosed;
    if (e instanceof Error && e.name === "ZodError") return false;
    return true; // fetch failed, SSE/HTTP transport errors, ...
  }

  private registerHandlers() {
    const s = this.server;

    s.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: this.statusTool,
          description: `Report whether ${this.cfg.name} is online or offline, why, and when it was last seen.`,
          inputSchema: { type: "object" as const, properties: {} },
        },
        ...this.tools.map((t) => ({ ...t, name: this.addPrefix(t.name) })),
      ],
    }));

    s.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
      const name = req.params.name;
      if (name === this.statusTool) return this.textResult(this.statusText());
      const client = this.client;
      // Down (or a stale cached tool list): a plain, non-error result.
      if (!client) return this.textResult(this.offlineText());
      const upstreamName = this.stripPrefix(name);
      if (upstreamName === undefined) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${name}`);
      const progressToken = req.params._meta?.progressToken;
      try {
        const r = await client.request(
          { method: "tools/call", params: { ...req.params, name: upstreamName } },
          CallToolResultSchema,
          {
            timeout: CALL_TIMEOUT_MS,
            signal: extra.signal,
            // Upstream progress counts as activity, and is relayed under the downstream caller's own token.
            resetTimeoutOnProgress: true,
            ...(progressToken !== undefined && {
              onprogress: (p) =>
                void extra.sendNotification({ method: "notifications/progress", params: { ...p, progressToken } }).catch(() => {}),
            }),
          },
        );
        this.lastSeen = new Date();
        return r;
      } catch (e) {
        if (!this.isGone(client, e, extra.signal)) throw e;
        this.markDown(client, `call failed: ${errText(e)}`);
        return this.textResult(this.offlineText());
      }
    });

    // Prompts and resources: live pass-through, empty when offline.
    const passthrough = async <T>(
      cap: "prompts" | "resources",
      method: string,
      params: Record<string, unknown> | undefined,
      schema: Parameters<Client["request"]>[1],
      whenDown: T,
      signal?: AbortSignal,
    ): Promise<T> => {
      const client = this.client;
      if (!client) return whenDown;
      if (!client.getServerCapabilities()?.[cap]) return whenDown;
      try {
        return (await client.request({ method, params } as never, schema, { signal })) as T;
      } catch (e) {
        if (!this.isGone(client, e, signal)) throw e;
        this.markDown(client, `request failed: ${errText(e)}`);
        return whenDown;
      }
    };
    const needUp = () => {
      throw new McpError(ErrorCode.InvalidRequest, this.offlineText());
    };
    /** get/read need a live upstream that supports the capability; say which one is missing. */
    const requireCap = (cap: "prompts" | "resources") => {
      if (!this.client) needUp();
      if (!this.client!.getServerCapabilities()?.[cap]) {
        throw new McpError(ErrorCode.MethodNotFound, `${this.cfg.name} does not support ${cap}`);
      }
    };

    s.setRequestHandler(ListPromptsRequestSchema, async (req, extra) => {
      const r: any = await passthrough("prompts", "prompts/list", req.params, ListPromptsResultSchema, { prompts: [] }, extra.signal);
      return { ...r, prompts: r.prompts.map((p: any) => ({ ...p, name: this.addPrefix(p.name) })) };
    });
    s.setRequestHandler(GetPromptRequestSchema, async (req, extra) => {
      const name = this.stripPrefix(req.params.name);
      if (name === undefined) throw new McpError(ErrorCode.InvalidParams, `Unknown prompt: ${req.params.name}`);
      requireCap("prompts");
      const r = await passthrough<any>("prompts", "prompts/get", { ...req.params, name }, GetPromptResultSchema, undefined, extra.signal);
      return r ?? needUp();
    });
    s.setRequestHandler(ListResourcesRequestSchema, (req, extra) =>
      passthrough<any>("resources", "resources/list", req.params, ListResourcesResultSchema, { resources: [] }, extra.signal));
    s.setRequestHandler(ListResourceTemplatesRequestSchema, (req, extra) =>
      passthrough<any>("resources", "resources/templates/list", req.params, ListResourceTemplatesResultSchema, { resourceTemplates: [] }, extra.signal));
    s.setRequestHandler(ReadResourceRequestSchema, async (req, extra) => {
      requireCap("resources");
      const r = await passthrough<any>("resources", "resources/read", req.params, ReadResourceResultSchema, undefined, extra.signal);
      return r ?? needUp();
    });
  }
}
