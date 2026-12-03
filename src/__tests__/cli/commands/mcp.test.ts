import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CliWriter, createMcpCommand, printAuthHeader } from "@cli/commands/mcp.ts";
import { MCP_AUTH_CHALLENGE_PATH, serverProof, verifyClientBearer } from "@mcp/http-auth.ts";
import { AuthHeaderError, type ChallengePoster, resolveAuthHelperUrl } from "@mcp/http-auth-client.ts";
import { readOrCreateHttpToken } from "@mcp/http-token.ts";

function capture(): { stream: CliWriter; text: () => string } {
  const chunks: string[] = [];
  return {
    stream: {
      write(chunk: string) {
        chunks.push(chunk);
        return true;
      },
    },
    text: () => chunks.join(""),
  };
}

function genuinePoster(token: string, calls: string[]): ChallengePoster {
  return async (url, body) => {
    calls.push(String(url));
    const { nonce } = JSON.parse(body) as { nonce: string };
    return { status: 200, body: JSON.stringify({ proof: serverProof(token, nonce) }) };
  };
}

let configDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), "af-mcp-cmd-"));
});

afterEach(async () => {
  await rm(configDir, { recursive: true, force: true });
});

describe("resolveAuthHelperUrl", () => {
  test("prefers the URL Claude Code passes to the helper", () => {
    expect(resolveAuthHelperUrl({ CLAUDE_CODE_MCP_SERVER_URL: "http://127.0.0.1:9000/mcp" })).toBe(
      "http://127.0.0.1:9000/mcp",
    );
  });

  test("falls back to the configured port, then the default", () => {
    expect(resolveAuthHelperUrl({ AF_MCP_HTTP_PORT: "9001" })).toBe("http://127.0.0.1:9001/mcp");
    expect(resolveAuthHelperUrl({})).toBe("http://127.0.0.1:7823/mcp");
  });
});

describe("printAuthHeader", () => {
  test("prints one JSON line with a bearer derived from the token", async () => {
    // Given: a token and a server that proves it holds it
    const token = await readOrCreateHttpToken(configDir);
    const out = capture();
    const calls: string[] = [];

    // When: run without CLAUDE_CODE_MCP_SERVER_URL, as from a terminal
    await printAuthHeader({
      configDir,
      env: { AF_MCP_HTTP_PORT: "65002" },
      stdout: out.stream,
      post: genuinePoster(token, calls),
    });

    // Then: it challenged the configured port and printed exactly the header object
    expect(calls).toEqual([`http://127.0.0.1:65002${MCP_AUTH_CHALLENGE_PATH}`]);
    const lines = out.text().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe("");
    const header = JSON.parse(lines[0] ?? "") as { Authorization: string };
    expect(verifyClientBearer(token, header.Authorization.replace(/^Bearer /, ""), Date.now() / 1000)).toBe(true);
  });

  test("fails without touching stdout when no token exists yet", async () => {
    // Given: an empty config dir
    const out = capture();
    const calls: string[] = [];

    // When/Then
    await expect(
      printAuthHeader({
        configDir,
        env: { CLAUDE_CODE_MCP_SERVER_URL: "http://127.0.0.1:65003/mcp" },
        stdout: out.stream,
        post: genuinePoster("whatever", calls),
      }),
    ).rejects.toThrow(AuthHeaderError);
    expect(out.text()).toBe("");
    expect(calls).toHaveLength(0);
  });

  test("fails without touching stdout when the proof does not verify", async () => {
    // Given: a server holding a different token
    await readOrCreateHttpToken(configDir);
    const out = capture();

    // When/Then
    await expect(
      printAuthHeader({
        configDir,
        env: { CLAUDE_CODE_MCP_SERVER_URL: "http://127.0.0.1:65004/mcp" },
        stdout: out.stream,
        post: genuinePoster("someone-elses-token", []),
      }),
    ).rejects.toThrow(/could not prove/);
    expect(out.text()).toBe("");
  });
});

describe("createMcpCommand", () => {
  test("exposes auth-header", () => {
    const cmd = createMcpCommand({
      logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {} },
      config: { configDir },
    });
    expect(Object.keys((cmd as { subCommands?: Record<string, unknown> }).subCommands ?? {})).toEqual(["auth-header"]);
  });
});
