import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { composeApp } from "@composition";
import {
  createNonce,
  DERIVED_BEARER_TTL_SECONDS,
  deriveClientBearer,
  MCP_AUTH_CHALLENGE_PATH,
  serverProof,
} from "@mcp/http-auth.ts";
import {
  AuthHeaderError,
  type ChallengePoster,
  parseLoopbackServerUrl,
  requestAuthHeader,
} from "@mcp/http-auth-client.ts";
import {
  createMcpHttpHandler,
  listenMcpHttp,
  MCP_HTTP_IDLE_TIMEOUT_SECONDS,
  MCP_HTTP_MAX_REQUEST_BODY_BYTES,
  MCP_HTTP_PATH,
  MCP_HTTP_PRE_AUTH_TIMEOUT_SECONDS,
} from "@mcp/http-server.ts";
import { readOrCreateHttpToken } from "@mcp/http-token.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const ROOT = resolve(import.meta.dir, "../../..");
const ENTRY = join(ROOT, "src/index.ts");

type BunServer = ReturnType<typeof Bun.serve>;

function serveOnEphemeralPort(fetch: (req: Request) => Response | Promise<Response>): BunServer {
  return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
}

function mcpUrl(server: BunServer): string {
  return `http://127.0.0.1:${server.port}${MCP_HTTP_PATH}`;
}

/** A poster that answers like a genuine server, so only the host check can stop it. */
function genuinePoster(token: string, calls: URL[]): ChallengePoster {
  return async (url, body) => {
    calls.push(url);
    const { nonce } = JSON.parse(body) as { nonce: string };
    return { status: 200, body: JSON.stringify({ proof: serverProof(token, nonce) }) };
  };
}

