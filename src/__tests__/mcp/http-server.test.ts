import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeApp } from "@composition";
import { createNonce, MCP_AUTH_CHALLENGE_PATH } from "@mcp/http-auth.ts";
import {
  bunVersionWarning,
  createMcpHttpHandler,
  MCP_HTTP_IDLE_TIMEOUT_SECONDS,
  MCP_HTTP_MIN_BUN_VERSION,
  MCP_HTTP_PATH,
  MCP_HTTP_PRE_AUTH_TIMEOUT_SECONDS,
} from "@mcp/http-server.ts";
import { httpTokenPath, readOrCreateHttpToken } from "@mcp/http-token.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

describe("MCP HTTP server", () => {
  let tempDir: string;
  let httpServer: ReturnType<typeof Bun.serve>;
  let baseUrl: URL;
  let token: string;
  const envKeys = ["AF_CONFIG_DIR", "AF_CACHE_DIR", "LOG_LEVEL"];
  const originalEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "af-mcp-http-"));
    for (const k of envKeys) originalEnv[k] = process.env[k];
    process.env.AF_CONFIG_DIR = tempDir;
    process.env.AF_CACHE_DIR = tempDir;
    process.env.LOG_LEVEL = "silent";

    const components = composeApp();
    token = await readOrCreateHttpToken(tempDir);
    httpServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: createMcpHttpHandler(components, token) });
    baseUrl = new URL(`http://127.0.0.1:${httpServer.port}${MCP_HTTP_PATH}`);
  });

  afterAll(async () => {
    await httpServer.stop(true);
    rmSync(tempDir, { recursive: true, force: true });
    for (const k of envKeys) {
      if (originalEnv[k] === undefined) delete process.env[k];
      else process.env[k] = originalEnv[k];
    }
  });

  function connectClient(authorization?: string): Promise<Client> {
    const transport = new StreamableHTTPClientTransport(baseUrl, {
      requestInit: authorization ? { headers: { Authorization: authorization } } : undefined,
    });
    const client = new Client({ name: "test-client", version: "0.0.0" });
    return client.connect(transport).then(() => client);
  }

  describe("with a valid bearer token", () => {
    test("two independent clients initialize and list the same tools", async () => {
      // Given: two clients sharing one server, as two Claude Code sessions would
      const [a, b] = await Promise.all([connectClient(`Bearer ${token}`), connectClient(`Bearer ${token}`)]);

      try {
        // When: both list tools
        const [toolsA, toolsB] = await Promise.all([a.listTools(), b.listTools()]);

        // Then: both see the full akiflow tool set
        const names = toolsA.tools.map((t) => t.name);
        expect(names).toContain("get_tasks");
        expect(names).toContain("auth_status");
        expect(toolsB.tools.map((t) => t.name)).toEqual(names);
      } finally {
        await Promise.all([a.close(), b.close()]);
      }
    });
  });

  describe("request rejection", () => {
    test("missing Authorization header → 401 before reaching MCP", async () => {
      // Given/When: a client without the token
      // Then: initialize fails
      await expect(connectClient()).rejects.toThrow();
      const res = await fetch(baseUrl, { method: "POST", body: "{}" });
      expect(res.status).toBe(401);
    });

    test("wrong token → 401", async () => {
      // Given/When: a raw request with a different token
      const res = await fetch(baseUrl, {
        method: "POST",
        headers: { Authorization: "Bearer not-the-token" },
        body: "{}",
      });

      // Then: rejected
      expect(res.status).toBe(401);
    });

    test("GET with a valid token → 405 (no standalone SSE in stateless mode)", async () => {
      // Given/When: a GET that would open an SSE stream
      const res = await fetch(baseUrl, { headers: { Authorization: `Bearer ${token}` } });

      // Then: method not allowed
      expect(res.status).toBe(405);
    });

    test("other paths → 404", async () => {
      // Given/When: a request outside /mcp
      const res = await fetch(new URL("/other", baseUrl), { headers: { Authorization: `Bearer ${token}` } });

      // Then: not found
      expect(res.status).toBe(404);
    });
  });

  describe("connection timeouts", () => {
    /** Runs one request through the handler and returns the timeouts it set, in order. */
    async function timeoutsFor(request: Request, options?: { preAuthTimeoutSeconds?: number }) {
      const handler = createMcpHttpHandler(composeApp(), token, options);
      const set: number[] = [];
      const res = await handler(request, {
        timeout(req, seconds) {
          expect(req).toBe(request);
          set.push(seconds);
        },
      });
      return { status: res.status, set };
    }

    test("the challenge, a 401 and a 404 keep only the short pre-auth timeout", async () => {
      // Given: three requests that show no credential
      const challenge = new Request(new URL(MCP_AUTH_CHALLENGE_PATH, baseUrl), {
        method: "POST",
        body: JSON.stringify({ nonce: createNonce() }),
      });
      const unauthorized = new Request(baseUrl, { method: "POST", body: "{}" });
      const elsewhere = new Request(new URL("/other", baseUrl));

      // When/Then
      expect(await timeoutsFor(challenge)).toEqual({ status: 200, set: [MCP_HTTP_PRE_AUTH_TIMEOUT_SECONDS] });
      expect(await timeoutsFor(unauthorized)).toEqual({ status: 401, set: [MCP_HTTP_PRE_AUTH_TIMEOUT_SECONDS] });
      expect(await timeoutsFor(elsewhere)).toEqual({ status: 404, set: [MCP_HTTP_PRE_AUTH_TIMEOUT_SECONDS] });
      expect(MCP_HTTP_PRE_AUTH_TIMEOUT_SECONDS).toBeLessThanOrEqual(10);
    });

    test("an authorized MCP request gets the long timeout back for slow tool calls", async () => {
      // Given: an authorized tool request
      const request = new Request(baseUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });

      // When
      const result = await timeoutsFor(request);

      // Then: short until the credential checks out, then the long tool-call timeout
      expect(result).toEqual({ status: 200, set: [MCP_HTTP_PRE_AUTH_TIMEOUT_SECONDS, MCP_HTTP_IDLE_TIMEOUT_SECONDS] });
      expect(MCP_HTTP_IDLE_TIMEOUT_SECONDS).toBe(255);
    });

    test("the pre-auth timeout can be set per handler", async () => {
      // Given/When
      const result = await timeoutsFor(new Request(baseUrl, { method: "POST", body: "{}" }), {
        preAuthTimeoutSeconds: 1,
      });

      // Then
      expect(result).toEqual({ status: 401, set: [1] });
    });
  });

  describe("bunVersionWarning", () => {
    test("warns on a Bun below the tested floor and stays quiet from it on", () => {
      // Given/When/Then
      expect(bunVersionWarning("1.3.9")).toContain(`Bun >= ${MCP_HTTP_MIN_BUN_VERSION} (running 1.3.9)`);
      expect(bunVersionWarning("1.1.0")).not.toBeNull();
      expect(bunVersionWarning("1.4.0")).toBeNull();
      expect(bunVersionWarning("1.4.5")).toBeNull();
      expect(bunVersionWarning("2.0.0")).toBeNull();
    });
  });

  describe("readOrCreateHttpToken", () => {
    test("creates a 0600 token once and returns the same value afterwards", async () => {
      // Given: an existing token from beforeAll
      // When: reading again
      const again = await readOrCreateHttpToken(tempDir);

      // Then: stable value, owner-only file
      expect(again).toBe(token);
      expect(token.length).toBeGreaterThanOrEqual(40);
      expect(statSync(httpTokenPath(tempDir)).mode & 0o777).toBe(0o600);
    });
  });
});
