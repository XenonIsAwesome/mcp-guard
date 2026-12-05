import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { buildFake } from "./fake-server.js";

const dir = fileURLToPath(new URL(".", import.meta.url)); // dist/test
const CLI = join(dir, "../src/cli.js");
const FAKE_STDIO = join(dir, "fake-stdio.js");
const tmp = mkdtempSync(join(tmpdir(), "mcp-guard-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const text = (r: any) => r.content.map((c: any) => c.text).join("\n");

/** Connect a client to a freshly spawned mcp-guard. */
async function connectGuard(args: string[], env: Record<string, string> = {}) {
  const client = new Client({ name: "test", version: "0" }, { capabilities: {} });
  let changes = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => void changes++);
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, ...args], env: { ...(process.env as any), ...env }, stderr: "inherit" }));
  const toolNames = async () => (await client.listTools()).tools.map((t) => t.name).sort();
  const waitForTools = async (want: string[]) => {
    const deadline = Date.now() + 20_000;
    let got: string[] = [];
    while (Date.now() < deadline) {
      got = await toolNames();
      if (JSON.stringify(got) === JSON.stringify(want)) return;
      await sleep(100);
    }
    assert.fail(`tools never became ${want}, last saw ${got}`);
  };
  return { client, toolNames, waitForTools, changes: () => changes };
}

const UP = ["die", "echo", "foo_status"];
const DOWN = ["foo_status"];

test("stdio upstream: down at launch, comes up, dies mid-session, comes back", async () => {
  const flag = join(tmp, "down");
  writeFileSync(flag, "");
  const g = await connectGuard(
    ["--name", "foo", "--offline-message", "Foo app is closed", "--interval", "1", "--", process.execPath, FAKE_STDIO],
    { FAKE_DOWN_FILE: flag },
  );
  try {
    // Offline at launch: only the status tool, clear instructions, no error results.
    assert.deepEqual(await g.toolNames(), DOWN);
    assert.match(g.client.getInstructions() ?? "", /foo is currently offline \(Foo app is closed\)\. This is expected, NOT an error/);
    let r: any = await g.client.callTool({ name: "foo_status", arguments: {} });
    assert.match(text(r), /foo: OFFLINE/);
    assert.match(text(r), /never/);
    r = await g.client.callTool({ name: "echo", arguments: { text: "hi" } });
    assert.ok(!r.isError);
    assert.match(text(r), /currently offline/);

    // App opens.
    rmSync(flag);
    const before = g.changes();
    await g.waitForTools(UP);
    assert.ok(g.changes() > before, "list_changed was sent when upstream came up");
    r = await g.client.callTool({ name: "foo_status", arguments: {} });
    assert.match(text(r), /foo: ONLINE/);
    assert.doesNotMatch(text(r), /never/);
    r = await g.client.callTool({ name: "echo", arguments: { text: "hi" } });
    assert.equal(text(r), "echo: hi");

    // App closes mid-session (and stays closed).
    writeFileSync(flag, "");
    const mid = g.changes();
    await g.client.callTool({ name: "die", arguments: {} });
    await g.waitForTools(DOWN);
    assert.ok(g.changes() > mid, "list_changed was sent when upstream died");
    r = await g.client.callTool({ name: "foo_status", arguments: {} });
    assert.match(text(r), /foo: OFFLINE/);
    assert.match(text(r), /Last seen: \d{4}-/);
    r = await g.client.callTool({ name: "echo", arguments: { text: "hi" } });
    assert.ok(!r.isError);
    assert.match(text(r), /currently offline/);

    // App reopens.
    rmSync(flag);
    await g.waitForTools(UP);
    assert.equal(text(await g.client.callTool({ name: "echo", arguments: { text: "back" } })), "echo: back");
  } finally {
    await g.client.close();
  }
});

test("streamable HTTP upstream with prefix goes up and down", async () => {
  // Reserve a port, then start/stop the fake on it.
  const probe = http.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const port = (probe.address() as any).port;
  await new Promise((r) => probe.close(r));

  let srv: http.Server | undefined;
  const startUpstream = () =>
    new Promise<void>((resolve) => {
      srv = http.createServer(async (req, res) => {
        const s = buildFake();
        const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on("close", () => void t.close());
        await s.connect(t);
        await t.handleRequest(req, res);
      });
      srv.listen(port, "127.0.0.1", resolve);
    });
  const stopUpstream = async () => {
    srv!.closeAllConnections();
    await new Promise((r) => srv!.close(r));
  };

  const g = await connectGuard(["--name", "foo", "--prefix", "p_", "--interval", "1", "--url", `http://127.0.0.1:${port}/mcp`]);
  try {
    assert.deepEqual(await g.toolNames(), DOWN);

    await startUpstream();
    await g.waitForTools(["foo_status", "p_die", "p_echo"]);
    assert.equal(text(await g.client.callTool({ name: "p_echo", arguments: { text: "x" } })), "echo: x");

    await stopUpstream();
    await g.waitForTools(DOWN);
    assert.match(text(await g.client.callTool({ name: "foo_status", arguments: {} })), /OFFLINE/);

    await startUpstream();
    await g.waitForTools(["foo_status", "p_die", "p_echo"]);
  } finally {
    await g.client.close();
    if (srv?.listening) await stopUpstream();
  }
});

test("`mcp-guard prompt` prints the conversion prompt", async () => {
  const { execFileSync } = await import("node:child_process");
  const out = execFileSync(process.execPath, [CLI, "prompt"], { encoding: "utf8" });
  assert.match(out, /mcp-guard/);
  assert.match(out, /--offline-message/);
});
