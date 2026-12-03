import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  answerAuthChallenge,
  CLIENT_AUTH_LABEL,
  createNonce,
  DERIVED_BEARER_SKEW_SECONDS,
  DERIVED_BEARER_TTL_SECONDS,
  deriveClientBearer,
  isAuthorizedRequest,
  isValidNonce,
  MCP_AUTH_CHALLENGE_PATH,
  SERVER_PROOF_LABEL,
  serverProof,
  verifyClientBearer,
  verifyServerProof,
} from "@mcp/http-auth.ts";

const TOKEN = "shared-token-0123456789abcdefghijklmnopqrstuv";
const OTHER_TOKEN = "another-token-0123456789abcdefghijklmnopqrs";
const NOW = 1_800_000_000;

function bearerExpiry(bearer: string): number {
  return Number(bearer.split(".")[1]);
}

function withMac(bearer: string, mac: string): string {
  const [version, expiry] = bearer.split(".");
  return `${version}.${expiry}.${mac}`;
}

function flipLastChar(value: string): string {
  return value.slice(0, -1) + (value.endsWith("A") ? "B" : "A");
}

describe("nonce", () => {
  test("createNonce gives 32 random bytes as 43 base64url characters", () => {
    // Given/When: two fresh nonces
    const a = createNonce();
    const b = createNonce();

    // Then: both are valid, distinct, and decode to 32 bytes
    expect(isValidNonce(a)).toBe(true);
    expect(a).toHaveLength(43);
    expect(Buffer.from(a, "base64url")).toHaveLength(32);
    expect(a).not.toBe(b);
  });

  test("isValidNonce rejects other lengths, alphabets and types", () => {
    // Given: a canonical nonce of 32 zero bytes
    const zero = Buffer.alloc(32).toString("base64url");
    expect(isValidNonce(zero)).toBe(true);

    // When/Then: anything but exactly that shape is refused
    expect(isValidNonce(zero.slice(1))).toBe(false);
    expect(isValidNonce(`${zero}A`)).toBe(false);
    expect(isValidNonce(`${zero.slice(1)}+`)).toBe(false);
    expect(isValidNonce(`${zero.slice(1)}/`)).toBe(false);
    expect(isValidNonce(`${zero.slice(1)}=`)).toBe(false);
    expect(isValidNonce(`${zero.slice(1)}.`)).toBe(false);
    expect(isValidNonce(` ${zero.slice(1)}`)).toBe(false);
    expect(isValidNonce("1800000600")).toBe(false);
    expect(isValidNonce(undefined)).toBe(false);
    expect(isValidNonce(42)).toBe(false);
    expect(isValidNonce({ nonce: zero })).toBe(false);
  });

  test("isValidNonce rejects a non-canonical spelling of the same bytes", () => {
    // Given: 32 zero bytes spelled with a spare bit set in the last character
    const nonCanonical = `${"A".repeat(42)}B`;

    // When/Then: same decoded bytes, but not the one canonical encoding
    expect(Buffer.from(nonCanonical, "base64url")).toEqual(Buffer.alloc(32));
    expect(isValidNonce(nonCanonical)).toBe(false);
  });
});

describe("server proof", () => {
  test("verifies only the proof for the same token and nonce", () => {
    // Given: a proof computed by the token holder
    const nonce = createNonce();
    const proof = serverProof(TOKEN, nonce);

    // When/Then: it verifies, and every variation fails
    expect(verifyServerProof(TOKEN, nonce, proof)).toBe(true);
    expect(verifyServerProof(TOKEN, createNonce(), proof)).toBe(false);
    expect(verifyServerProof(TOKEN, nonce, serverProof(OTHER_TOKEN, nonce))).toBe(false);
    expect(verifyServerProof(TOKEN, nonce, flipLastChar(proof))).toBe(false);
    expect(verifyServerProof(TOKEN, nonce, proof.slice(1))).toBe(false);
    expect(verifyServerProof(TOKEN, nonce, "")).toBe(false);
    expect(verifyServerProof(TOKEN, nonce, undefined)).toBe(false);
    expect(verifyServerProof(TOKEN, nonce, { proof })).toBe(false);
  });

  test("is an HMAC-SHA256 under the server-proof label", () => {
    // Given: a nonce
    const nonce = createNonce();

    // When: computing the proof
    // Then: it matches an independent HMAC over label + nonce
    const expected = createHmac("sha256", TOKEN).update(`af-mcp-server-proof:${nonce}`).digest("base64url");
    expect(serverProof(TOKEN, nonce)).toBe(expected);
  });
});

