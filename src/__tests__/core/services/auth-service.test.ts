import { describe, expect, test } from "bun:test";
import {
  AccountSwitchRefusedError,
  AuthExpiredError,
  AuthSourceMissingError,
  BrowserDataError,
  NetworkError,
} from "@core/errors/index.ts";
import type { BrowserDataPort } from "@core/ports/browser-data-port.ts";
import type { LoggerPort } from "@core/ports/logger-port.ts";
import type { StoragePort } from "@core/ports/storage-port.ts";
import { AuthService, type AuthServiceDeps, PROACTIVE_REFRESH_SKEW_MS } from "@core/services/auth-service.ts";
import type {
  AccountSwitch,
  Credentials,
  ExtractedToken,
  InteractiveAuthOptions,
  TokenRefreshResponse,
} from "@core/types.ts";

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

interface StorageState {
  current: Credentials | null;
  saveCalls: Credentials[];
  clearCalls: number;
}

function createStorage(initial: Credentials | null = null): {
  port: StoragePort;
  state: StorageState;
} {
  const state: StorageState = { current: initial, saveCalls: [], clearCalls: 0 };
  const port: StoragePort = {
    async saveCredentials(creds) {
      state.saveCalls.push(creds);
      state.current = creds;
    },
    async loadCredentials() {
      return state.current;
    },
    async clearCredentials() {
      state.clearCalls++;
      state.current = null;
    },
    getConfigDir() {
      return "/tmp/test-config";
    },
  };
  return { port, state };
}

class StubReader implements BrowserDataPort {
  public calls = 0;
  constructor(
    private readonly behavior: { type: "ok"; value: ExtractedToken } | { type: "null" } | { type: "throw"; err: Error },
  ) {}
  async extract(): Promise<ExtractedToken | null> {
    this.calls++;
    if (this.behavior.type === "throw") throw this.behavior.err;
    if (this.behavior.type === "null") return null;
    return this.behavior.value;
  }
}

class StubCdpLogin {
  public calls = 0;
  constructor(
    private readonly behavior: { type: "ok"; value: ExtractedToken } | { type: "null" } | { type: "throw"; err: Error },
  ) {}
  async login(_loginUrl?: string): Promise<ExtractedToken | null> {
    this.calls++;
    if (this.behavior.type === "throw") throw this.behavior.err;
    if (this.behavior.type === "null") return null;
    return this.behavior.value;
  }
}

interface RefreshState {
  calls: string[];
  response: TokenRefreshResponse;
  errorOnCall?: { at: number; err: Error };
}

function createRefresher(initial: Partial<TokenRefreshResponse> = {}): {
  fn: (token: string) => Promise<TokenRefreshResponse>;
  state: RefreshState;
} {
  const state: RefreshState = {
    calls: [],
    response: {
      token_type: "Bearer",
      expires_in: 3600,
      access_token: "refreshed_access_token",
      refresh_token: "refreshed_refresh_token",
      ...initial,
    },
  };
  const fn = async (token: string): Promise<TokenRefreshResponse> => {
    state.calls.push(token);
    if (state.errorOnCall && state.errorOnCall.at === state.calls.length) {
      throw state.errorOnCall.err;
    }
    return state.response;
  };
  return { fn, state };
}

function createLogger(): LoggerPort {
  return {
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  };
}

function makeCredentials(overrides: Partial<Credentials> = {}): Credentials {
  return {
    accessToken: "stored_access_token",
    refreshToken: "stored_refresh_token",
    clientId: "client-id-123",
    expiresAt: Date.now() + 60 * 60 * 1000,
    savedAt: new Date().toISOString(),
    source: "indexeddb",
    ...overrides,
  };
}

function accessTokenFor(sub: unknown, label?: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const claims = { ...(sub === undefined ? {} : { sub }), ...(label === undefined ? {} : { jti: label }) };
  const payload = Buffer.from(JSON.stringify({ aud: "10", ...claims, exp: 4102444800 })).toString("base64url");
  return `${header}.${payload}.${"s".repeat(43)}`;
}

// Headless callers only renew an account that is already bound, so tests of
// the recovery tiers start from credentials bound to OWN_ID.
const OWN_ID = "1001";
const ownAccess = (label: string) => accessTokenFor(OWN_ID, label);

function boundCredentials(overrides: Partial<Credentials> = {}): Credentials {
  return makeCredentials({ accountId: OWN_ID, ...overrides });
}

