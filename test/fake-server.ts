import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

/** A tiny upstream MCP server with tools `echo` and `die` (exits the process). */
export function buildFake(onDie: () => void = () => process.exit(1)) {
  const s = new Server({ name: "fake", version: "1.0.0" }, { capabilities: { tools: {} }, instructions: "fake upstream" });
  s.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      { name: "echo", description: "echo text", inputSchema: { type: "object" as const, properties: { text: { type: "string" } } } },
      { name: "bad", description: "returns a malformed result", inputSchema: { type: "object" as const, properties: {} } },
      { name: "slow", description: "takes a while", inputSchema: { type: "object" as const, properties: {} } },
      { name: "die", description: "kill the upstream", inputSchema: { type: "object" as const, properties: {} } },
    ],
  }));
  s.setRequestHandler(CallToolRequestSchema, async (req) => {
    if (req.params.name === "die") {
      setTimeout(onDie, 10);
      return { content: [{ type: "text" as const, text: "dying" }] };
    }
    if (req.params.name === "bad") return { content: "not an array" } as any;
    if (req.params.name === "slow") {
      await new Promise((r) => setTimeout(r, 5000));
      return { content: [{ type: "text" as const, text: "slow done" }] };
    }
    return { content: [{ type: "text" as const, text: `echo: ${(req.params.arguments as any)?.text}` }] };
  });
  return s;
}
