import { existsSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { buildFake } from "./fake-server.js";

// Simulates an app that is closed while FAKE_DOWN_FILE exists.
if (process.env.FAKE_DOWN_FILE && existsSync(process.env.FAKE_DOWN_FILE)) process.exit(1);
await buildFake().connect(new StdioServerTransport());