function buildService(
  overrides: Partial<AuthServiceDeps> & {
    cdpLogin?: { login(loginUrl?: string): Promise<ExtractedToken | null> };
  } = {},
): {
  service: AuthService;
  deps: AuthServiceDeps;
} {
  const storage = createStorage();
  const refresher = createRefresher();
  const deps: AuthServiceDeps = {
    storage: overrides.storage ?? storage.port,
    browserReaders: overrides.browserReaders ?? [],
    refreshAccessToken: overrides.refreshAccessToken ?? refresher.fn,
    logger: overrides.logger ?? createLogger(),
    clientId: overrides.clientId,
    cdpLogin: overrides.cdpLogin,
  };
  return { service: new AuthService(deps), deps };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("AuthService", () => {
  describe("authenticate — Tier 1 (disk)", () => {
    test("valid stored creds → return immediately (no browser access)", async () => {
      // Given: storage has unexpired credentials
      const storage = createStorage(makeCredentials());
      const reader = new StubReader({ type: "null" });
      const { service } = buildService({
        storage: storage.port,
        browserReaders: [reader],
      });

      // When: authenticate
      const creds = await service.authenticate();

      // Then: returns stored creds and never touches browser readers
      expect(creds.accessToken).toBe("stored_access_token");
      expect(reader.calls).toBe(0);
      expect(storage.state.saveCalls.length).toBe(0);
    });

    test("expired stored creds with refresh token → refresh, save rotated token, skip browser", async () => {
      // Given: storage has expired credentials with a refresh token
      const storage = createStorage(makeCredentials({ expiresAt: Date.now() - 1000 }));
      const reader = new StubReader({ type: "null" });
      const refresher = createRefresher({
        access_token: "refreshed_from_disk",
        refresh_token: "rotated_refresh_token",
      });
      const { service } = buildService({
        storage: storage.port,
        browserReaders: [reader],
        refreshAccessToken: refresher.fn,
      });

      // When: authenticate
      const creds = await service.authenticate();

      // Then: stored refresh token was exchanged and browser readers were never touched
      expect(refresher.state.calls).toEqual(["stored_refresh_token"]);
      expect(reader.calls).toBe(0);
      expect(creds.accessToken).toBe("refreshed_from_disk");
      expect(creds.refreshToken).toBe("rotated_refresh_token");
      expect(creds.expiresAt).toBeGreaterThan(Date.now());
      expect(storage.state.saveCalls.length).toBe(1);
      expect(storage.state.current?.refreshToken).toBe("rotated_refresh_token");
    });

    test("expired stored creds, refresh fails → fall through to browser readers", async () => {
      // Given: expired stored creds whose refresh token is rejected; a browser reader has a cookie token
      const storage = createStorage(boundCredentials({ expiresAt: Date.now() - 1000 }));
      const reader = new StubReader({
        type: "ok",
        value: {
          accessToken: ownAccess("browser_access"),
          browser: "Chrome",
          expiresAt: Math.floor(Date.now() / 1000) + 600,
        },
      });
      const refresher = createRefresher();
      refresher.state.errorOnCall = { at: 1, err: new NetworkError("refresh rejected", 401) };
      const { service } = buildService({
        storage: storage.port,
        browserReaders: [reader],
        refreshAccessToken: refresher.fn,
      });

      // When: authenticate
      const creds = await service.authenticate();

      // Then: refresh was attempted once, then the browser reader supplied the creds
      expect(refresher.state.calls).toEqual(["stored_refresh_token"]);
      expect(reader.calls).toBe(1);
      expect(creds.accessToken).toBe(ownAccess("browser_access"));
    });

    test("expired stored creds without refresh token, no readers → AuthSourceMissingError", async () => {
      // Given: expired stored creds with no refresh token (cookie-sourced) and no browser readers
      const storage = createStorage(makeCredentials({ expiresAt: Date.now() - 1000, refreshToken: "" }));
      const refresher = createRefresher();
      const { service } = buildService({ storage: storage.port, refreshAccessToken: refresher.fn });

      // When / Then: nothing to refresh with and nothing to read from
      await expect(service.authenticate()).rejects.toBeInstanceOf(AuthSourceMissingError);
      expect(refresher.state.calls.length).toBe(0);
    });

    test("expired stored creds without refresh token → fall through to Tier 2", async () => {
      // Given: storage has expired credentials (no refresh token) and a browser reader returns a token
      const storage = createStorage(boundCredentials({ expiresAt: Date.now() - 1000, refreshToken: "" }));
      const reader = new StubReader({
        type: "ok",
        value: {
          accessToken: "browser_access",
          refreshToken: "browser_refresh",
          browser: "Chrome",
        },
      });
      const refresher = createRefresher({ access_token: ownAccess("fresh_from_browser") });
      const { service } = buildService({
        storage: storage.port,
        browserReaders: [reader],
        refreshAccessToken: refresher.fn,
      });

      // When: authenticate
      const creds = await service.authenticate();

      // Then: browser reader was consulted and creds came from it
      expect(reader.calls).toBe(1);
      expect(creds.accessToken).toBe(ownAccess("fresh_from_browser"));
      expect(creds.source).toBe("indexeddb");
      expect(storage.state.saveCalls.length).toBe(1);
    });
  });

  describe("authenticate — proactive refresh", () => {
    test("creds expiring within the skew window → refresh before expiry, skip browser", async () => {
      // Given: stored creds still valid but only 60s from expiry
      const storage = createStorage(makeCredentials({ expiresAt: Date.now() + 60 * 1000 }));
      const reader = new StubReader({ type: "null" });
      const refresher = createRefresher({ access_token: "proactively_refreshed" });
      const { service } = buildService({
        storage: storage.port,
        browserReaders: [reader],
        refreshAccessToken: refresher.fn,
      });

      // When: authenticate
      const creds = await service.authenticate();

      // Then: refreshed early and saved, browser untouched
      expect(refresher.state.calls).toEqual(["stored_refresh_token"]);
      expect(reader.calls).toBe(0);
      expect(creds.accessToken).toBe("proactively_refreshed");
      expect(storage.state.saveCalls.length).toBe(1);
    });

    test("creds outside the skew window → no refresh", async () => {
      // Given: stored creds with 5 minutes left
      const storage = createStorage(
        makeCredentials({ expiresAt: Date.now() + PROACTIVE_REFRESH_SKEW_MS + 3 * 60 * 1000 }),
      );
      const refresher = createRefresher();
      const { service } = buildService({ storage: storage.port, refreshAccessToken: refresher.fn });

      // When: authenticate
      const creds = await service.authenticate();

      // Then: stored creds returned as-is
      expect(creds.accessToken).toBe("stored_access_token");
      expect(refresher.state.calls.length).toBe(0);
    });

    test("expiring soon, refresh fails → still-valid stored creds returned, browser untouched", async () => {
      // Given: stored creds 60s from expiry whose refresh is rejected; readers would fail
      const storage = createStorage(makeCredentials({ expiresAt: Date.now() + 60 * 1000 }));
      const reader = new StubReader({ type: "throw", err: new BrowserDataError("no browser") });
      const refresher = createRefresher();
      refresher.state.errorOnCall = { at: 1, err: new NetworkError("refresh rejected", 500) };
      const { service } = buildService({
        storage: storage.port,
        browserReaders: [reader],
        refreshAccessToken: refresher.fn,
      });

      // When: authenticate
      const creds = await service.authenticate();

      // Then: falls back to the still-valid token instead of throwing AuthSourceMissingError
      expect(refresher.state.calls.length).toBe(1);
      expect(reader.calls).toBe(0);
      expect(creds.accessToken).toBe("stored_access_token");
      expect(storage.state.saveCalls.length).toBe(0);
    });

    test("expiring soon without refresh token (cookie source) → still-valid stored creds returned", async () => {
      // Given: cookie-sourced creds 60s from expiry, no readers available (headless)
      const storage = createStorage(
        makeCredentials({ expiresAt: Date.now() + 60 * 1000, refreshToken: "", source: "cookie" }),
      );
      const refresher = createRefresher();
      const { service } = buildService({ storage: storage.port, refreshAccessToken: refresher.fn });

      // When: authenticate
      const creds = await service.authenticate();

      // Then: nothing to refresh with, but the token is still usable
      expect(creds.accessToken).toBe("stored_access_token");
      expect(refresher.state.calls.length).toBe(0);
    });

    test("getStatus stays authenticated inside the skew window", async () => {
      // Given: stored creds 60s from expiry
      const storage = createStorage(makeCredentials({ expiresAt: Date.now() + 60 * 1000 }));
      const { service } = buildService({ storage: storage.port });

      // When: getStatus
      const status = await service.getStatus();

      // Then: skew only affects refresh timing, not reported validity
      expect(status.isAuthenticated).toBe(true);
      expect(status.isExpired).toBe(false);
    });
  });

  describe("authenticate — Tier 2 (browser readers)", () => {
    /** Bound, expired, and nothing to refresh with, so the readers are next. */
    const unrefreshable = () => boundCredentials({ expiresAt: Date.now() - 1000, refreshToken: "" });

    test("first browser reader succeeds → save + return", async () => {
      // Given: no usable stored creds; first reader returns an extracted token
      const storage = createStorage(unrefreshable());
      const r1 = new StubReader({
        type: "ok",
        value: {
          accessToken: "r1_access",
          refreshToken: "r1_refresh",
          browser: "Chrome",
        },
      });
      const r2 = new StubReader({ type: "null" });
      const refresher = createRefresher({ access_token: ownAccess("exchanged_token") });
      const { service } = buildService({
        storage: storage.port,
        browserReaders: [r1, r2],
        refreshAccessToken: refresher.fn,
      });

      // When: authenticate
      const creds = await service.authenticate();

      // Then: first reader used, second untouched, creds saved
      expect(r1.calls).toBe(1);
      expect(r2.calls).toBe(0);
      expect(creds.accessToken).toBe(ownAccess("exchanged_token"));
      expect(storage.state.saveCalls.length).toBe(1);
      expect(storage.state.saveCalls[0].source).toBe("indexeddb");
    });

    test("first throws, second returns null, third succeeds → resilience", async () => {
      // Given: a throwing reader, a null-returning reader, and a successful one
      const storage = createStorage(unrefreshable());
      const r1 = new StubReader({ type: "throw", err: new Error("locked db") });
      const r2 = new StubReader({ type: "null" });
      const r3 = new StubReader({
        type: "ok",
        value: { accessToken: ownAccess("cookie_access"), browser: "Brave" },
      });
      const { service } = buildService({
        storage: storage.port,
        browserReaders: [r1, r2, r3],
      });

      // When: authenticate
      const creds = await service.authenticate();

      // Then: every reader was given a chance and the last produced a result
      expect(r1.calls).toBe(1);
      expect(r2.calls).toBe(1);
      expect(r3.calls).toBe(1);
      expect(creds.accessToken).toBe(ownAccess("cookie_access"));
      expect(creds.source).toBe("cookie");
      expect(creds.refreshToken).toBe("");
      expect(storage.state.saveCalls.length).toBe(1);
    });

    test("all readers return null → fall through to Tier 4 throw", async () => {
      // Given: every reader returns null
      const storage = createStorage(unrefreshable());
      const r1 = new StubReader({ type: "null" });
      const r2 = new StubReader({ type: "null" });
      const { service } = buildService({
        storage: storage.port,
        browserReaders: [r1, r2],
      });

      // When/Then: throws AuthSourceMissingError
      await expect(service.authenticate()).rejects.toBeInstanceOf(AuthSourceMissingError);
      expect(r1.calls).toBe(1);
      expect(r2.calls).toBe(1);
    });
  });

  describe("authenticate — Tier 4 (final)", () => {
    test("no stored creds + no readers → throws AuthSourceMissingError", async () => {
      // Given: empty storage and empty readers
      const { service } = buildService();

      // When/Then: throws AuthSourceMissingError
      await expect(service.authenticate()).rejects.toBeInstanceOf(AuthSourceMissingError);
    });
  });

  describe("authenticateInteractive", () => {
    test("stored valid creds present → returns immediately, cdpLogin never invoked", async () => {
      // Given: storage has unexpired credentials; cdpLogin would succeed if called
      const storage = createStorage(makeCredentials());
      const cdpLogin = new StubCdpLogin({
        type: "ok",
        value: { accessToken: "cdp_at", browser: "Chrome" },
      });
      const { service } = buildService({
        storage: storage.port,
        cdpLogin,
      });

      // When: authenticateInteractive
      const creds = await service.authenticateInteractive();

      // Then: returns stored creds and never touches cdpLogin
      expect(creds.accessToken).toBe("stored_access_token");
      expect(cdpLogin.calls).toBe(0);
    });

    test("no stored creds, one browserReader succeeds → returns via that reader, cdpLogin never invoked", async () => {
      // Given: no stored creds; a browser reader succeeds; cdpLogin would succeed if called
      const storage = createStorage(null);
      const reader = new StubReader({
        type: "ok",
        value: { accessToken: "reader_access", refreshToken: "reader_refresh", browser: "Chrome" },
      });
      const refresher = createRefresher({ access_token: "reader_exchanged" });
      const cdpLogin = new StubCdpLogin({
        type: "ok",
        value: { accessToken: "cdp_at", browser: "Chrome" },
      });
      const { service } = buildService({
        storage: storage.port,
        browserReaders: [reader],
        refreshAccessToken: refresher.fn,
        cdpLogin,
      });

      // When: authenticateInteractive
      const creds = await service.authenticateInteractive();

      // Then: returns via the browser reader and never touches cdpLogin
      expect(reader.calls).toBe(1);
      expect(creds.accessToken).toBe("reader_exchanged");
      expect(cdpLogin.calls).toBe(0);
    });

    test("no stored creds, all browserReaders fail, cdpLogin succeeds without refreshToken → resolves to Credentials with source=cdp", async () => {
      // Given: no stored creds, a browser reader that returns null, cdpLogin returns a token without a refreshToken
      const storage = createStorage(null);
      const reader = new StubReader({ type: "null" });
      const cdpLogin = new StubCdpLogin({
        type: "ok",
        value: { accessToken: "cdp_at", browser: "Chrome" },
      });
      const { service } = buildService({
        storage: storage.port,
        browserReaders: [reader],
        cdpLogin,
      });

      // When: authenticateInteractive
      const creds = await service.authenticateInteractive();

      // Then: creds are sourced from cdp and saved to storage
      expect(reader.calls).toBe(1);
      expect(creds.source).toBe("cdp");
      expect(creds.accessToken).toBe("cdp_at");
      expect(storage.state.saveCalls.length).toBe(1);
      expect(storage.state.saveCalls[0].source).toBe("cdp");
      expect(storage.state.saveCalls[0].accessToken).toBe("cdp_at");
    });

    test("no stored creds, all browserReaders fail, cdpLogin succeeds with refreshToken → source=cdp and refresh exchange invoked", async () => {
      // Given: cdpLogin returns a token that does include a refreshToken
      const storage = createStorage(null);
      const reader = new StubReader({ type: "null" });
      const refresher = createRefresher({ access_token: "cdp_exchanged" });
      const cdpLogin = new StubCdpLogin({
        type: "ok",
        value: { accessToken: "cdp_at", refreshToken: "cdp_refresh", browser: "Chrome" },
      });
      const { service } = buildService({
        storage: storage.port,
        browserReaders: [reader],
        refreshAccessToken: refresher.fn,
        cdpLogin,
      });

      // When: authenticateInteractive
      const creds = await service.authenticateInteractive();

      // Then: source is still cdp (not indexeddb) and the refresh exchange used the captured refresh token
      expect(reader.calls).toBe(1);
      expect(creds.source).toBe("cdp");
      expect(refresher.state.calls).toEqual(["cdp_refresh"]);
      expect(creds.accessToken).toBe("cdp_exchanged");
    });

    test("no stored creds, all browserReaders fail, no cdpLogin provided → rejects with AuthSourceMissingError", async () => {
      // Given: cdpLogin dependency is not configured at all
      const reader = new StubReader({ type: "null" });
      const { service } = buildService({
        browserReaders: [reader],
        cdpLogin: undefined,
      });

      // When/Then: rejects exactly as plain authenticate() does
      await expect(service.authenticateInteractive()).rejects.toBeInstanceOf(AuthSourceMissingError);
      expect(reader.calls).toBe(1);
    });

    test("no stored creds, all browserReaders fail, cdpLogin resolves null → rejects with AuthSourceMissingError", async () => {
      // Given: cdpLogin is configured but resolves to null (Chrome not found)
      const reader = new StubReader({ type: "null" });
      const cdpLogin = new StubCdpLogin({ type: "null" });
      const { service } = buildService({
        browserReaders: [reader],
        cdpLogin,
      });

      // When/Then: original AuthSourceMissingError surfaces and cdpLogin was tried
      await expect(service.authenticateInteractive()).rejects.toBeInstanceOf(AuthSourceMissingError);
      expect(reader.calls).toBe(1);
      expect(cdpLogin.calls).toBe(1);
    });

    test("no stored creds, all browserReaders fail, cdpLogin throws → rejects with the original AuthSourceMissingError", async () => {
      // Given: cdpLogin is configured but throws (timeout/WS failure)
      const reader = new StubReader({ type: "null" });
      const cdpLogin = new StubCdpLogin({
        type: "throw",
        err: new BrowserDataError("CDP login timed out after 60000ms"),
      });
      const { service } = buildService({
        browserReaders: [reader],
        cdpLogin,
      });

      // When/Then: original AuthSourceMissingError surfaces, not the raw CDP error, and cdpLogin was tried
      await expect(service.authenticateInteractive()).rejects.toBeInstanceOf(AuthSourceMissingError);
      expect(reader.calls).toBe(1);
      expect(cdpLogin.calls).toBe(1);
    });

    test("authenticate() throws a non-AuthSourceMissingError → propagates as-is, cdpLogin never invoked", async () => {
      // Given: storage.loadCredentials itself throws (not the Tier-4 exhaustion path)
      const boom = new NetworkError("disk unreadable", 500);
      const storage: StoragePort = {
        async saveCredentials() {},
        async loadCredentials(): Promise<Credentials | null> {
          throw boom;
        },
        async clearCredentials() {},
        getConfigDir() {
          return "/tmp/test-config";
        },
      };
      const cdpLogin = new StubCdpLogin({
        type: "ok",
        value: { accessToken: "cdp_at", browser: "Chrome" },
      });
      const { service } = buildService({ storage, cdpLogin });

      // When/Then: the original error propagates unchanged, cdpLogin is never tried
      await expect(service.authenticateInteractive()).rejects.toBe(boom);
      expect(cdpLogin.calls).toBe(0);
    });

    test("isolation: plain authenticate() never invokes cdpLogin even when configured", async () => {
      // Given: no usable stored creds, a browser reader that returns null, cdpLogin would succeed if called
      const storage = createStorage(boundCredentials({ expiresAt: Date.now() - 1000, refreshToken: "" }));
      const reader = new StubReader({ type: "null" });
      const cdpLogin = new StubCdpLogin({
        type: "ok",
        value: { accessToken: "cdp_at", browser: "Chrome" },
      });
      const { service } = buildService({
        storage: storage.port,
        browserReaders: [reader],
        cdpLogin,
      });

      // When/Then: plain authenticate() still throws after exhausting readers and never touches cdpLogin
      await expect(service.authenticate()).rejects.toBeInstanceOf(AuthSourceMissingError);
      expect(reader.calls).toBe(1);
      expect(cdpLogin.calls).toBe(0);
    });

    test("isolation: withAuth Tier 3 recovery never invokes cdpLogin even when configured", async () => {
      // Given: same setup as the Tier 3 browser-recovery withAuth test, plus a cdpLogin that would succeed
      const storage = createStorage(boundCredentials({ accessToken: "stale", refreshToken: "bad_refresh" }));
      const refresher = createRefresher();
      refresher.state.errorOnCall = { at: 1, err: new NetworkError("bad refresh", 401) };
      const reader = new StubReader({
        type: "ok",
        value: { accessToken: ownAccess("browser_fresh"), browser: "Safari" },
      });
      const cdpLogin = new StubCdpLogin({
        type: "ok",
        value: { accessToken: "cdp_at", browser: "Chrome" },
      });
      const { service } = buildService({
        storage: storage.port,
        browserReaders: [reader],
        refreshAccessToken: refresher.fn,
        cdpLogin,
      });
      let attempts = 0;
      const op = async (token: string) => {
        attempts++;
        if (attempts === 1) throw new NetworkError("unauthorized", 401);
        return token;
      };

      // When: withAuth runs its 401-recovery cascade (authenticate → executeWithRecovery → recoverTier3Browser)
      const result = await service.withAuth(op);

      // Then: Tier 3 reader was used, and cdpLogin was never touched
      expect(reader.calls).toBe(1);
      expect(result).toBe(ownAccess("browser_fresh"));
      expect(cdpLogin.calls).toBe(0);
    });
  });

  describe("withAuth", () => {
    test("401 → refresh → retry succeeds", async () => {
      // Given: valid stored creds and an operation that fails 401 once then succeeds
      const storage = createStorage(makeCredentials());
      const refresher = createRefresher({ access_token: "refreshed_for_retry" });
      const { service } = buildService({
        storage: storage.port,
        refreshAccessToken: refresher.fn,
      });
      let attempts = 0;
      const op = async (token: string) => {
        attempts++;
        if (attempts === 1) {
          throw new NetworkError("unauthorized", 401);
        }
        return token;
      };

      // When: withAuth runs the operation
      const result = await service.withAuth(op);

      // Then: refresh was called once and the retry used the new token
      expect(attempts).toBe(2);
      expect(refresher.state.calls).toEqual(["stored_refresh_token"]);
      expect(result).toBe("refreshed_for_retry");
      expect(storage.state.saveCalls.length).toBe(1);
      expect(storage.state.saveCalls[0].accessToken).toBe("refreshed_for_retry");
    });

    test("non-401 error → propagate without refresh", async () => {
      // Given: valid stored creds and an operation that throws a 500
      const storage = createStorage(makeCredentials());
      const refresher = createRefresher();
      const { service } = buildService({
        storage: storage.port,
        refreshAccessToken: refresher.fn,
      });
      const op = async () => {
        throw new NetworkError("server", 500);
      };

      // When/Then: error propagates and refresh was not called
      await expect(service.withAuth(op)).rejects.toBeInstanceOf(NetworkError);
      expect(refresher.state.calls.length).toBe(0);
    });

    test("401 on retry → propagate (no infinite loop)", async () => {
      // Given: valid stored creds and an operation that always returns 401
      const storage = createStorage(makeCredentials());
      const refresher = createRefresher({ access_token: "second_token" });
      const { service } = buildService({
        storage: storage.port,
        refreshAccessToken: refresher.fn,
      });
      let attempts = 0;
      const op = async () => {
        attempts++;
        throw new NetworkError("unauthorized", 401);
      };

      // When/Then: error after exactly two attempts
      await expect(service.withAuth(op)).rejects.toBeInstanceOf(NetworkError);
      expect(attempts).toBe(2);
      expect(refresher.state.calls.length).toBe(1);
    });

    test("parallel refresh already on disk → adopted without spending the refresh token", async () => {
      // Given: valid stored creds at start; refresh would throw (refresh token already rotated);
      //        a parallel process "writes" new creds to disk between attempts.
      const initial = makeCredentials({ accessToken: "stale", refreshToken: "stale_refresh" });
      const parallelUpdate = makeCredentials({
        accessToken: "parallel_written",
        refreshToken: "parallel_refresh",
      });
      let reloadCount = 0;
      const storagePort: StoragePort = {
        async saveCredentials() {},
        async loadCredentials() {
          reloadCount++;
          // First call (authenticate) returns stale; subsequent calls (Tier 2 reload,
          // Tier 3 stored-lookup) return the creds the parallel process "wrote".
          return reloadCount === 1 ? initial : parallelUpdate;
        },
        async clearCredentials() {},
        getConfigDir: () => "/tmp/test",
      };
      const refresher = createRefresher();
      refresher.state.errorOnCall = { at: 1, err: new NetworkError("bad refresh", 401) };
      const { service } = buildService({
        storage: storagePort,
        refreshAccessToken: refresher.fn,
      });
      let attempts = 0;
      const op = async (token: string) => {
        attempts++;
        if (attempts === 1) throw new NetworkError("unauthorized", 401);
        return token;
      };

      // When: withAuth runs
      const result = await service.withAuth(op);

      // Then: retry used the parallel-written token, no refresh request sent
      expect(result).toBe("parallel_written");
      expect(attempts).toBe(2);
      expect(refresher.state.calls.length).toBe(0);
    });

    test("Tier 3 recovery: refresh fails, disk unchanged, browser reader produces new creds → retry succeeds", async () => {
      // Given: stale stored creds, refresh fails, disk has nothing new,
      //        and a browser reader yields a fresh access token.
      const storage = createStorage(boundCredentials({ accessToken: "stale", refreshToken: "bad_refresh" }));
      const refresher = createRefresher();
      refresher.state.errorOnCall = { at: 1, err: new NetworkError("bad refresh", 401) };
      const reader = new StubReader({
        type: "ok",
        value: { accessToken: ownAccess("browser_fresh"), browser: "Safari" },
      });
      const { service } = buildService({
        storage: storage.port,
        browserReaders: [reader],
        refreshAccessToken: refresher.fn,
      });
      let attempts = 0;
      const op = async (token: string) => {
        attempts++;
        if (attempts === 1) throw new NetworkError("unauthorized", 401);
        return token;
      };

      // When: withAuth runs
      const result = await service.withAuth(op);

      // Then: Tier 3 reader was consulted and its token was used
      expect(reader.calls).toBe(1);
      expect(result).toBe(ownAccess("browser_fresh"));
      expect(attempts).toBe(2);
    });

    test("all tiers exhausted: Tier 3 creds also 401 → AuthExpiredError", async () => {
      // Given: refresh succeeds (Tier 1), retry 401; disk reload matches Tier 1;
      //        Tier 3 reader yields new creds, retry also 401.
      const storage = createStorage(boundCredentials());
      const refresher = createRefresher({ access_token: ownAccess("tier1_token") });
      const reader = new StubReader({
        type: "ok",
        value: { accessToken: ownAccess("tier3_token"), browser: "Safari" },
      });
      const { service } = buildService({
        storage: storage.port,
        browserReaders: [reader],
        refreshAccessToken: refresher.fn,
      });
      let attempts = 0;
      const op = async () => {
        attempts++;
        throw new NetworkError("unauthorized", 401);
      };

      // When/Then: AuthExpiredError after all recovery tiers exhausted
      await expect(service.withAuth(op)).rejects.toBeInstanceOf(AuthExpiredError);
      expect(attempts).toBe(3); // initial + Tier 1 retry + Tier 3 retry (Tier 2 skipped, disk matches)
      expect(reader.calls).toBe(1);
    });
  });

  describe("refresh mutex", () => {
    test("concurrent withAuth calls share a single refresh", async () => {
      const storage = createStorage(makeCredentials());
      const refresher = createRefresher({ access_token: "shared_refreshed" });
      const { service } = buildService({
        storage: storage.port,
        refreshAccessToken: refresher.fn,
      });
      let attempt = 0;
      const op = async (token: string) => {
        attempt++;
        if (attempt <= 2) throw new NetworkError("unauthorized", 401);
        return token;
      };

      const [r1, r2] = await Promise.all([service.withAuth(op), service.withAuth(op)]);

      expect(r1).toBe("shared_refreshed");
      expect(r2).toBe("shared_refreshed");
      expect(refresher.state.calls.length).toBe(1);
    });

    test("refresh runs inside the storage refresh lock", async () => {
      // Given: expiring creds and a storage that records lock usage
      const storage = createStorage(makeCredentials({ expiresAt: Date.now() + 60 * 1000 }));
      const events: string[] = [];
      storage.port.withRefreshLock = async (fn) => {
        events.push("lock");
        try {
          return await fn();
        } finally {
          events.push("unlock");
        }
      };
      const refresher = createRefresher();
      const refreshFn = async (token: string) => {
        events.push("refresh");
        return refresher.fn(token);
      };
      const { service } = buildService({ storage: storage.port, refreshAccessToken: refreshFn });

      // When: authenticate
      await service.authenticate();

      // Then: the refresh request happened between lock and unlock
      expect(events).toEqual(["lock", "refresh", "unlock"]);
    });

    test("refresh token rotated on disk by another process → refresh with the disk token", async () => {
      // Given: memory holds creds A; while waiting for the lock another process
      //        rotated the refresh token, but its access token is also expiring
      const inMemory = makeCredentials({ expiresAt: Date.now() + 60 * 1000 });
      const rotated = makeCredentials({
        accessToken: "other_process_access",
        refreshToken: "rotated_refresh_token",
        expiresAt: Date.now() + 60 * 1000,
      });
      const storage = createStorage(inMemory);
      storage.port.withRefreshLock = async (fn) => {
        storage.state.current = rotated;
        return fn();
      };
      const refresher = createRefresher();
      const { service } = buildService({ storage: storage.port, refreshAccessToken: refresher.fn });

      // When: authenticate
      const creds = await service.authenticate();

      // Then: the rotated token was spent, not the stale in-memory one
      expect(refresher.state.calls).toEqual(["rotated_refresh_token"]);
      expect(creds.accessToken).toBe("refreshed_access_token");
    });
  });

  describe("setManualToken", () => {
    test("exchanges + saves + returns creds with source=manual", async () => {
      // Given: a refresher that returns a brand-new access token
      const storage = createStorage(null);
      const refresher = createRefresher({
        access_token: "manual_access",
        refresh_token: "manual_refresh_in",
      });
      const { service } = buildService({
        storage: storage.port,
        refreshAccessToken: refresher.fn,
      });

      // When: setManualToken with a user-provided refresh token
      const creds = await service.setManualToken("user_provided_refresh");

      // Then: refresher was invoked, source is manual, creds saved
      expect(refresher.state.calls).toEqual(["user_provided_refresh"]);
      expect(creds.source).toBe("manual");
      expect(creds.accessToken).toBe("manual_access");
      expect(storage.state.saveCalls.length).toBe(1);
      expect(storage.state.saveCalls[0].source).toBe("manual");
    });

    test("rotation: response contains new refresh_token → new token saved", async () => {
      // Given: refresher returns a rotated refresh_token
      const storage = createStorage(null);
      const refresher = createRefresher({
        refresh_token: "rotated_refresh_token",
      });
      const { service } = buildService({
        storage: storage.port,
        refreshAccessToken: refresher.fn,
      });

      // When: setManualToken with the original token
      const creds = await service.setManualToken("original_user_token");

      // Then: stored refreshToken is the rotated one, not the original
      expect(creds.refreshToken).toBe("rotated_refresh_token");
      expect(storage.state.saveCalls[0].refreshToken).toBe("rotated_refresh_token");
    });
  });

  describe("getStatus", () => {
    test("authenticated state when creds valid", async () => {
      // Given: storage has unexpired creds
      const storage = createStorage(
        makeCredentials({
          expiresAt: Date.now() + 60_000,
          source: "manual",
        }),
      );
      const { service } = buildService({ storage: storage.port });

      // When: getStatus
      const status = await service.getStatus();

      // Then: reports authenticated
      expect(status.isAuthenticated).toBe(true);
      expect(status.isExpired).toBe(false);
      expect(status.source).toBe("manual");
      expect(status.expiresAt).toBeGreaterThan(Date.now());
    });

    test("expired state when creds past expiresAt", async () => {
      // Given: storage has expired creds
      const storage = createStorage(makeCredentials({ expiresAt: Date.now() - 1000, source: "cookie" }));
      const { service } = buildService({ storage: storage.port });

      // When: getStatus
      const status = await service.getStatus();

      // Then: reports expired
      expect(status.isAuthenticated).toBe(false);
      expect(status.isExpired).toBe(true);
      expect(status.source).toBe("cookie");
    });

    test("unauthenticated state when no creds saved", async () => {
      // Given: empty storage
      const { service } = buildService();

      // When: getStatus
      const status = await service.getStatus();

      // Then: reports unauthenticated with null fields
      expect(status.isAuthenticated).toBe(false);
      expect(status.isExpired).toBe(false);
      expect(status.source).toBeNull();
      expect(status.expiresAt).toBeNull();
    });
  });

  describe("logout", () => {
    test("clearCredentials called", async () => {
      // Given: storage has creds and is wired to AuthService
      const storage = createStorage(makeCredentials());
      const { service } = buildService({ storage: storage.port });

      // When: logout
      await service.logout();

      // Then: storage.clearCredentials was invoked exactly once
      expect(storage.state.clearCalls).toBe(1);
      expect(storage.state.current).toBeNull();
    });
  });

  describe("account binding", () => {
    const USER_RT = "user-refresh-token";
    const FOREIGN_RT = "foreign-refresh-token";

    const USER_ACCESS = accessTokenFor("1001");
    const FOREIGN_ACCESS = accessTokenFor("2002");

    /** Exchanges each known refresh token for an access token of its own account; rejects the rest. */
    function accountRefresher(accounts: Record<string, string>) {
      const calls: string[] = [];
      const fn = async (token: string): Promise<TokenRefreshResponse> => {
        calls.push(token);
        const access = accounts[token];
        if (!access) throw new AuthExpiredError("Token refresh rejected: 401");
        return { token_type: "Bearer", expires_in: 1800, access_token: access, refresh_token: `${token}-rotated` };
      };
      return { fn, calls };
    }

    function recordingLogger(): { logger: LoggerPort; warnings: unknown[][] } {
      const warnings: unknown[][] = [];
      return { logger: { ...createLogger(), warn: (...args: unknown[]) => warnings.push(args) }, warnings };
    }

    function browserToken(refreshToken: string): StubReader {
      return new StubReader({
        type: "ok",
        value: { accessToken: "unpaired-jwt-from-the-store", refreshToken, browser: "Chrome" },
      });
    }

    /** Bound to account 1001, expired, and its refresh token is no longer accepted. */
    function unusableUserCredentials(overrides: Partial<Credentials> = {}): Credentials {
      return makeCredentials({
        accessToken: USER_ACCESS,
        refreshToken: "spent-user-refresh-token",
        expiresAt: Date.now() - 60_000,
        accountId: "1001",
        ...overrides,
      });
    }

    describe("headless paths", () => {
      test("authenticate refuses a browser token for another account and keeps the stored credentials", async () => {
        // Given: unusable stored credentials for 1001, and a store holding another account's token
        const stored = unusableUserCredentials();
        const storage = createStorage(stored);
        const refresher = accountRefresher({ [FOREIGN_RT]: FOREIGN_ACCESS });
        const { logger, warnings } = recordingLogger();
        const { service } = buildService({
          storage: storage.port,
          browserReaders: [browserToken(FOREIGN_RT)],
          refreshAccessToken: refresher.fn,
          logger,
        });

        // When/Then: the normal auth failure
        await expect(service.authenticate()).rejects.toBeInstanceOf(AuthSourceMissingError);

        // Then: nothing was saved, and one warning without any token value
        expect(storage.state.saveCalls).toHaveLength(0);
        expect(storage.state.current).toEqual(stored);
        expect(warnings).toHaveLength(1);
        const logged = JSON.stringify(warnings);
        for (const secret of [FOREIGN_RT, FOREIGN_ACCESS, `${FOREIGN_RT}-rotated`, USER_ACCESS]) {
          expect(logged).not.toContain(secret);
        }
      });

      test("tier-3 recovery after a 401 refuses another account and rethrows the 401", async () => {
        // Given: valid-looking credentials for 1001 that the API rejects, and a foreign token in the store
        const stored = makeCredentials({
          accessToken: USER_ACCESS,
          refreshToken: "spent-user-refresh-token",
          accountId: "1001",
        });
        const storage = createStorage(stored);
        const refresher = accountRefresher({ [FOREIGN_RT]: FOREIGN_ACCESS });
        const { service } = buildService({
          storage: storage.port,
          browserReaders: [browserToken(FOREIGN_RT)],
          refreshAccessToken: refresher.fn,
          logger: recordingLogger().logger,
        });
        const unauthorized = new NetworkError("unauthorized", 401);
        const tokensUsed: string[] = [];
        const op = async (token: string) => {
          tokensUsed.push(token);
          throw unauthorized;
        };

        // When/Then: the original 401 surfaces
        await expect(service.withAuth(op)).rejects.toBe(unauthorized);

        // Then: the foreign token was exchanged but never used or saved
        expect(refresher.calls).toEqual(["spent-user-refresh-token", FOREIGN_RT]);
        expect(tokensUsed).toEqual([USER_ACCESS]);
        expect(storage.state.saveCalls).toHaveLength(0);
        expect(storage.state.current).toEqual(stored);
      });

      test("a token for the bound account is accepted", async () => {
        // Given: the store holds the user's own account
        const storage = createStorage(unusableUserCredentials());
        const refresher = accountRefresher({ [USER_RT]: USER_ACCESS });
        const { logger, warnings } = recordingLogger();
        const { service } = buildService({
          storage: storage.port,
          browserReaders: [browserToken(USER_RT)],
          refreshAccessToken: refresher.fn,
          logger,
        });

        // When
        const creds = await service.authenticate();

        // Then
        expect(creds.accessToken).toBe(USER_ACCESS);
        expect(creds.accountId).toBe("1001");
        expect(storage.state.current).toEqual(creds);
        expect(warnings).toHaveLength(0);
      });

      test("a refused reader does not stop the next reader that holds the bound account", async () => {
        // Given: one browser signed in to another account, another to the user's
        const storage = createStorage(unusableUserCredentials());
        const refresher = accountRefresher({ [FOREIGN_RT]: FOREIGN_ACCESS, [USER_RT]: USER_ACCESS });
        const { service } = buildService({
          storage: storage.port,
          browserReaders: [browserToken(FOREIGN_RT), browserToken(USER_RT)],
          refreshAccessToken: refresher.fn,
          logger: recordingLogger().logger,
        });

        // When
        const creds = await service.authenticate();

        // Then
        expect(creds.accountId).toBe("1001");
        expect(storage.state.saveCalls.map((c) => c.accountId)).toEqual(["1001"]);
      });

      test("a token without a sub is refused once an account is bound", async () => {
        // Given: a cookie-path token that names no account
        const storage = createStorage(unusableUserCredentials());
        const reader = new StubReader({
          type: "ok",
          value: { accessToken: accessTokenFor(undefined), browser: "Safari" },
        });
        const { service } = buildService({
          storage: storage.port,
          browserReaders: [reader],
          refreshAccessToken: accountRefresher({}).fn,
          logger: recordingLogger().logger,
        });

        // When/Then
        await expect(service.authenticate()).rejects.toBeInstanceOf(AuthSourceMissingError);
        expect(storage.state.saveCalls).toHaveLength(0);
      });

      test("a stored refresh that returns another account's token is refused and the stored credentials are kept", async () => {
        // Given: expired credentials for 1001 whose refresh comes back for 2002
        const stored = makeCredentials({
          accessToken: USER_ACCESS,
          refreshToken: USER_RT,
          expiresAt: Date.now() - 1000,
          accountId: "1001",
        });
        const storage = createStorage(stored);
        const refresher = accountRefresher({ [USER_RT]: FOREIGN_ACCESS });
        const { logger, warnings } = recordingLogger();
        const { service } = buildService({ storage: storage.port, refreshAccessToken: refresher.fn, logger });

        // When/Then
        await expect(service.authenticate()).rejects.toBeInstanceOf(AuthSourceMissingError);

        // Then: exchanged once, never saved, and one warning without any token value
        expect(refresher.calls).toEqual([USER_RT]);
        expect(storage.state.saveCalls).toHaveLength(0);
        expect(storage.state.current).toEqual(stored);
        expect(warnings).toHaveLength(1);
        const logged = JSON.stringify(warnings);
        for (const secret of [USER_RT, FOREIGN_ACCESS, `${USER_RT}-rotated`, USER_ACCESS]) {
          expect(logged).not.toContain(secret);
        }
      });

      test("a stored refresh after a 401 that returns another account's token is never used", async () => {
        // Given: credentials for 1001 that the API rejects, whose refresh comes back for 2002
        const stored = makeCredentials({ accessToken: USER_ACCESS, refreshToken: USER_RT, accountId: "1001" });
        const storage = createStorage(stored);
        const { service } = buildService({
          storage: storage.port,
          refreshAccessToken: accountRefresher({ [USER_RT]: FOREIGN_ACCESS }).fn,
          logger: recordingLogger().logger,
        });
        const unauthorized = new NetworkError("unauthorized", 401);
        const tokensUsed: string[] = [];
        const op = async (token: string) => {
          tokensUsed.push(token);
          throw unauthorized;
        };

        // When/Then
        await expect(service.withAuth(op)).rejects.toBe(unauthorized);
        expect(tokensUsed).toEqual([USER_ACCESS]);
        expect(storage.state.saveCalls).toHaveLength(0);
      });

      test("a stored refresh whose token names no account is refused once an account is bound", async () => {
        // Given
        const stored = makeCredentials({ refreshToken: USER_RT, expiresAt: Date.now() - 1000, accountId: "1001" });
        const storage = createStorage(stored);
        const { service } = buildService({
          storage: storage.port,
          refreshAccessToken: accountRefresher({ [USER_RT]: accessTokenFor(undefined) }).fn,
          logger: recordingLogger().logger,
        });

        // When/Then
        await expect(service.authenticate()).rejects.toBeInstanceOf(AuthSourceMissingError);
        expect(storage.state.saveCalls).toHaveLength(0);
        expect(storage.state.current).toEqual(stored);
      });

      test("overlapping refreshes of different tokens each get their own exchange", async () => {
        // Given: the user's refresh fails once (transient), so call 1 falls through to a
        //        reader holding another account's token, whose exchange is still in flight
        const stored = makeCredentials({
          accessToken: USER_ACCESS,
          refreshToken: USER_RT,
          expiresAt: Date.now() - 1000,
          accountId: "1001",
        });
        const storage = createStorage(stored);
        const calls: string[] = [];
        let releaseForeign: () => void = () => {};
        const foreignExchange = new Promise<TokenRefreshResponse>((resolve) => {
          releaseForeign = () =>
            resolve({ token_type: "Bearer", expires_in: 1800, access_token: FOREIGN_ACCESS, refresh_token: "f2" });
        });
        const refresh = async (token: string): Promise<TokenRefreshResponse> => {
          calls.push(token);
          if (token === FOREIGN_RT) return foreignExchange;
          if (calls.filter((t) => t === USER_RT).length === 1) throw new NetworkError("connection reset");
          return { token_type: "Bearer", expires_in: 1800, access_token: USER_ACCESS, refresh_token: "u2" };
        };
        const { service } = buildService({
          storage: storage.port,
          browserReaders: [browserToken(FOREIGN_RT)],
          refreshAccessToken: refresh,
          logger: recordingLogger().logger,
        });
        const waitForCalls = async (n: number) => {
          for (let i = 0; i < 50 && calls.length < n; i++) await new Promise((r) => setTimeout(r, 1));
        };

        // When: call 2 refreshes the stored token while call 1's foreign exchange is pending
        const first = service.authenticate();
        await waitForCalls(2);
        const second = service.authenticate();
        await waitForCalls(3);
        releaseForeign();

        // Then: call 2 made its own exchange and got its own account; call 1 refused the foreign one
        expect(calls.slice(0, 3)).toEqual([USER_RT, FOREIGN_RT, USER_RT]);
        const creds = await second;
        expect(creds.accessToken).toBe(USER_ACCESS);
        expect(creds.accountId).toBe("1001");
        await expect(first).rejects.toBeInstanceOf(AuthSourceMissingError);
        expect(storage.state.saveCalls.map((c) => [c.accessToken, c.accountId])).toEqual([[USER_ACCESS, "1001"]]);
      });
    });

    describe("interactive paths", () => {
      /** Records every confirmation request, with how many saves had happened by then, and answers it. */
      function confirmer(answer: boolean, storage: { state: StorageState }) {
        const asked: Array<AccountSwitch & { savesSoFar: number }> = [];
        const options: InteractiveAuthOptions = {
          confirmAccountSwitch: async (change) => {
            asked.push({ ...change, savesSoFar: storage.state.saveCalls.length });
            return answer;
          },
        };
        return { asked, options };
      }

      test("af auth switches accounts once confirmed, asking before saving", async () => {
        // Given: unusable credentials for 1001 and a browser signed in to 2002
        const storage = createStorage(unusableUserCredentials());
        const { service } = buildService({
          storage: storage.port,
          browserReaders: [browserToken(FOREIGN_RT)],
          refreshAccessToken: accountRefresher({ [FOREIGN_RT]: FOREIGN_ACCESS }).fn,
        });
        const { asked, options } = confirmer(true, storage);

        // When
        const creds = await service.authenticateInteractive(options);

        // Then: asked once, ahead of the save, and the new account is bound
        expect(asked).toEqual([{ from: "1001", to: "2002", savesSoFar: 0 }]);
        expect(creds.accountId).toBe("2002");
        expect(storage.state.current?.accountId).toBe("2002");
      });

      test("af auth keeps the stored credentials when the switch is declined, and tries nothing else", async () => {
        // Given: a browser signed in to 2002, another to 1001, and a login window that would work
        const stored = unusableUserCredentials();
        const storage = createStorage(stored);
        const ownReader = browserToken(USER_RT);
        const cdpLogin = new StubCdpLogin({
          type: "ok",
          value: { accessToken: "page-jwt", refreshToken: USER_RT, browser: "Chrome" },
        });
        const { service } = buildService({
          storage: storage.port,
          browserReaders: [browserToken(FOREIGN_RT), ownReader],
          refreshAccessToken: accountRefresher({ [FOREIGN_RT]: FOREIGN_ACCESS, [USER_RT]: USER_ACCESS }).fn,
          cdpLogin,
        });
        const { asked, options } = confirmer(false, storage);

        // When/Then
        await expect(service.authenticateInteractive(options)).rejects.toBeInstanceOf(AccountSwitchRefusedError);
        expect(asked).toHaveLength(1);
        expect(storage.state.saveCalls).toHaveLength(0);
        expect(storage.state.current).toEqual(stored);
        expect(ownReader.calls).toBe(0);
        expect(cdpLogin.calls).toBe(0);
      });

      test("a switch is refused when nothing can confirm it", async () => {
        // Given: no confirmation callback at all
        const stored = unusableUserCredentials();
        const storage = createStorage(stored);
        const { service } = buildService({
          storage: storage.port,
          browserReaders: [browserToken(FOREIGN_RT)],
          refreshAccessToken: accountRefresher({ [FOREIGN_RT]: FOREIGN_ACCESS }).fn,
        });

        // When/Then
        await expect(service.authenticateInteractive()).rejects.toBeInstanceOf(AccountSwitchRefusedError);
        expect(storage.state.current).toEqual(stored);
      });

      test("af auth through the CDP login window asks before a switch", async () => {
        // Given: no usable reader, and the login window signs in to 2002
        const storage = createStorage(unusableUserCredentials());
        const cdpLogin = new StubCdpLogin({
          type: "ok",
          value: { accessToken: "page-jwt", refreshToken: FOREIGN_RT, browser: "Chrome" },
        });
        const { service } = buildService({
          storage: storage.port,
          refreshAccessToken: accountRefresher({ [FOREIGN_RT]: FOREIGN_ACCESS }).fn,
          cdpLogin,
        });
        const { asked, options } = confirmer(true, storage);

        // When
        const creds = await service.authenticateInteractive(options);

        // Then
        expect(asked).toEqual([{ from: "1001", to: "2002", savesSoFar: 0 }]);
        expect(creds.source).toBe("cdp");
        expect(storage.state.current?.accountId).toBe("2002");
      });

      test("af auth --manual switches accounts once confirmed", async () => {
        // Given: valid credentials for 1001, and a pasted token for 2002
        const storage = createStorage(makeCredentials({ accessToken: USER_ACCESS, accountId: "1001" }));
        const { service } = buildService({
          storage: storage.port,
          refreshAccessToken: accountRefresher({ [FOREIGN_RT]: FOREIGN_ACCESS }).fn,
        });
        const { asked, options } = confirmer(true, storage);

        // When
        const creds = await service.setManualToken(FOREIGN_RT, options);

        // Then
        expect(asked).toEqual([{ from: "1001", to: "2002", savesSoFar: 0 }]);
        expect(creds.accountId).toBe("2002");
        expect(storage.state.current?.accountId).toBe("2002");
      });

      test("af auth --manual keeps the stored credentials when the switch is declined", async () => {
        // Given
        const stored = makeCredentials({ accessToken: USER_ACCESS, accountId: "1001" });
        const storage = createStorage(stored);
        const { service } = buildService({
          storage: storage.port,
          refreshAccessToken: accountRefresher({ [FOREIGN_RT]: FOREIGN_ACCESS }).fn,
        });

        // When/Then
        await expect(service.setManualToken(FOREIGN_RT, confirmer(false, storage).options)).rejects.toBeInstanceOf(
          AccountSwitchRefusedError,
        );
        expect(storage.state.saveCalls).toHaveLength(0);
        expect(storage.state.current).toEqual(stored);
      });

      test("af auth refresh asks with the account it logged out as the reference", async () => {
        // Given: valid credentials for 1001, and a browser signed in to 2002
        const storage = createStorage(makeCredentials({ accessToken: USER_ACCESS, accountId: "1001" }));
        const { service } = buildService({
          storage: storage.port,
          browserReaders: [browserToken(FOREIGN_RT)],
          refreshAccessToken: accountRefresher({ [FOREIGN_RT]: FOREIGN_ACCESS }).fn,
        });
        const { asked, options } = confirmer(true, storage);

        // When
        const creds = await service.reauthenticateInteractive(options);

        // Then: logged out first, then asked about 1001 -> 2002 before switching
        expect(storage.state.clearCalls).toBe(1);
        expect(asked).toEqual([{ from: "1001", to: "2002", savesSoFar: 0 }]);
        expect(creds.accountId).toBe("2002");
      });

      test("af auth refresh puts the logged-out credentials back when the switch is declined", async () => {
        // Given
        const stored = makeCredentials({ accessToken: USER_ACCESS, accountId: "1001" });
        const storage = createStorage(stored);
        const { service } = buildService({
          storage: storage.port,
          browserReaders: [browserToken(FOREIGN_RT)],
          refreshAccessToken: accountRefresher({ [FOREIGN_RT]: FOREIGN_ACCESS }).fn,
        });

        // When/Then
        await expect(service.reauthenticateInteractive(confirmer(false, storage).options)).rejects.toBeInstanceOf(
          AccountSwitchRefusedError,
        );
        expect(storage.state.clearCalls).toBe(1);
        expect(storage.state.current).toEqual(stored);
      });

      test("af auth refresh does not put them back over credentials saved meanwhile", async () => {
        // Given: another login saves credentials while the question is open
        const storage = createStorage(makeCredentials({ accessToken: USER_ACCESS, accountId: "1001" }));
        const { service } = buildService({
          storage: storage.port,
          browserReaders: [browserToken(FOREIGN_RT)],
          refreshAccessToken: accountRefresher({ [FOREIGN_RT]: FOREIGN_ACCESS }).fn,
        });
        const meanwhile = makeCredentials({ accessToken: "saved-meanwhile", accountId: "1001" });

        // When/Then
        await expect(
          service.reauthenticateInteractive({
            confirmAccountSwitch: async () => {
              storage.state.current = meanwhile;
              return false;
            },
          }),
        ).rejects.toBeInstanceOf(AccountSwitchRefusedError);
        expect(storage.state.current).toBe(meanwhile);
      });

      test("af auth refresh into the same account asks nothing", async () => {
        // Given
        const storage = createStorage(makeCredentials({ accessToken: USER_ACCESS, accountId: "1001" }));
        const { service } = buildService({
          storage: storage.port,
          browserReaders: [browserToken(USER_RT)],
          refreshAccessToken: accountRefresher({ [USER_RT]: USER_ACCESS }).fn,
        });
        const { asked, options } = confirmer(false, storage);

        // When
        const creds = await service.reauthenticateInteractive(options);

        // Then
        expect(asked).toEqual([]);
        expect(creds.accountId).toBe("1001");
      });

      test("a first login saves without asking and names the account it bound", async () => {
        // Given: no auth.json, and a browser signed in to 2002
        const storage = createStorage(null);
        const { service } = buildService({
          storage: storage.port,
          browserReaders: [browserToken(FOREIGN_RT)],
          refreshAccessToken: accountRefresher({ [FOREIGN_RT]: FOREIGN_ACCESS }).fn,
        });
        const { asked, options } = confirmer(false, storage);
        const bound: Array<{ accountId: string; savesSoFar: number }> = [];

        // When
        const creds = await service.authenticateInteractive({
          ...options,
          onAccountBound: (accountId) => bound.push({ accountId, savesSoFar: storage.state.saveCalls.length }),
        });

        // Then
        expect(asked).toEqual([]);
        expect(bound).toEqual([{ accountId: "2002", savesSoFar: 0 }]);
        expect(creds.accountId).toBe("2002");
        expect(storage.state.current?.accountId).toBe("2002");
      });

      test("a token without a sub is a switch to an unidentified account and needs confirmation", async () => {
        // Given: a cookie-path token that names no account
        const stored = unusableUserCredentials();
        const storage = createStorage(stored);
        const reader = new StubReader({
          type: "ok",
          value: { accessToken: accessTokenFor(undefined), browser: "Safari" },
        });
        const { service } = buildService({
          storage: storage.port,
          browserReaders: [reader],
          refreshAccessToken: accountRefresher({}).fn,
        });
        const { asked, options } = confirmer(false, storage);

        // When/Then
        await expect(service.authenticateInteractive(options)).rejects.toBeInstanceOf(AccountSwitchRefusedError);
        expect(asked).toEqual([{ from: "1001", to: undefined, savesSoFar: 0 }]);
        expect(storage.state.current).toEqual(stored);
      });

      test("af auth refuses a stored refresh that returns another account, without asking, and keeps looking", async () => {
        // Given: expired credentials for 1001 whose refresh comes back for 2002, and a browser signed in to 1001
        const storage = createStorage(
          makeCredentials({
            accessToken: USER_ACCESS,
            refreshToken: "stored-refresh-token",
            expiresAt: Date.now() - 1000,
            accountId: "1001",
          }),
        );
        const { service } = buildService({
          storage: storage.port,
          browserReaders: [browserToken(USER_RT)],
          refreshAccessToken: accountRefresher({ "stored-refresh-token": FOREIGN_ACCESS, [USER_RT]: USER_ACCESS }).fn,
          logger: recordingLogger().logger,
        });
        const { asked, options } = confirmer(true, storage);

        // When
        const creds = await service.authenticateInteractive(options);

        // Then: no question while the refresh lock was held, and only the bound account was saved
        expect(asked).toEqual([]);
        expect(creds.accessToken).toBe(USER_ACCESS);
        expect(storage.state.saveCalls.map((c) => c.accountId)).toEqual(["1001"]);
      });
    });

    describe("stored account id", () => {
      test("a legacy auth.json without an id adopts it on the next refresh", async () => {
        // Given: credentials written before account binding, about to expire
        const storage = createStorage(makeCredentials({ refreshToken: USER_RT, expiresAt: Date.now() + 1000 }));
        expect(storage.state.current).not.toHaveProperty("accountId");
        const { service } = buildService({
          storage: storage.port,
          refreshAccessToken: accountRefresher({ [USER_RT]: USER_ACCESS }).fn,
        });

        // When
        await service.authenticate();

        // Then
        expect(storage.state.current?.accountId).toBe("1001");
      });

      test("a legacy auth.json whose access token names the account keeps it across a refresh", async () => {
        // Given: credentials written before account binding, for 1001, about to expire
        const storage = createStorage(
          makeCredentials({ accessToken: USER_ACCESS, refreshToken: USER_RT, expiresAt: Date.now() + 1000 }),
        );
        const { logger, warnings } = recordingLogger();
        const { service } = buildService({
          storage: storage.port,
          refreshAccessToken: accountRefresher({ [USER_RT]: USER_ACCESS }).fn,
          logger,
        });

        // When
        const creds = await service.authenticate();

        // Then
        expect(creds.refreshToken).toBe(`${USER_RT}-rotated`);
        expect(storage.state.current?.accountId).toBe("1001");
        expect(warnings).toHaveLength(0);
      });

      test("a legacy auth.json without an id is bound to its stored access token's account", async () => {
        // Given: unusable legacy credentials with no id, whose access token names account 1001
        const storage = createStorage(unusableUserCredentials({ accountId: undefined }));
        const { logger, warnings } = recordingLogger();
        const { service } = buildService({
          storage: storage.port,
          browserReaders: [browserToken(FOREIGN_RT)],
          refreshAccessToken: accountRefresher({ [FOREIGN_RT]: FOREIGN_ACCESS }).fn,
          logger,
        });

        // When / Then: a headless caller refuses the other account's token
        await expect(service.authenticate()).rejects.toThrow();
        expect(storage.state.current?.accessToken).toBe(USER_ACCESS);
        expect(warnings).toHaveLength(1);
      });

      test("a legacy auth.json whose access token has no sub binds nothing, so no browser store is read", async () => {
        // Given: unusable legacy credentials with no id and an opaque access token
        const stored = unusableUserCredentials({ accountId: undefined, accessToken: makeCredentials().accessToken });
        const storage = createStorage(stored);
        const reader = browserToken(FOREIGN_RT);
        const refresher = accountRefresher({ [FOREIGN_RT]: FOREIGN_ACCESS });
        const { service } = buildService({
          storage: storage.port,
          browserReaders: [reader],
          refreshAccessToken: refresher.fn,
          logger: recordingLogger().logger,
        });

        // When/Then: only the stored refresh token was tried
        await expect(service.authenticate()).rejects.toBeInstanceOf(AuthSourceMissingError);
        expect(refresher.calls).toEqual(["spent-user-refresh-token"]);
        expect(reader.calls).toBe(0);
        expect(storage.state.current).toEqual(stored);
      });

      test("a legacy auth.json whose access token has no sub adopts its own refresh's account", async () => {
        // Given: expired legacy credentials with no id, an opaque access token, and a browser store
        const storage = createStorage(
          makeCredentials({ refreshToken: USER_RT, expiresAt: Date.now() - 1000, accountId: undefined }),
        );
        const reader = browserToken(FOREIGN_RT);
        const { service } = buildService({
          storage: storage.port,
          browserReaders: [reader],
          refreshAccessToken: accountRefresher({ [USER_RT]: USER_ACCESS, [FOREIGN_RT]: FOREIGN_ACCESS }).fn,
        });

        // When
        const creds = await service.authenticate();

        // Then
        expect(creds.accessToken).toBe(USER_ACCESS);
        expect(storage.state.current?.accountId).toBe("1001");
        expect(reader.calls).toBe(0);
      });

      test("a refresh keeps the bound id", async () => {
        // Given: bound credentials about to expire
        const storage = createStorage(
          makeCredentials({ refreshToken: USER_RT, expiresAt: Date.now() + 1000, accountId: "1001" }),
        );
        const { service } = buildService({
          storage: storage.port,
          refreshAccessToken: accountRefresher({ [USER_RT]: USER_ACCESS }).fn,
        });

        // When
        const creds = await service.authenticate();

        // Then
        expect(creds.accessToken).toBe(USER_ACCESS);
        expect(creds.accountId).toBe("1001");
      });
    });

    describe("no account bound", () => {
      async function expectLoginRequired(attempt: Promise<unknown>): Promise<void> {
        const err = await attempt.then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(AuthSourceMissingError);
        expect((err as AuthSourceMissingError).hint).toContain("'af auth'");
        expect((err as AuthSourceMissingError).message).toContain("'af auth'");
      }

      test("with no auth.json a headless caller reads no browser store and saves nothing", async () => {
        // Given: no auth.json, and a browser store holding a token
        const storage = createStorage(null);
        const reader = browserToken(FOREIGN_RT);
        const refresher = accountRefresher({ [FOREIGN_RT]: FOREIGN_ACCESS });
        const { service } = buildService({
          storage: storage.port,
          browserReaders: [reader],
          refreshAccessToken: refresher.fn,
        });

        // When/Then: the normal auth error, pointing at af auth
        await expectLoginRequired(service.authenticate());

        // Then: the store's token was neither read nor spent
        expect(reader.calls).toBe(0);
        expect(refresher.calls).toEqual([]);
        expect(storage.state.saveCalls).toHaveLength(0);
      });

      test("right after logout a headless caller reads no browser store and saves nothing", async () => {
        // Given: credentials bound to 1001, and a browser store holding a token
        const storage = createStorage(makeCredentials({ accessToken: USER_ACCESS, accountId: "1001" }));
        const reader = browserToken(USER_RT);
        const refresher = accountRefresher({ [USER_RT]: USER_ACCESS });
        const { service } = buildService({
          storage: storage.port,
          browserReaders: [reader],
          refreshAccessToken: refresher.fn,
        });

        // When: logged out, then a headless caller authenticates
        await service.logout();
        await expectLoginRequired(service.authenticate());

        // Then
        expect(reader.calls).toBe(0);
        expect(refresher.calls).toEqual([]);
        expect(storage.state.current).toBeNull();
      });

      test("tier-3 recovery reads no browser store when the stored credentials name no account", async () => {
        // Given: legacy credentials with an opaque access token that the API rejects
        const stored = makeCredentials({ refreshToken: "spent-user-refresh-token" });
        const storage = createStorage(stored);
        const reader = browserToken(FOREIGN_RT);
        const { service } = buildService({
          storage: storage.port,
          browserReaders: [reader],
          refreshAccessToken: accountRefresher({ [FOREIGN_RT]: FOREIGN_ACCESS }).fn,
        });
        const unauthorized = new NetworkError("unauthorized", 401);

        // When/Then: the original 401 surfaces
        await expect(
          service.withAuth(async () => {
            throw unauthorized;
          }),
        ).rejects.toBe(unauthorized);
        expect(reader.calls).toBe(0);
        expect(storage.state.current).toEqual(stored);
      });

      test("a logout during a request is not undone by the 401 recovery", async () => {
        // Given: credentials bound to 1001 that are still refreshable
        const storage = createStorage(
          makeCredentials({ accessToken: USER_ACCESS, refreshToken: USER_RT, accountId: "1001" }),
        );
        const refresher = accountRefresher({ [USER_RT]: USER_ACCESS });
        const { service } = buildService({
          storage: storage.port,
          browserReaders: [browserToken(USER_RT)],
          refreshAccessToken: refresher.fn,
        });
        const unauthorized = new NetworkError("unauthorized", 401);

        // When: the user logs out while the request is in flight, and it comes back 401
        await expect(
          service.withAuth(async () => {
            await service.logout();
            throw unauthorized;
          }),
        ).rejects.toBe(unauthorized);

        // Then: nothing logged back in
        expect(refresher.calls).toEqual([]);
        expect(storage.state.saveCalls).toHaveLength(0);
        expect(storage.state.current).toBeNull();
      });
    });
  });
});