describe("derived bearer", () => {
  test("has the v1.<expiry>.<mac> shape with expiry now + TTL", () => {
    // Given/When: a bearer derived at NOW
    const bearer = deriveClientBearer(TOKEN, NOW + 0.7);

    // Then: version, whole-second expiry and a 43-char base64url MAC
    expect(bearer).toMatch(/^v1\.\d+\.[A-Za-z0-9_-]{43}$/);
    expect(bearerExpiry(bearer)).toBe(NOW + DERIVED_BEARER_TTL_SECONDS);
    expect(DERIVED_BEARER_TTL_SECONDS).toBe(600);
  });

  test("is accepted until its expiry and rejected from then on", () => {
    // Given: a bearer derived at NOW
    const bearer = deriveClientBearer(TOKEN, NOW);
    const expiry = bearerExpiry(bearer);

    // When/Then: valid before expiry, invalid at and after it
    expect(verifyClientBearer(TOKEN, bearer, NOW)).toBe(true);
    expect(verifyClientBearer(TOKEN, bearer, expiry - 1)).toBe(true);
    expect(verifyClientBearer(TOKEN, bearer, expiry)).toBe(false);
    expect(verifyClientBearer(TOKEN, bearer, expiry + 3600)).toBe(false);
  });

  test("rejects an expiry further ahead than TTL plus skew", () => {
    // Given: bearers whose expiry sits exactly at, and one second past, the limit
    const limit = DERIVED_BEARER_TTL_SECONDS + DERIVED_BEARER_SKEW_SECONDS;
    const atLimit = deriveClientBearer(TOKEN, NOW, limit);
    const pastLimit = deriveClientBearer(TOKEN, NOW, limit + 1);
    const farFuture = deriveClientBearer(TOKEN, NOW, 10 * 365 * 24 * 3600);

    // When/Then: a clock behind the issuer by up to the skew still works, more does not
    expect(verifyClientBearer(TOKEN, atLimit, NOW)).toBe(true);
    expect(verifyClientBearer(TOKEN, pastLimit, NOW)).toBe(false);
    expect(verifyClientBearer(TOKEN, farFuture, NOW)).toBe(false);
  });

  test("rejects tampering with the MAC, the expiry or the version", () => {
    // Given: a valid bearer
    const bearer = deriveClientBearer(TOKEN, NOW);
    const [, expiry, mac = ""] = bearer.split(".");

    // When/Then: each field is bound by the MAC or the strict format
    expect(verifyClientBearer(TOKEN, withMac(bearer, flipLastChar(mac)), NOW)).toBe(false);
    expect(verifyClientBearer(TOKEN, `v1.${Number(expiry) - 1}.${mac}`, NOW)).toBe(false);
    expect(verifyClientBearer(TOKEN, `v1.0${expiry}.${mac}`, NOW)).toBe(false);
    expect(verifyClientBearer(TOKEN, `v2.${expiry}.${mac}`, NOW)).toBe(false);
    expect(verifyClientBearer(TOKEN, `v1.${expiry}.${mac}=`, NOW)).toBe(false);
    expect(verifyClientBearer(TOKEN, ` ${bearer}`, NOW)).toBe(false);
    expect(verifyClientBearer(TOKEN, `v1.-${expiry}.${mac}`, NOW)).toBe(false);
    expect(verifyClientBearer(TOKEN, "", NOW)).toBe(false);
  });

  test("rejects a bearer derived from another token", () => {
    // Given: a bearer made with a different secret
    const forged = deriveClientBearer(OTHER_TOKEN, NOW);

    // When/Then: rejected
    expect(verifyClientBearer(TOKEN, forged, NOW)).toBe(false);
  });

  test("rejects a MAC computed under the server-proof label", () => {
    // Given: a bearer whose MAC uses the wrong label over the same expiry
    const expiry = NOW + 60;
    const wrongLabel = createHmac("sha256", TOKEN).update(`${SERVER_PROOF_LABEL}${expiry}`).digest("base64url");

    // When/Then: rejected
    expect(verifyClientBearer(TOKEN, `v1.${expiry}.${wrongLabel}`, NOW)).toBe(false);
  });

  test("a server proof over an expiry-shaped nonce is never a valid bearer", () => {
    // Given: what the unauthenticated challenge endpoint would sign if handed the
    // expiry string as its nonce
    const expiry = NOW + 60;
    const proof = serverProof(TOKEN, String(expiry));

    // When/Then: replaying that proof as a bearer MAC fails
    expect(verifyClientBearer(TOKEN, `v1.${expiry}.${proof}`, NOW)).toBe(false);
  });

  test("the two HMAC labels differ and neither is a prefix of the other", () => {
    // Given/When/Then: domain separation between the oracle and the credential
    expect(SERVER_PROOF_LABEL).not.toBe(CLIENT_AUTH_LABEL);
    expect(SERVER_PROOF_LABEL.startsWith(CLIENT_AUTH_LABEL)).toBe(false);
    expect(CLIENT_AUTH_LABEL.startsWith(SERVER_PROOF_LABEL)).toBe(false);
  });
});