describe("HTTP server identity (ADR-0022) end to end", () => {
  let tempDir: string;
  let server: BunServer;
  let url: string;
  let token: string;
  const envKeys = ["AF_CONFIG_DIR", "AF_CACHE_DIR", "LOG_LEVEL"];
  const originalEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "af-mcp-auth-"));
    for (const k of envKeys) originalEnv[k] = process.env[k];
    process.env.AF_CONFIG_DIR = tempDir;
    process.env.AF_CACHE_DIR = tempDir;
    process.env.LOG_LEVEL = "silent";

    token = await readOrCreateHttpToken(tempDir);
    server = listenMcpHttp({ hostname: "127.0.0.1", port: 0, fetch: createMcpHttpHandler(composeApp(), token) });
    url = mcpUrl(server);
  });

  afterAll(async () => {
    await server.stop(true);
    rmSync(tempDir, { recursive: true, force: true });
    for (const k of envKeys) {
      if (originalEnv[k] === undefined) delete process.env[k];
      else process.env[k] = originalEnv[k];
    }
  });

  async function listToolsWith(authorization: string): Promise<string[]> {
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: authorization } },
    });
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(transport);
    try {
      return (await client.listTools()).tools.map((t) => t.name);
    } finally {
      await client.close();
    }
  }

  function postMcp(authorization: string): Promise<Response> {
    return fetch(url, { method: "POST", headers: { Authorization: authorization }, body: "{}" });
  }

  describe("helper against the real server", () => {
    test("verifies the server and returns a bearer the server accepts", async () => {
      // Given: the running server and its token
      // When: the helper runs against it over the network
      const header = await requestAuthHeader({ token, url });

      // Then: a short-lived derived bearer, not the token, that opens an MCP session
      expect(Object.keys(header)).toEqual(["Authorization"]);
      expect(header.Authorization).toMatch(/^Bearer v1\.\d+\.[A-Za-z0-9_-]{43}$/);
      expect(header.Authorization).not.toContain(token);
      expect(await listToolsWith(header.Authorization)).toContain("get_tasks");
    });

    test("the challenge endpoint needs no credential but /mcp still does", async () => {
      // Given/When: an unauthenticated challenge and an unauthenticated MCP call
      const nonce = createNonce();
      const challenge = await fetch(new URL(MCP_AUTH_CHALLENGE_PATH, url), {
        method: "POST",
        body: JSON.stringify({ nonce }),
      });
      const mcp = await fetch(url, { method: "POST", body: "{}" });

      // Then: the challenge answers, the MCP endpoint refuses
      expect(challenge.status).toBe(200);
      expect(((await challenge.json()) as { proof: string }).proof).toBe(serverProof(token, nonce));
      expect(mcp.status).toBe(401);
    });
  });

  describe("server authentication", () => {
    test("still accepts the static token for clients without headersHelper", async () => {
      // Given/When/Then
      expect(await listToolsWith(`Bearer ${token}`)).toContain("get_tasks");
    });

    test("rejects an expired derived bearer with 401 so Claude Code re-runs the helper", async () => {
      // Given: a bearer that expired a second ago
      const expired = deriveClientBearer(token, Date.now() / 1000 - DERIVED_BEARER_TTL_SECONDS - 1);

      // When/Then
      const res = await postMcp(`Bearer ${expired}`);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe("Bearer");
    });

    test("rejects a proof from the challenge endpoint used as a bearer", async () => {
      // Given: a proof anyone can obtain without a credential
      const nonce = createNonce();
      const challenge = await fetch(new URL(MCP_AUTH_CHALLENGE_PATH, url), {
        method: "POST",
        body: JSON.stringify({ nonce }),
      });
      const { proof } = (await challenge.json()) as { proof: string };
      const expiry = Math.floor(Date.now() / 1000) + 60;

      // When/Then: neither bare nor in the v1 shape is it accepted
      expect((await postMcp(`Bearer ${proof}`)).status).toBe(401);
      expect((await postMcp(`Bearer v1.${expiry}.${proof}`)).status).toBe(401);
    });

    test("rejects a bearer derived from another token", async () => {
      // Given/When/Then
      const forged = deriveClientBearer("not-the-token", Date.now() / 1000);
      expect((await postMcp(`Bearer ${forged}`)).status).toBe(401);
    });
  });

  describe("helper refuses servers that cannot prove the token", () => {
    test("a squatter that answers with a well-formed but wrong proof", async () => {
      // Given: a server that signs with a key other than our token
      const squatter = serveOnEphemeralPort(async (req) => {
        const { nonce } = (await req.json()) as { nonce: string };
        return Response.json({ proof: serverProof("squatter-key", nonce) });
      });

      try {
        // When/Then: the helper refuses and produces no header
        await expect(requestAuthHeader({ token, url: mcpUrl(squatter) })).rejects.toThrow(/could not prove/);
      } finally {
        await squatter.stop(true);
      }
    });

    test("a squatter that replays a proof for some other nonce", async () => {
      // Given: a server replaying one proof it once saw
      const stale = serverProof(token, createNonce());
      const squatter = serveOnEphemeralPort(() => Response.json({ proof: stale }));

      try {
        // When/Then
        await expect(requestAuthHeader({ token, url: mcpUrl(squatter) })).rejects.toBeInstanceOf(AuthHeaderError);
      } finally {
        await squatter.stop(true);
      }
    });

    test("a server that redirects the challenge to the real server", async () => {
      // Given: a squatter that points the helper at the genuine server
      const redirector = serveOnEphemeralPort(() =>
        Response.redirect(`http://127.0.0.1:${server.port}${MCP_AUTH_CHALLENGE_PATH}`, 307),
      );

      try {
        // When/Then: the redirect is not followed
        await expect(requestAuthHeader({ token, url: mcpUrl(redirector) })).rejects.toThrow(/HTTP 307/);
      } finally {
        await redirector.stop(true);
      }
    });

    test("a server without the challenge endpoint points at 'af service restart'", async () => {
      // Given: an af server started before the upgrade, which 404s unknown paths
      const outdated = serveOnEphemeralPort(() => new Response("Not Found", { status: 404 }));

      try {
        // When/Then: the error tells the user how to get the new server running
        await expect(requestAuthHeader({ token, url: mcpUrl(outdated) })).rejects.toThrow(/af service restart/);
      } finally {
        await outdated.stop(true);
      }
    });

    test("a server that never answers fails within the timeout", async () => {
      // Given: a server that holds the request open
      const hanging = serveOnEphemeralPort(() => new Promise<Response>(() => {}));

      try {
        // When: the helper runs with a short deadline
        const started = Date.now();
        await expect(requestAuthHeader({ token, url: mcpUrl(hanging), timeoutMs: 200 })).rejects.toThrow(
          /no answer within 200ms/,
        );

        // Then: it gave up on time
        expect(Date.now() - started).toBeLessThan(2000);
      } finally {
        await hanging.stop(true);
      }
    });

    test("nothing listening on the port", async () => {
      // Given: a port that was just released
      const gone = serveOnEphemeralPort(() => new Response());
      const goneUrl = mcpUrl(gone);
      await gone.stop(true);

      // When/Then
      await expect(requestAuthHeader({ token, url: goneUrl })).rejects.toThrow(/Could not reach/);
    });
  });

  describe("helper refuses URLs that are not literally 127.0.0.1", () => {
    test("localhost is refused before any request, even when the answer would verify", async () => {
      // Given: a poster that would hand back a perfect proof
      const calls: URL[] = [];

      // When/Then: refused on the host name alone
      await expect(
        requestAuthHeader({ token, url: `http://localhost:${server.port}/mcp`, post: genuinePoster(token, calls) }),
      ).rejects.toThrow(/Refusing MCP server URL/);
      expect(calls).toHaveLength(0);
    });

    test.each([
      "http://[::1]:7823/mcp",
      "http://[::ffff:127.0.0.1]:7823/mcp",
      "http://0.0.0.0:7823/mcp",
      "http://127.0.0.2:7823/mcp",
      "http://10.0.0.1:7823/mcp",
      "http://example.com/mcp",
      "https://127.0.0.1:7823/mcp",
      "not a url",
    ])("%s is refused without contacting it", async (target) => {
      // Given: a poster that would succeed if reached
      const calls: URL[] = [];

      // When/Then
      await expect(requestAuthHeader({ token, url: target, post: genuinePoster(token, calls) })).rejects.toThrow(
        /Refusing MCP server URL/,
      );
      expect(calls).toHaveLength(0);
    });

    test("the challenge goes to the same 127.0.0.1 origin as the MCP URL", async () => {
      // Given: a recording poster
      const calls: URL[] = [];

      // When: the helper runs against a 127.0.0.1 URL
      await requestAuthHeader({ token, url: "http://127.0.0.1:65001/some/path", post: genuinePoster(token, calls) });

      // Then: it posted to the challenge path on that origin only
      expect(calls.map(String)).toEqual([`http://127.0.0.1:65001${MCP_AUTH_CHALLENGE_PATH}`]);
      expect(parseLoopbackServerUrl("http://127.0.0.1:65001/mcp").origin).toBe("http://127.0.0.1:65001");
    });
  });

  describe("af mcp auth-header as a process", () => {
    async function runHelper(env: Record<string, string>) {
      const proc = Bun.spawn([process.execPath, "--no-env-file", "--config=/dev/null", ENTRY, "mcp", "auth-header"], {
        cwd: tempDir,
        env: { PATH: process.env.PATH ?? "", HOME: tempDir, AF_CONFIG_DIR: tempDir, ...env },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout, stderr, code };
    }

    test("prints exactly one JSON header line on success", { timeout: 15_000 }, async () => {
      // Given/When: the CLI pointed at the real server, as Claude Code would
      const { stdout, code } = await runHelper({ CLAUDE_CODE_MCP_SERVER_URL: url });

      // Then: one JSON object of string headers and a zero exit
      expect(code).toBe(0);
      expect(stdout.endsWith("\n")).toBe(true);
      expect(stdout.trimEnd().split("\n")).toHaveLength(1);
      const header = JSON.parse(stdout) as Record<string, unknown>;
      expect(Object.keys(header)).toEqual(["Authorization"]);
      expect((await postMcp(String(header.Authorization))).status).not.toBe(401);
    });

    test("exits non-zero with an empty stdout when the host is refused", { timeout: 15_000 }, async () => {
      // Given/When: a localhost URL
      const { stdout, stderr, code } = await runHelper({
        CLAUDE_CODE_MCP_SERVER_URL: `http://localhost:${server.port}/mcp`,
      });

      // Then: failure is reported on stderr only
      expect(code).not.toBe(0);
      expect(stdout).toBe("");
      expect(stderr).toContain("Refusing MCP server URL");
    });

    test("exits non-zero with an empty stdout when the proof is wrong", { timeout: 15_000 }, async () => {
      // Given: a squatter with the wrong key
      const squatter = serveOnEphemeralPort(async (req) => {
        const { nonce } = (await req.json()) as { nonce: string };
        return Response.json({ proof: serverProof("squatter-key", nonce) });
      });

      try {
        // When
        const { stdout, stderr, code } = await runHelper({ CLAUDE_CODE_MCP_SERVER_URL: mcpUrl(squatter) });

        // Then
        expect(code).not.toBe(0);
        expect(stdout).toBe("");
        expect(stderr).toContain("could not prove");
      } finally {
        await squatter.stop(true);
      }
    });
  });

  describe("request body caps", () => {
    /** A pull-driven body of `totalBytes`, recording how much the client actually sent. */
    function countingBody(totalBytes: number, chunkBytes: number) {
      let pulled = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulled >= totalBytes) {
            controller.close();
            return;
          }
          pulled += chunkBytes;
          controller.enqueue(new Uint8Array(chunkBytes).fill(0x20));
        },
      });
      return { body, pulled: () => pulled };
    }

    function postChallengeStream(body: ReadableStream<Uint8Array>): Promise<Response> {
      return fetch(new URL(MCP_AUTH_CHALLENGE_PATH, url), { method: "POST", body, duplex: "half" } as RequestInit);
    }

    test("the challenge refuses a chunked body over 1 KiB without reading it to the end", async () => {
      // Given: an 8 MiB challenge body sent chunked, so there is no Content-Length to check
      const { body, pulled } = countingBody(8 * 1024 * 1024, 1024);

      // When
      const res = await postChallengeStream(body);

      // Then: 413, and the server stopped reading long before the server-wide cap
      expect(res.status).toBe(413);
      expect(pulled()).toBeLessThan(MCP_HTTP_MAX_REQUEST_BODY_BYTES / 4);
    });

    test("the challenge still answers a nonce sent chunked", async () => {
      // Given: a valid challenge streamed without Content-Length
      const nonce = createNonce();
      const bytes = new TextEncoder().encode(JSON.stringify({ nonce }));
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice(0, 20));
          controller.enqueue(bytes.slice(20));
          controller.close();
        },
      });

      // When
      const res = await postChallengeStream(body);

      // Then
      expect(res.status).toBe(200);
      expect(((await res.json()) as { proof: string }).proof).toBe(serverProof(token, nonce));
    });

    function toolsListBody(totalBytes: number): string {
      const envelope = (pad: string) =>
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { pad } } });
      return envelope("x".repeat(totalBytes - envelope("").length));
    }

    function postMcpBody(body: string): Promise<Response> {
      return fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body,
      });
    }

    test("an authorized MCP request just under the server-wide cap is served", async () => {
      // Given: a tool request padded to the cap, standing in for a call with very long notes
      const body = toolsListBody(MCP_HTTP_MAX_REQUEST_BODY_BYTES);

      // When
      const res = await postMcpBody(body);

      // Then
      expect(res.status).toBe(200);
      const reply = (await res.json()) as { result?: { tools?: Array<{ name: string }> } };
      expect(reply.result?.tools?.map((t) => t.name)).toContain("get_tasks");
    });

    test("an authorized MCP request over the server-wide cap gets 413", async () => {
      // Given: the same request one byte over the cap
      const body = toolsListBody(MCP_HTTP_MAX_REQUEST_BODY_BYTES + 1);

      // When/Then
      expect((await postMcpBody(body)).status).toBe(413);
    });

    test("the server refuses a declared body over the cap before any route runs", async () => {
      // Given: an unauthenticated POST whose Content-Length is over the cap
      const body = "x".repeat(MCP_HTTP_MAX_REQUEST_BODY_BYTES + 1);

      // When
      const res = await fetch(url, { method: "POST", body });

      // Then: 413 from the server itself, not the 401 the /mcp route would answer
      expect(res.status).toBe(413);
    });
  });

  describe("connection timeouts before authentication", () => {
    const GIVE_UP_MS = 10_000;
    // Bun checks socket timers on a 4 s tick, so a socket closes up to two
    // ticks after its timeout runs out.
    const SHORT_TIER_GIVE_UP_MS = (MCP_HTTP_PRE_AUTH_TIMEOUT_SECONDS + 8) * 1000;

    interface RawConnection {
      /** Milliseconds from connect until the server closed it, or Infinity if it was still open at the give-up time. */
      closedAfter: Promise<number>;
      isOpen: () => boolean;
      destroy: () => void;
    }

    function openRaw(port: number, request: string, giveUpMs = GIVE_UP_MS): RawConnection {
      const started = Date.now();
      const socket = createConnection({ host: "127.0.0.1", port });
      let open = true;
      const closedAfter = new Promise<number>((resolveClose) => {
        const giveUp = setTimeout(() => resolveClose(Number.POSITIVE_INFINITY), giveUpMs);
        socket.on("close", () => {
          open = false;
          clearTimeout(giveUp);
          resolveClose(Date.now() - started);
        });
      });
      socket.on("error", () => {});
      // Node reports the server's close only once the response bytes before it are read.
      socket.resume();
      socket.on("connect", () => {
        if (request) socket.write(request);
      });
      return { closedAfter, isOpen: () => open, destroy: () => socket.destroy() };
    }

    test("a stalled challenge and an idle 401 are closed, while an authorized connection stays open", {
      timeout: 20_000,
    }, async () => {
      // Given: a server whose pre-auth timeout is 1 s instead of 10 s, to keep the test short
      const shortLived = listenMcpHttp({
        hostname: "127.0.0.1",
        port: 0,
        fetch: createMcpHttpHandler(composeApp(), token, { preAuthTimeoutSeconds: 1 }),
      });
      const port = shortLived.port as number;

      // When: a challenge whose chunked body never ends, a 401 left idle, and an authorized request left idle
      const challenge = openRaw(
        port,
        `POST ${MCP_AUTH_CHALLENGE_PATH} HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n5\r\n{"non\r\n`,
      );
      const unauthorized = openRaw(port, "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\n\r\n{}");
      const authorized = openRaw(
        port,
        `GET /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token}\r\n\r\n`,
      );

      try {
        // Then: the server closes both pre-auth connections itself, within Bun's timer granularity of a few seconds
        const [challengeClosed, unauthorizedClosed] = await Promise.all([
          challenge.closedAfter,
          unauthorized.closedAfter,
        ]);
        expect(challengeClosed).toBeLessThan(GIVE_UP_MS);
        expect(unauthorizedClosed).toBeLessThan(GIVE_UP_MS);
        // Then: the authorized connection keeps the long idle timeout
        expect(authorized.isOpen()).toBe(true);
      } finally {
        for (const conn of [challenge, unauthorized, authorized]) conn.destroy();
        await shortLived.stop(true);
      }
    });

    test("a socket that sends nothing, part of a head, or idles after a response is closed on the short timeout", {
      timeout: 30_000,
    }, async () => {
      // Given: the production server, plus the same listener with a handler that never sets a per-request
      // timeout, so only the server-wide idleTimeout governs its keep-alive socket. Bun 1.4.5 closes a
      // socket that has not finished its first head after about 10 s whatever idleTimeout says; the
      // keep-alive socket is the case listenMcpHttp's own setting decides.
      const untimed = listenMcpHttp({ hostname: "127.0.0.1", port: 0, fetch: async () => new Response("ok") });

      // When: one socket sends no bytes, one stops mid-head, one idles after a complete response
      const silent = openRaw(server.port as number, "", SHORT_TIER_GIVE_UP_MS);
      const partialHead = openRaw(
        server.port as number,
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthoriz",
        SHORT_TIER_GIVE_UP_MS,
      );
      const keptAlive = openRaw(
        untimed.port as number,
        "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        SHORT_TIER_GIVE_UP_MS,
      );

      try {
        // Then: the server closes all three on the pre-auth timeout, not the 255 s tool-call timeout
        const closed = await Promise.all([silent.closedAfter, partialHead.closedAfter, keptAlive.closedAfter]);
        for (const ms of closed) expect(ms).toBeLessThan(SHORT_TIER_GIVE_UP_MS);
      } finally {
        for (const conn of [silent, partialHead, keptAlive]) conn.destroy();
        await untimed.stop(true);
      }
    });

    test("an authorized /mcp request raises its connection to the long timeout on the real server", async () => {
      // Given: the production handler, with every timeout it sets on the real Bun server recorded
      const set: number[] = [];
      const handler = createMcpHttpHandler(composeApp(), token);
      const recording = listenMcpHttp({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (req, bunServer) =>
          handler(req, {
            timeout(r, seconds) {
              set.push(seconds);
              bunServer?.timeout(r, seconds);
            },
          }),
      });
      const recordingUrl = mcpUrl(recording);
      const toolsList = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });

      try {
        // When: an authorized tool request
        const authorized = await fetch(recordingUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: toolsList,
        });

        // Then: short until the credential checks out, then the long tool-call timeout
        expect(authorized.status).toBe(200);
        expect(set).toEqual([MCP_HTTP_PRE_AUTH_TIMEOUT_SECONDS, MCP_HTTP_IDLE_TIMEOUT_SECONDS]);

        // When: the same request without a credential
        set.length = 0;
        const unauthorized = await fetch(recordingUrl, { method: "POST", body: toolsList });

        // Then: it never leaves the short timeout
        expect(unauthorized.status).toBe(401);
        expect(set).toEqual([MCP_HTTP_PRE_AUTH_TIMEOUT_SECONDS]);
      } finally {
        await recording.stop(true);
      }
    });
  });

  describe("port binding", () => {
    test("a second listener on a held port fails with EADDRINUSE", () => {
      // Given: the server holds its port
      // When/Then: binding it again with the production options fails
      let code: string | undefined;
      try {
        const second = listenMcpHttp({
          hostname: "127.0.0.1",
          port: server.port as number,
          fetch: async () => new Response(),
        });
        second.stop(true);
      } catch (err) {
        code = (err as NodeJS.ErrnoException).code;
      }
      expect(code).toBe("EADDRINUSE");
    });
  });
});
