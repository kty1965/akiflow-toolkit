// ---------------------------------------------------------------------------
// HTTP MCP server — one long-running process shared by every MCP client
// (Streamable HTTP, stateless). Each POST gets a fresh McpServer + transport
// so no session state survives a restart; AppComponents (auth, cache) and the
// auth keep-alive are shared across requests.
// ---------------------------------------------------------------------------

import type { AppComponents } from "@composition";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { answerAuthChallenge, isAuthorizedRequest, MCP_AUTH_CHALLENGE_PATH } from "./http-auth.ts";
import { readOrCreateHttpToken } from "./http-token.ts";
import { buildMcpServer, runUntilSignal } from "./server.ts";

export const MCP_HTTP_DEFAULT_HOST = "127.0.0.1";
export const MCP_HTTP_DEFAULT_PORT = 7823;
export const MCP_HTTP_PATH = "/mcp";
// Bun's default is 128 MiB. 4 MiB is the body limit the MCP SDK's streamable
// HTTP transport applies on /mcp, so no tool call it accepts is refused here,
// and no other route can be made to buffer more.
export const MCP_HTTP_MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;
// Bun's 10s default would cut off slow tool calls that retry the API, so an
// authorized /mcp request raises its own connection to this.
export const MCP_HTTP_IDLE_TIMEOUT_SECONDS = 255;
// Every client shares this one server, so a caller that has not shown a
// credential must not hold a connection for the 255 s a tool call may need.
// This is the server-wide idleTimeout too, so a connection that never reaches
// the authorized branch of the handler cannot fall back to the long timeout.
export const MCP_HTTP_PRE_AUTH_TIMEOUT_SECONDS = 10;
// server.timeout() and the streaming body cap on chunked requests are only
// tested on Bun 1.4.x; package.json engines.bun carries the same floor.
export const MCP_HTTP_MIN_BUN_VERSION = "1.4.0";

export function bunVersionWarning(version: string = Bun.version): string | null {
  if (Bun.semver.satisfies(version, `>=${MCP_HTTP_MIN_BUN_VERSION}`)) return null;
  return `af --mcp --http needs Bun >= ${MCP_HTTP_MIN_BUN_VERSION} (running ${version}); its pre-auth connection and body limits are untested on this version`;
}

export function resolveMcpHttpPort(env: NodeJS.ProcessEnv = process.env): number {
  const port = Number(env.AF_MCP_HTTP_PORT);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : MCP_HTTP_DEFAULT_PORT;
}

export interface McpHttpServerOptions {
  hostname?: string;
  port?: number;
}

export interface RequestTimeouts {
  timeout(req: Request, seconds: number): void;
}

export type McpHttpHandler = (req: Request, server?: RequestTimeouts) => Promise<Response>;

export function createMcpHttpHandler(
  components: AppComponents,
  token: string,
  options: { preAuthTimeoutSeconds?: number } = {},
): McpHttpHandler {
  const preAuthTimeoutSeconds = options.preAuthTimeoutSeconds ?? MCP_HTTP_PRE_AUTH_TIMEOUT_SECONDS;
  return async (req, httpServer) => {
    httpServer?.timeout(req, preAuthTimeoutSeconds);
    const { pathname } = new URL(req.url);
    if (pathname === MCP_AUTH_CHALLENGE_PATH) return answerAuthChallenge(req, token);
    if (pathname !== MCP_HTTP_PATH) {
      return new Response("Not Found", { status: 404 });
    }
    if (!isAuthorizedRequest(req, token, Date.now() / 1000)) {
      return new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
    }
    httpServer?.timeout(req, MCP_HTTP_IDLE_TIMEOUT_SECONDS);
    // Stateless mode has no standalone SSE stream or session to delete; the
    // spec lets servers answer both with 405.
    if (req.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
    }

    const server = buildMcpServer(components);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(req);
    } finally {
      await server.close();
    }
  };
}

// No reusePort: a second process asking for a port that is already held must
// fail with EADDRINUSE instead of sharing the socket and its requests.
export function listenMcpHttp(options: {
  hostname: string;
  port: number;
  fetch: McpHttpHandler;
}): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: options.hostname,
    port: options.port,
    reusePort: false,
    idleTimeout: MCP_HTTP_PRE_AUTH_TIMEOUT_SECONDS,
    maxRequestBodySize: MCP_HTTP_MAX_REQUEST_BODY_BYTES,
    fetch: options.fetch,
  });
}

export async function startMcpHttpServer(components: AppComponents, options: McpHttpServerOptions = {}): Promise<void> {
  const hostname = options.hostname ?? MCP_HTTP_DEFAULT_HOST;
  const port = options.port ?? resolveMcpHttpPort();
  const versionWarning = bunVersionWarning();
  if (versionWarning) components.logger.warn(versionWarning);
  const token = await readOrCreateHttpToken(components.config.configDir);
  const handler = createMcpHttpHandler(components, token);

  let httpServer: ReturnType<typeof Bun.serve>;
  try {
    httpServer = listenMcpHttp({ hostname, port, fetch: handler });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") {
      components.logger.error(
        `MCP HTTP port ${hostname}:${port} is already in use — is another af --mcp --http running?`,
      );
      process.exit(1);
    }
    throw err;
  }

  components.logger.info("MCP server listening (streamable http)", {
    url: `http://${hostname}:${port}${MCP_HTTP_PATH}`,
  });

  runUntilSignal(components, async () => {
    await httpServer.stop(true);
  });
}
