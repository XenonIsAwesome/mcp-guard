#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { USAGE, parseConfig } from "./config.js";
import { Guard, log } from "./guard.js";
import { PROMPT } from "./prompt.js";

const version: string = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
const argv = process.argv.slice(2);

async function main() {
  if (argv[0] === "prompt") {
    process.stdout.write(PROMPT);
    return;
  }
  if (argv[0] === "--version") {
    console.log(version);
    return;
  }

  let cfg;
  try {
    cfg = parseConfig(argv);
  } catch (e) {
    process.stderr.write(`mcp-guard: ${(e as Error).message}\n\n${USAGE}`);
    process.exit(2);
  }
  if (cfg === "help") {
    process.stdout.write(USAGE);
    return;
  }

  // The upstream must never be able to take the guard down.
  // Log and carry on, but if it keeps happening the guard itself is broken: exit rather than limp along.
  const failures: number[] = [];
  const onFatal = (kind: string) => (e: unknown) => {
    log(`${kind}: ${(e as Error)?.stack ?? e}`);
    const now = Date.now();
    failures.push(now);
    while (failures.length && now - failures[0] > 60_000) failures.shift();
    if (failures.length >= 5) {
      log("too many unexpected errors in the last minute, exiting");
      process.exit(1);
    }
  };
  process.on("uncaughtException", onFatal("uncaught exception"));
  process.on("unhandledRejection", onFatal("unhandled rejection"));

  const guard = new Guard(cfg, version);
  let exiting = false;
  const shutdown = async () => {
    if (exiting) return;
    exiting = true;
    await Promise.race([guard.stop(), new Promise((r) => setTimeout(r, 3000))]);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);

  // Give the upstream a short head start so the client's initialize usually already sees the right state.
  await Promise.race([guard.start(), new Promise((r) => setTimeout(r, 4000))]);
  await guard.server.connect(new StdioServerTransport());
  log(`guarding "${cfg.name}" (${cfg.upstream.type})`);
}

main().catch((e) => {
  process.stderr.write(`mcp-guard: fatal: ${e?.stack ?? e}\n`);
  process.exit(1);
});