describe("isAuthorizedRequest", () => {
  const req = (authorization?: string) =>
    new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: authorization ? { Authorization: authorization } : {},
    });

  test("accepts the derived bearer and the static token", () => {
    // Given/When/Then: both credential kinds pass
    expect(isAuthorizedRequest(req(`Bearer ${deriveClientBearer(TOKEN, NOW)}`), TOKEN, NOW)).toBe(true);
    expect(isAuthorizedRequest(req(`Bearer ${TOKEN}`), TOKEN, NOW)).toBe(true);
  });

  test("rejects a missing, non-bearer, wrong or expired credential", () => {
    // Given/When/Then
    expect(isAuthorizedRequest(req(), TOKEN, NOW)).toBe(false);
    expect(isAuthorizedRequest(req(`Basic ${TOKEN}`), TOKEN, NOW)).toBe(false);
    expect(isAuthorizedRequest(req(`Bearer ${OTHER_TOKEN}`), TOKEN, NOW)).toBe(false);
    expect(isAuthorizedRequest(req("Bearer "), TOKEN, NOW)).toBe(false);
    const expired = deriveClientBearer(TOKEN, NOW - DERIVED_BEARER_TTL_SECONDS - 1);
    expect(isAuthorizedRequest(req(`Bearer ${expired}`), TOKEN, NOW)).toBe(false);
  });

  test("rejects a server proof presented as the bearer", () => {
    // Given: a proof the challenge endpoint hands to anyone
    const proof = serverProof(TOKEN, createNonce());

    // When/Then: neither bare nor wrapped in the v1 shape does it authenticate
    expect(isAuthorizedRequest(req(`Bearer ${proof}`), TOKEN, NOW)).toBe(false);
    expect(isAuthorizedRequest(req(`Bearer v1.${NOW + 60}.${proof}`), TOKEN, NOW)).toBe(false);
  });
});

