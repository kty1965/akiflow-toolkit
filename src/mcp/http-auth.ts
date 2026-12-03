// ---------------------------------------------------------------------------
// Server identity and short-lived credentials for the HTTP MCP server
// (ADR-0022). A client first sends a random nonce to the unauthenticated
// challenge endpoint; only a server holding the shared token can answer with
// the right HMAC. The client then authenticates with a bearer derived from the
// token instead of the token itself, so a process squatting the port never
// receives a credential.
// ---------------------------------------------------------------------------

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const MCP_AUTH_CHALLENGE_PATH = "/mcp-auth/challenge";

// The challenge endpoint answers anyone, so it is an HMAC oracle for whatever
// follows SERVER_PROOF_LABEL. Distinct labels keep its answers from ever being
// valid bearer MACs.
export const SERVER_PROOF_LABEL = "af-mcp-server-proof:";
export const CLIENT_AUTH_LABEL = "af-mcp-client-auth:";

export const DERIVED_BEARER_TTL_SECONDS = 600;
export const DERIVED_BEARER_SKEW_SECONDS = 60;

const NONCE_BYTES = 32;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const BEARER_PATTERN = /^v1\.([1-9][0-9]{0,11})\.([A-Za-z0-9_-]{43})$/;
const MAX_CHALLENGE_BODY_BYTES = 1024;

function hmac(token: string, message: string): string {
  return createHmac("sha256", token).update(message).digest("base64url");
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function createNonce(): string {
  return randomBytes(NONCE_BYTES).toString("base64url");
}

export function isValidNonce(value: unknown): value is string {
  if (typeof value !== "string" || !NONCE_PATTERN.test(value)) return false;
  // 43 base64url characters carry 258 bits; the round trip rejects the
  // spellings whose spare bits are set, so each nonce has one encoding.
  return Buffer.from(value, "base64url").toString("base64url") === value;
}

export function serverProof(token: string, nonce: string): string {
  return hmac(token, SERVER_PROOF_LABEL + nonce);
}

export function verifyServerProof(token: string, nonce: string, proof: unknown): boolean {
  return typeof proof === "string" && safeEqual(proof, serverProof(token, nonce));
}

export function deriveClientBearer(
  token: string,
  nowSeconds: number,
  ttlSeconds: number = DERIVED_BEARER_TTL_SECONDS,
): string {
  const expiry = Math.floor(nowSeconds) + ttlSeconds;
  return `v1.${expiry}.${hmac(token, CLIENT_AUTH_LABEL + expiry)}`;
}

export function verifyClientBearer(token: string, bearer: string, nowSeconds: number): boolean {
  const match = BEARER_PATTERN.exec(bearer);
  if (!match) return false;
  const [, expiryText = "", mac = ""] = match;
  const expiry = Number(expiryText);
  if (expiry <= nowSeconds || expiry > nowSeconds + DERIVED_BEARER_TTL_SECONDS + DERIVED_BEARER_SKEW_SECONDS) {
    return false;
  }
  return safeEqual(mac, hmac(token, CLIENT_AUTH_LABEL + expiryText));
}

// Accepts the derived bearer (Claude Code via headersHelper) and the static
// token (clients that only support fixed headers, e.g. Cursor, Claude Desktop).
export function isAuthorizedRequest(req: Request, token: string, nowSeconds: number): boolean {
  const header = req.headers.get("authorization");
  if (!header?.startsWith("Bearer ")) return false;
  const given = header.slice("Bearer ".length).trim();
  return verifyClientBearer(token, given, nowSeconds) || safeEqual(given, token);
}

export async function answerAuthChallenge(req: Request, token: string): Promise<Response> {
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
  }
  if (Number(req.headers.get("content-length")) > MAX_CHALLENGE_BODY_BYTES) {
    return new Response("Payload Too Large", { status: 413 });
  }
  let body: string | null;
  try {
    body = await readBodyUpTo(req, MAX_CHALLENGE_BODY_BYTES);
  } catch {
    return new Response("Bad Request", { status: 400 });
  }
  if (body === null) return new Response("Payload Too Large", { status: 413 });

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return new Response("Bad Request", { status: 400 });
  }
  const nonce = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>).nonce : undefined;
  if (!isValidNonce(nonce)) return new Response("Bad Request", { status: 400 });

  return Response.json({ proof: serverProof(token, nonce) }, { headers: { "Cache-Control": "no-store" } });
}

// A chunked body carries no Content-Length, so the header check above cannot
// bound it; reading through the stream stops as soon as the limit is passed.
async function readBodyUpTo(req: Request, limit: number): Promise<string | null> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf-8");
}
