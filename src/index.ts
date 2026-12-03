#!/usr/bin/env bun
import { detectMcpMode } from "./mcp-mode.ts";

const mode = detectMcpMode(process.argv);

if (mode.mcp) {
  // MCP mode: stdout reserved for JSON-RPC. All logging goes to stderr (ADR-0009 / H2).
  const { composeApp } = await import("./composition.ts");
  const components = composeApp();
  if (mode.http) {
    const { startMcpHttpServer } = await import("./mcp/http-server.ts");
    await startMcpHttpServer(components);
  } else {
    const { startMcpServer } = await import("./mcp/server.ts");
    await startMcpServer(components);
  }
} else {
  const { composeApp } = await import("./composition.ts");
  const { runCli } = await import("./cli/app.ts");
  const components = composeApp();
  await runCli(components);
}
