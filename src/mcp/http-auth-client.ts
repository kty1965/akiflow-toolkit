// ---------------------------------------------------------------------------
// Client half of ADR-0022: `af mcp auth-header` runs as Claude Code's
// headersHelper. It asks the server at the configured URL to prove it holds
// the shared token, and only then returns a short-lived derived bearer.
// ---------------------------------------------------------------------------

import { request } from "node:http";
import { createNonce, deriveClientBearer, MCP_AUTH_CHALLENGE_PATH, verifyServerProof } from "./http-auth.ts";
import { MCP_HTTP_DEFAULT_HOST, MCP_HTTP_PATH, resolveMcpHttpPort } from "./http-server.ts";

export const AUTH_HELPER_TIMEOUT_MS = 3000;
const MAX_REPLY_BYTES = 4096;

export class AuthHeaderError extends Error {}

export interface ChallengeReply {
  status: number;
  body: string;
}

export type ChallengePoster = (url: URL, body: string, timeoutMs: number) => Promise<ChallengeReply>;

export interface AuthHeaderRequest {
  token: string;
  url: string;
  post?: ChallengePoster;
  nowSeconds?: () => number;
  timeoutMs?: number;
}

export function resolveAuthHelperUrl(env: NodeJS.ProcessEnv): string {
  return env.CLAUDE_CODE_MCP_SERVER_URL || `http://${MCP_HTTP_DEFAULT_HOST}:${resolveMcpHttpPort(env)}${MCP_HTTP_PATH}`;
}

// Only the literal IPv4 loopback: `localhost` may resolve to [::1], where
// another account can listen while our server holds 127.0.0.1 and relay the
// challenge to it.
export function parseLoopbackServerUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AuthHeaderError(`Refusing MCP server URL ${JSON.stringify(raw)}: not a valid URL.`);
  }
  if (url.protocol !== "http:" || url.hostname !== MCP_HTTP_DEFAULT_HOST) {
    throw new AuthHeaderError(
      `Refusing MCP server URL ${url.origin}: the akiflow HTTP server only listens on http://${MCP_HTTP_DEFAULT_HOST}.`,
    );
  }
  return url;
}

// node:http rather than fetch: Bun's fetch sends even 127.0.0.1 through
// HTTP_PROXY when it is set, and this request must reach the port directly
// and never follow a redirect.
export const postLoopback: ChallengePoster = (url, body, timeoutMs) =>
  new Promise((resolve, reject) => {
    const req = request(
      {
        host: url.hostname,
        port: url.port === "" ? 80 : Number(url.port),
        path: url.pathname,
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_REPLY_BYTES) req.destroy(new Error("reply too large"));
          else chunks.push(chunk);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf-8") }));
        res.on("error", reject);
      },
    );
    const timer = setTimeout(() => req.destroy(new Error(`no answer within ${timeoutMs}ms`)), timeoutMs);
    req.on("error", reject);
    req.on("close", () => clearTimeout(timer));
    req.end(body);
  });

export async function requestAuthHeader(options: AuthHeaderRequest): Promise<{ Authorization: string }> {
  const url = parseLoopbackServerUrl(options.url);
  const post = options.post ?? postLoopback;
  const now = options.nowSeconds ?? (() => Date.now() / 1000);
  const challengeUrl = new URL(MCP_AUTH_CHALLENGE_PATH, url.origin);
  const nonce = createNonce();

  let reply: ChallengeReply;
  try {
    reply = await post(challengeUrl, JSON.stringify({ nonce }), options.timeoutMs ?? AUTH_HELPER_TIMEOUT_MS);
  } catch (err) {
    throw new AuthHeaderError(
      `Could not reach the akiflow MCP server at ${url.origin}: ${err instanceof Error ? err.message : String(err)}. Is 'af service' running?`,
    );
  }
  if (reply.status === 404) {
    throw new AuthHeaderError(
      `${url.origin} has no identity challenge (HTTP 404): it is an af server from before the check, or not af at all. After upgrading af, run 'af service restart'.`,
    );
  }
  if (reply.status !== 200) {
    throw new AuthHeaderError(`${url.origin} answered the identity challenge with HTTP ${reply.status}.`);
  }

  let proof: unknown;
  try {
    const parsed: unknown = JSON.parse(reply.body);
    proof = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>).proof : undefined;
  } catch {
    proof = undefined;
  }
  if (!verifyServerProof(options.token, nonce, proof)) {
    throw new AuthHeaderError(
      `${url.origin} could not prove it holds the MCP HTTP token: another process may own this port, or the token was rotated without restarting the server.`,
    );
  }
  return { Authorization: `Bearer ${deriveClientBearer(options.token, now())}` };
}