describe("answerAuthChallenge", () => {
  const challenge = (init: RequestInit) => new Request(`http://127.0.0.1${MCP_AUTH_CHALLENGE_PATH}`, init);

  test("answers a valid nonce with the proof", async () => {
    // Given: a fresh nonce
    const nonce = createNonce();

    // When: posting it
    const res = await answerAuthChallenge(challenge({ method: "POST", body: JSON.stringify({ nonce }) }), TOKEN);

    // Then: 200 with a verifiable, uncached proof
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { proof: string };
    expect(verifyServerProof(TOKEN, nonce, body.proof)).toBe(true);
  });

  test("refuses other methods, malformed bodies and invalid nonces", async () => {
    // Given/When/Then
    expect((await answerAuthChallenge(challenge({ method: "GET" }), TOKEN)).status).toBe(405);
    expect((await answerAuthChallenge(challenge({ method: "POST", body: "not json" }), TOKEN)).status).toBe(400);
    expect((await answerAuthChallenge(challenge({ method: "POST", body: "null" }), TOKEN)).status).toBe(400);
    const expiryShaped = JSON.stringify({ nonce: String(NOW + 60) });
    expect((await answerAuthChallenge(challenge({ method: "POST", body: expiryShaped }), TOKEN)).status).toBe(400);
    const big = JSON.stringify({ nonce: createNonce(), pad: "x".repeat(2048) });
    expect((await answerAuthChallenge(challenge({ method: "POST", body: big }), TOKEN)).status).toBe(413);
  });

  describe("bodies without Content-Length", () => {
    const CHUNK_BYTES = 256;

    /** A pull-driven body that records how many bytes the handler asked for. */
    function countingBody(chunks: Uint8Array[]): { body: ReadableStream<Uint8Array>; pulled: () => number } {
      let pulled = 0;
      let next = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          const chunk = chunks[next++];
          if (!chunk) {
            controller.close();
            return;
          }
          pulled += chunk.byteLength;
          controller.enqueue(chunk);
        },
      });
      return { body, pulled: () => pulled };
    }

    function streamed(body: ReadableStream<Uint8Array>): Request {
      return challenge({ method: "POST", body, duplex: "half" } as RequestInit);
    }

    test("stops reading a chunked body once it passes 1 KiB", async () => {
      // Given: a 1 MiB body streamed in 256-byte chunks, with no Content-Length
      const chunks = Array.from({ length: 4096 }, () => new Uint8Array(CHUNK_BYTES).fill(0x20));
      const { body, pulled } = countingBody(chunks);
      const req = streamed(body);
      expect(req.headers.get("content-length")).toBeNull();

      // When
      const res = await answerAuthChallenge(req, TOKEN);

      // Then: refused after about 1 KiB, not after buffering the whole body
      expect(res.status).toBe(413);
      expect(pulled()).toBeLessThanOrEqual(1024 + 2 * CHUNK_BYTES);
    });

    test("still answers a nonce that arrives in several chunks", async () => {
      // Given: a valid challenge split across chunk boundaries
      const nonce = createNonce();
      const bytes = new TextEncoder().encode(JSON.stringify({ nonce }));
      const { body } = countingBody([bytes.slice(0, 10), bytes.slice(10, 30), bytes.slice(30)]);

      // When
      const res = await answerAuthChallenge(streamed(body), TOKEN);

      // Then
      expect(res.status).toBe(200);
      expect(verifyServerProof(TOKEN, nonce, ((await res.json()) as { proof: string }).proof)).toBe(true);
    });

    test("answers 400 when the body stream fails mid-read", async () => {
      // Given: a client that hangs up after the first chunk
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) {
            controller.error(new Error("connection reset"));
            return;
          }
          sent = true;
          controller.enqueue(new TextEncoder().encode('{"nonce":"'));
        },
      });

      // When/Then
      expect((await answerAuthChallenge(streamed(body), TOKEN)).status).toBe(400);
    });
  });
});
