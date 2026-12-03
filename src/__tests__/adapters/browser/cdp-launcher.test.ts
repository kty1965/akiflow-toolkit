import { describe, expect, mock, test } from "bun:test";
import {
  CdpBrowserLogin,
  type CdpBrowserLoginOptions,
  type CdpChildProcess,
  type CdpFetchResponse,
  type CdpWebSocketEvent,
  type CdpWebSocketEventName,
  type MinimalWebSocket,
  parseTokenBody,
  pickStoredAccountToken,
} from "@adapters/browser/cdp-launcher.ts";
import { BrowserDataError } from "@core/errors/index.ts";
import type { LoggerPort } from "@core/ports/logger-port.ts";

// --- Test doubles ---------------------------------------------------------

function silentLogger(): LoggerPort {
  return {
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

class FakeChildProcess implements CdpChildProcess {
  killed = false;
  killSignal: NodeJS.Signals | number | undefined;
  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.killSignal = signal;
    return true;
  }
}

class FakeWebSocket implements MinimalWebSocket {
  closed = false;
  closeCode: number | undefined;
  sent: string[] = [];
  private readonly listeners: Record<CdpWebSocketEventName, Array<(ev: CdpWebSocketEvent) => void>> = {
    open: [],
    message: [],
    close: [],
    error: [],
  };

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number): void {
    this.closed = true;
    this.closeCode = code;
  }

  addEventListener(event: CdpWebSocketEventName, handler: (ev: CdpWebSocketEvent) => void): void {
    this.listeners[event].push(handler);
  }

  // Test helpers
  emit(event: CdpWebSocketEventName, ev: CdpWebSocketEvent = {}): void {
    for (const h of this.listeners[event]) h(ev);
  }

  emitMessage(payload: unknown): void {
    this.emit("message", { data: JSON.stringify(payload) });
  }

  /** Returns the parsed CDP command at index `i` from the sent buffer. */
  sentCommand(i: number): { id: number; method: string; params?: unknown } {
    return JSON.parse(this.sent[i]) as { id: number; method: string; params?: unknown };
  }
}

interface MakeOptionsOverrides {
  port?: number;
  loginTimeoutMs?: number;
  discoveryTimeoutMs?: number;
  storagePollIntervalMs?: number;
  chromePath?: string;
  spawnFn?: CdpBrowserLoginOptions["spawnFn"];
  fetchFn?: CdpBrowserLoginOptions["fetchFn"];
  createWebSocketFn?: CdpBrowserLoginOptions["createWebSocketFn"];
  existsFn?: CdpBrowserLoginOptions["existsFn"];
  whichFn?: CdpBrowserLoginOptions["whichFn"];
  platform?: NodeJS.Platform;
}

function makeLogin(overrides: MakeOptionsOverrides = {}): CdpBrowserLogin {
  return new CdpBrowserLogin({
    logger: silentLogger(),
    userDataDir: "/tmp/akiflow-test-profile",
    port: overrides.port ?? 9999,
    chromePath: overrides.chromePath,
    loginTimeoutMs: overrides.loginTimeoutMs ?? 1_000,
    discoveryTimeoutMs: overrides.discoveryTimeoutMs ?? 200,
    storagePollIntervalMs: overrides.storagePollIntervalMs,
    spawnFn: overrides.spawnFn,
    fetchFn: overrides.fetchFn,
    createWebSocketFn: overrides.createWebSocketFn,
    existsFn: overrides.existsFn,
    whichFn: overrides.whichFn,
    platform: overrides.platform,
  });
}

/**
 * A fetchFn that answers both discovery endpoints `login()` polls: the
 * browser-level `/json/version` (Browser identity + port-squat check) and
 * the page-level `/json/list` (the actual target `waitForLogin()` attaches
 * to, since the browser-level socket can't receive Network.* events).
 */
function makeDiscoveryFetchFn(port: number, browserId = "Chrome/122.0.6261.94") {
  return mock(async (url: string): Promise<CdpFetchResponse> => {
    if (url.endsWith("/json/list")) {
      return {
        ok: true,
        json: async () => [{ type: "page", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/p1` }],
      };
    }
    return {
      ok: true,
      json: async () => ({ Browser: browserId, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/x` }),
    };
  });
}

function fakeJwt(exp: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "none" }), "utf-8").toString("base64url");
  const payload = Buffer.from(JSON.stringify({ aud: "10", exp }), "utf-8").toString("base64url");
  return `${header}.${payload}.sig`;
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

async function waitForSent(ws: FakeWebSocket, method: string): Promise<{ id: number; method: string }> {
  for (let i = 0; i < 100; i++) {
    for (let j = ws.sent.length - 1; j >= 0; j--) {
      const cmd = ws.sentCommand(j);
      if (cmd.method === method) return cmd;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`${method} was never sent`);
}

// --- findChromePath -------------------------------------------------------

describe("findChromePath", () => {
  test("returns Chrome path on darwin when Chrome binary exists", () => {
    // Given: macOS with Google Chrome installed
    const existsFn = mock((p: string) => p === "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    const login = makeLogin({ platform: "darwin", existsFn });

    // When: detecting the Chrome path
    const result = login.findChromePath();

    // Then: returns the canonical Chrome binary path
    expect(result).toBe("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
  });

  test("falls through to Arc when Chrome is missing on darwin", () => {
    // Given: only Arc installed on macOS
    const existsFn = mock((p: string) => p === "/Applications/Arc.app/Contents/MacOS/Arc");
    const login = makeLogin({ platform: "darwin", existsFn });

    // When: detecting
    const result = login.findChromePath();

    // Then: Arc is returned
    expect(result).toBe("/Applications/Arc.app/Contents/MacOS/Arc");
  });

  test("returns null on darwin when no candidate exists", () => {
    // Given: no Chromium-family browser installed
    const existsFn = mock(() => false);
    const login = makeLogin({ platform: "darwin", existsFn });

    // When/Then
    expect(login.findChromePath()).toBeNull();
  });

  test("returns google-chrome path on linux when which resolves it", () => {
    // Given: linux with google-chrome on PATH
    const whichFn = mock((cmd: string) => (cmd === "google-chrome" ? "/usr/bin/google-chrome" : null));
    const login = makeLogin({ platform: "linux", whichFn });

    // When/Then
    expect(login.findChromePath()).toBe("/usr/bin/google-chrome");
  });

  test("returns null on linux when no chromium-family binary is on PATH", () => {
    // Given: nothing resolves
    const whichFn = mock(() => null);
    const login = makeLogin({ platform: "linux", whichFn });

    // When/Then
    expect(login.findChromePath()).toBeNull();
  });

  test("returns null on unsupported platforms (e.g. win32)", () => {
    // Given: win32 platform — not yet supported
    const login = makeLogin({ platform: "win32" });

    // When/Then
    expect(login.findChromePath()).toBeNull();
  });
});

// --- launchChrome ---------------------------------------------------------

describe("launchChrome", () => {
  test("spawns Chrome with remote debugging port and required CDP flags", () => {
    // Given: a custom port and user data dir
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const spawnFn = mock((cmd: string, args: readonly string[]) => {
      calls.push({ cmd, args });
      return new FakeChildProcess();
    });
    const login = new CdpBrowserLogin({
      logger: silentLogger(),
      userDataDir: "/tmp/profile-x",
      port: 9333,
      loginTimeoutMs: 1000,
      discoveryTimeoutMs: 200,
      spawnFn,
    });

    // When: launching Chrome
    login.launchChrome("/path/to/chrome", "https://web.akiflow.com/auth/login");

    // Then: spawn was called with the expected command and CDP-required flags
    expect(calls).toHaveLength(1);
    expect(calls[0].cmd).toBe("/path/to/chrome");
    expect(calls[0].args).toEqual([
      "--remote-debugging-port=9333",
      "--user-data-dir=/tmp/profile-x",
      "--remote-allow-origins=*",
      "--no-first-run",
      "--no-default-browser-check",
      "https://web.akiflow.com/auth/login",
    ]);
  });
});

// --- getWebSocketUrl ------------------------------------------------------

describe("getWebSocketUrl", () => {
  test("returns webSocketDebuggerUrl from /json/version once Chrome responds", async () => {
    // Given: fetch that succeeds on first call
    const fetchFn = mock(
      async (_url: string): Promise<CdpFetchResponse> => ({
        ok: true,
        json: async () => ({ webSocketDebuggerUrl: "ws://127.0.0.1:9999/devtools/browser/abc" }),
      }),
    );
    const login = makeLogin({ fetchFn });

    // When
    const ws = await login.getWebSocketUrl();

    // Then
    expect(ws).toBe("ws://127.0.0.1:9999/devtools/browser/abc");
  });

  test("throws BrowserDataError when discovery exceeds the configured timeout", async () => {
    // Given: fetch always fails (Chrome never up)
    const fetchFn = mock(async (): Promise<CdpFetchResponse> => {
      throw new Error("ECONNREFUSED");
    });
    const login = makeLogin({ fetchFn, discoveryTimeoutMs: 150 });

    // When/Then
    await expect(login.getWebSocketUrl()).rejects.toBeInstanceOf(BrowserDataError);
  });

  // Security (SECURITY-AUDIT-REPORT S-13): port-squat defense.
  describe("port-squat defense", () => {
    test("rejects /json/version responses whose Browser identity is not Chromium-family", async () => {
      // Given: an attacker-controlled endpoint pretending to be Chrome
      const fetchFn = mock(
        async (): Promise<CdpFetchResponse> => ({
          ok: true,
          json: async () => ({
            Browser: "EvilServer/1.0",
            webSocketDebuggerUrl: "ws://127.0.0.1:9999/fake",
          }),
        }),
      );
      const login = makeLogin({ fetchFn, discoveryTimeoutMs: 500 });

      // When / Then: throws instead of connecting to attacker
      await expect(login.getWebSocketUrl()).rejects.toThrow(/unexpected Browser identity/);
    });

    test("accepts legitimate Chromium-family Browser identities", async () => {
      // Given: realistic Chrome /json/version response
      const fetchFn = mock(
        async (): Promise<CdpFetchResponse> => ({
          ok: true,
          json: async () => ({
            Browser: "Chrome/122.0.6261.94",
            webSocketDebuggerUrl: "ws://127.0.0.1:9999/devtools/browser/abc",
          }),
        }),
      );
      const login = makeLogin({ fetchFn });

      // When / Then
      const ws = await login.getWebSocketUrl();
      expect(ws).toBe("ws://127.0.0.1:9999/devtools/browser/abc");
    });

    test("rejects webSocketDebuggerUrl that points off-host or off-port", async () => {
      // Given: Chrome-looking endpoint that redirects WS to attacker.example.com
      const fetchFn = mock(
        async (): Promise<CdpFetchResponse> => ({
          ok: true,
          json: async () => ({
            Browser: "Chrome/122.0.6261.94",
            webSocketDebuggerUrl: "ws://attacker.example.com:9999/devtools/browser/abc",
          }),
        }),
      );
      const login = makeLogin({ fetchFn, discoveryTimeoutMs: 500 });

      // When / Then
      await expect(login.getWebSocketUrl()).rejects.toThrow(/not ws:\/\/127\.0\.0\.1:9999/);
    });

    test("rejects webSocketDebuggerUrl on a different port than we launched", async () => {
      // Given: port mismatch (e.g. Chrome reports a different port → squatter)
      const fetchFn = mock(
        async (): Promise<CdpFetchResponse> => ({
          ok: true,
          json: async () => ({
            Browser: "Chrome/122.0.6261.94",
            webSocketDebuggerUrl: "ws://127.0.0.1:1234/devtools/browser/abc",
          }),
        }),
      );
      const login = makeLogin({ port: 9999, fetchFn, discoveryTimeoutMs: 500 });

      // When / Then
      await expect(login.getWebSocketUrl()).rejects.toThrow(/not ws:\/\/127\.0\.0\.1:9999/);
    });
  });
});

// --- getPageDebuggerUrl ----------------------------------------------------

describe("getPageDebuggerUrl", () => {
  test("returns the page target's webSocketDebuggerUrl from /json/list", async () => {
    // Given: /json/list reports one page target alongside non-page targets
    const fetchFn = mock(
      async (): Promise<CdpFetchResponse> => ({
        ok: true,
        json: async () => [
          { type: "background_page", webSocketDebuggerUrl: "ws://127.0.0.1:9999/devtools/page/ext" },
          { type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:9999/devtools/page/abc" },
        ],
      }),
    );
    const login = makeLogin({ fetchFn });

    // When
    const ws = await login.getPageDebuggerUrl();

    // Then: only the "page" target is picked, not the extension target
    expect(ws).toBe("ws://127.0.0.1:9999/devtools/page/abc");
  });

  test("prefers the akiflow page over other page targets", async () => {
    // Given: a restored blank tab listed before the Akiflow tab
    const fetchFn = mock(
      async (): Promise<CdpFetchResponse> => ({
        ok: true,
        json: async () => [
          { type: "page", url: "chrome://newtab/", webSocketDebuggerUrl: "ws://127.0.0.1:9999/devtools/page/blank" },
          {
            type: "page",
            url: "https://web.akiflow.com/#/planner/today",
            webSocketDebuggerUrl: "ws://127.0.0.1:9999/devtools/page/aki",
          },
        ],
      }),
    );
    const login = makeLogin({ fetchFn });

    // When
    const ws = await login.getPageDebuggerUrl();

    // Then
    expect(ws).toBe("ws://127.0.0.1:9999/devtools/page/aki");
  });

  test("does not treat a look-alike host as the akiflow page", async () => {
    // Given: look-alike tabs listed before the real Akiflow tab
    const fetchFn = mock(
      async (): Promise<CdpFetchResponse> => ({
        ok: true,
        json: async () => [
          {
            type: "page",
            url: "https://akiflow.com.evil.net/login",
            webSocketDebuggerUrl: "ws://127.0.0.1:9999/devtools/page/evil1",
          },
          {
            type: "page",
            url: "https://evilakiflow.com/",
            webSocketDebuggerUrl: "ws://127.0.0.1:9999/devtools/page/evil2",
          },
          {
            type: "page",
            url: "https://web.akiflow.com/auth/login",
            webSocketDebuggerUrl: "ws://127.0.0.1:9999/devtools/page/aki",
          },
        ],
      }),
    );
    const login = makeLogin({ fetchFn });

    // When
    const ws = await login.getPageDebuggerUrl();

    // Then
    expect(ws).toBe("ws://127.0.0.1:9999/devtools/page/aki");
  });

  test("throws BrowserDataError when discovery exceeds the configured timeout", async () => {
    // Given: /json/list never lists a page target (e.g. Chrome still starting)
    const fetchFn = mock(
      async (): Promise<CdpFetchResponse> => ({
        ok: true,
        json: async () => [],
      }),
    );
    const login = makeLogin({ fetchFn, discoveryTimeoutMs: 150 });

    // When/Then
    await expect(login.getPageDebuggerUrl()).rejects.toBeInstanceOf(BrowserDataError);
  });

  // Security (SECURITY-AUDIT-REPORT S-13): port-squat defense, same as getWebSocketUrl.
  test("rejects a page webSocketDebuggerUrl that points off-host or off-port", async () => {
    // Given: a page target whose ws URL points off-box
    const fetchFn = mock(
      async (): Promise<CdpFetchResponse> => ({
        ok: true,
        json: async () => [{ type: "page", webSocketDebuggerUrl: "ws://attacker.example.com:9999/devtools/page/abc" }],
      }),
    );
    const login = makeLogin({ fetchFn, discoveryTimeoutMs: 500 });

    // When / Then
    await expect(login.getPageDebuggerUrl()).rejects.toThrow(/not ws:\/\/127\.0\.0\.1:9999/);
  });
});

// --- waitForLogin ---------------------------------------------------------

describe("waitForLogin", () => {
  test("captures token after Network.responseReceived → loadingFinished → getResponseBody", async () => {
    // Given: a fake WebSocket and the wait promise
    const ws = new FakeWebSocket();
    const login = makeLogin();
    const promise = login.waitForLogin(ws);

    // When: simulate full CDP handshake
    ws.emit("open");
    // Two enable commands should be queued on open
    expect(ws.sentCommand(0).method).toBe("Network.enable");
    expect(ws.sentCommand(1).method).toBe("Page.enable");

    ws.emitMessage({
      method: "Network.responseReceived",
      params: {
        requestId: "req-42",
        response: { url: "https://api.akiflow.com/oauth/refreshToken" },
      },
    });
    ws.emitMessage({
      method: "Network.loadingFinished",
      params: { requestId: "req-42" },
    });

    // The implementation should now have sent Network.getResponseBody
    const lastSent = ws.sentCommand(ws.sent.length - 1);
    expect(lastSent.method).toBe("Network.getResponseBody");

    // Reply to that command with a token body
    ws.emitMessage({
      id: lastSent.id,
      result: {
        body: JSON.stringify({
          access_token: "ACCESS_TOKEN_VALUE",
          refresh_token: "REFRESH_TOKEN_VALUE",
          expires_in: 3600,
        }),
        base64Encoded: false,
      },
    });

    // Then
    const token = await promise;
    expect(token.accessToken).toBe("ACCESS_TOKEN_VALUE");
    expect(token.refreshToken).toBe("REFRESH_TOKEN_VALUE");
    expect(token.expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });

  test("captures token from a URL that matches no known pattern, via JSON mimeType fallback", async () => {
    // Given: a response on an endpoint the hardcoded URL patterns don't cover
    // (e.g. a first-time login exchange hitting a path we haven't seen yet)
    const ws = new FakeWebSocket();
    const login = makeLogin();
    const promise = login.waitForLogin(ws);

    ws.emit("open");
    ws.emitMessage({
      method: "Network.responseReceived",
      params: {
        requestId: "req-99",
        response: { url: "https://auth.akiflow.com/oauth/authorize/exchange", mimeType: "application/json" },
      },
    });
    ws.emitMessage({
      method: "Network.loadingFinished",
      params: { requestId: "req-99" },
    });

    const lastSent = ws.sentCommand(ws.sent.length - 1);
    expect(lastSent.method).toBe("Network.getResponseBody");
    ws.emitMessage({
      id: lastSent.id,
      result: {
        body: JSON.stringify({ access_token: "FALLBACK_TOKEN" }),
        base64Encoded: false,
      },
    });

    const token = await promise;
    expect(token.accessToken).toBe("FALLBACK_TOKEN");
  });

  test("ignores non-JSON responses on unrecognized URLs (e.g. static assets)", async () => {
    // Given: a JS bundle response — should never trigger a getResponseBody call
    const ws = new FakeWebSocket();
    const login = makeLogin({ loginTimeoutMs: 50 });
    const promise = login.waitForLogin(ws);

    ws.emit("open");
    ws.emitMessage({
      method: "Network.responseReceived",
      params: {
        requestId: "req-js",
        response: { url: "https://web.akiflow.com/assets/app.js", mimeType: "application/javascript" },
      },
    });
    ws.emitMessage({
      method: "Network.loadingFinished",
      params: { requestId: "req-js" },
    });

    // No getResponseBody should have been sent for the untracked request —
    // only the two Network.enable/Page.enable commands from "open".
    expect(ws.sent).toHaveLength(2);

    await expect(promise).rejects.toBeInstanceOf(BrowserDataError);
  });

  test("reads the token from the web app's IndexedDB via Runtime.evaluate", async () => {
    // Given: a session restored from the profile, so no token request hits the network
    const ws = new FakeWebSocket();
    const login = makeLogin({ storagePollIntervalMs: 10 });
    const promise = login.waitForLogin(ws);
    const exp = nowSec() + 1800;

    // When: the storage poll fires and the page returns the account record
    ws.emit("open");
    const cmd = await waitForSent(ws, "Runtime.evaluate");
    ws.emitMessage({
      id: cmd.id,
      result: { result: { type: "object", value: [{ access_token: fakeJwt(exp), refresh_token: "def50200RT" }] } },
    });

    // Then
    const token = await promise;
    expect(token.accessToken).toBe(fakeJwt(exp));
    expect(token.refreshToken).toBe("def50200RT");
    expect(token.expiresAt).toBe(exp);
  });

  test("keeps polling while the page has no stored account (login not finished)", async () => {
    // Given
    const ws = new FakeWebSocket();
    const login = makeLogin({ storagePollIntervalMs: 10 });
    const promise = login.waitForLogin(ws);
    const exp = nowSec() + 1800;

    // When: the first poll finds nothing (still on /auth/login), the next one finds the account
    ws.emit("open");
    const first = await waitForSent(ws, "Runtime.evaluate");
    ws.emitMessage({ id: first.id, result: { result: { type: "object", subtype: "null", value: null } } });
    let second = first;
    while (second.id === first.id) {
      await new Promise((r) => setTimeout(r, 5));
      second = await waitForSent(ws, "Runtime.evaluate");
    }
    ws.emitMessage({ id: second.id, result: { result: { type: "object", value: [{ access_token: fakeJwt(exp) }] } } });

    // Then
    const token = await promise;
    expect(token.expiresAt).toBe(exp);
  });

  test("rejects with BrowserDataError when WebSocket closes before token captured", async () => {
    // Given
    const ws = new FakeWebSocket();
    const login = makeLogin();
    const promise = login.waitForLogin(ws);

    // When
    ws.emit("close", { code: 1006 });

    // Then
    await expect(promise).rejects.toBeInstanceOf(BrowserDataError);
  });

  test("rejects with BrowserDataError when WebSocket emits error", async () => {
    // Given
    const ws = new FakeWebSocket();
    const login = makeLogin();
    const promise = login.waitForLogin(ws);

    // When
    ws.emit("error", { message: "boom" });

    // Then
    await expect(promise).rejects.toBeInstanceOf(BrowserDataError);
  });

  test("rejects with BrowserDataError after loginTimeoutMs elapses with no token", async () => {
    // Given: a very short login timeout
    const ws = new FakeWebSocket();
    const login = makeLogin({ loginTimeoutMs: 50 });

    // When
    const promise = login.waitForLogin(ws);

    // Then
    await expect(promise).rejects.toBeInstanceOf(BrowserDataError);
  });
});

// --- login (top-level orchestrator) --------------------------------------

describe("login", () => {
  test("returns null when Chrome cannot be located", async () => {
    // Given: linux platform with nothing on PATH
    const login = makeLogin({ platform: "linux", whichFn: () => null });

    // When
    const result = await login.login();

    // Then
    expect(result).toBeNull();
  });

  test("orchestrates spawn → ws discovery → token capture and cleans up", async () => {
    // Given: a controlled spawn, fetch, and websocket trio
    const child = new FakeChildProcess();
    const ws = new FakeWebSocket();
    const spawnFn = mock(() => child);
    const fetchFn = makeDiscoveryFetchFn(9999);
    const createWebSocketFn = mock(() => ws);

    const login = new CdpBrowserLogin({
      logger: silentLogger(),
      userDataDir: "/tmp/profile",
      port: 9999,
      loginTimeoutMs: 1_000,
      discoveryTimeoutMs: 200,
      chromePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      platform: "darwin",
      spawnFn,
      fetchFn,
      createWebSocketFn,
    });

    // When: kick off the login and feed the handshake after the discovery
    // promise chain has drained (fetch → json → createWebSocketFn → addEventListener)
    const promise = login.login();
    await new Promise((r) => setTimeout(r, 20));
    ws.emit("open");
    ws.emitMessage({
      method: "Network.responseReceived",
      params: { requestId: "r1", response: { url: "https://api.akiflow.com/user/me" } },
    });
    ws.emitMessage({ method: "Network.loadingFinished", params: { requestId: "r1" } });
    const cmd = ws.sentCommand(ws.sent.length - 1);
    ws.emitMessage({
      id: cmd.id,
      result: { body: JSON.stringify({ access_token: "AT" }), base64Encoded: false },
    });

    // Then: token is returned and resources are cleaned up
    const token = await promise;
    expect(token).not.toBeNull();
    expect(token?.accessToken).toBe("AT");
    expect(token?.browser).toBe("Chrome");
    expect(ws.closed).toBe(true);
    expect(child.killed).toBe(true);
    expect(child.killSignal).toBe("SIGTERM");
  });

  test("reattaches to the page when the socket drops while Chrome is still running", async () => {
    // Given: the first page socket closes with 1006, the second one yields the token
    const child = new FakeChildProcess();
    const sockets = [new FakeWebSocket(), new FakeWebSocket()];
    let created = 0;
    const createWebSocketFn = mock(() => sockets[created++]);
    const login = new CdpBrowserLogin({
      logger: silentLogger(),
      userDataDir: "/tmp/akiflow-test-profile",
      port: 9999,
      chromePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      loginTimeoutMs: 1_000,
      discoveryTimeoutMs: 200,
      storagePollIntervalMs: 10,
      spawnFn: mock(() => child),
      fetchFn: makeDiscoveryFetchFn(9999),
      createWebSocketFn,
    });
    const exp = nowSec() + 1800;

    // When
    const promise = login.login();
    await new Promise((r) => setTimeout(r, 20));
    sockets[0].emit("open");
    sockets[0].emit("close", { code: 1006 });
    await new Promise((r) => setTimeout(r, 600));
    sockets[1].emit("open");
    const cmd = await waitForSent(sockets[1], "Runtime.evaluate");
    sockets[1].emitMessage({ id: cmd.id, result: { result: { value: [{ access_token: fakeJwt(exp) }] } } });

    // Then
    const token = await promise;
    expect(createWebSocketFn).toHaveBeenCalledTimes(2);
    expect(token?.expiresAt).toBe(exp);
    expect(child.killed).toBe(true);
  });

  test("gives up after repeated socket drops instead of reattaching forever", async () => {
    // Given: every page socket closes immediately after opening
    const child = new FakeChildProcess();
    const createWebSocketFn = mock(() => {
      const ws = new FakeWebSocket();
      setTimeout(() => ws.emit("close", { code: 1006 }), 1);
      return ws;
    });
    const login = new CdpBrowserLogin({
      logger: silentLogger(),
      userDataDir: "/tmp/akiflow-test-profile",
      port: 9999,
      chromePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      loginTimeoutMs: 10_000,
      discoveryTimeoutMs: 200,
      spawnFn: mock(() => child),
      fetchFn: makeDiscoveryFetchFn(9999),
      createWebSocketFn,
    });

    // When/Then: one initial attach plus 5 reattaches, then the close error surfaces
    await expect(login.login()).rejects.toThrow(/closed before token captured/);
    expect(createWebSocketFn).toHaveBeenCalledTimes(6);
    expect(child.killed).toBe(true);
  }, 10_000);

  // Security (SECURITY-AUDIT-REPORT S-13): validateTokenFn hook for
  // defeating an attacker that injected a bogus token through a port squat.
  test("throws and cleans up when validateTokenFn rejects the captured token", async () => {
    const child = new FakeChildProcess();
    const ws = new FakeWebSocket();
    const spawnFn = mock(() => child);
    const fetchFn = makeDiscoveryFetchFn(9999);
    const createWebSocketFn = mock(() => ws);
    const validateTokenFn = mock(async () => false); // reject

    const login = new CdpBrowserLogin({
      logger: silentLogger(),
      userDataDir: "/tmp/akiflow-test-profile",
      port: 9999,
      chromePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      loginTimeoutMs: 1_000,
      discoveryTimeoutMs: 200,
      spawnFn,
      fetchFn,
      createWebSocketFn,
      validateTokenFn,
    });

    const promise = login.login();
    await new Promise((r) => setTimeout(r, 20));
    ws.emit("open");
    ws.emitMessage({
      method: "Network.responseReceived",
      params: { requestId: "r1", response: { url: "https://api.akiflow.com/user/me" } },
    });
    ws.emitMessage({ method: "Network.loadingFinished", params: { requestId: "r1" } });
    const cmd = ws.sentCommand(ws.sent.length - 1);
    ws.emitMessage({
      id: cmd.id,
      result: { body: JSON.stringify({ access_token: "attacker-injected" }), base64Encoded: false },
    });

    await expect(promise).rejects.toThrow(/failed validation/);
    expect(validateTokenFn).toHaveBeenCalledTimes(1);
    // Cleanup still happens in the finally block
    expect(ws.closed).toBe(true);
    expect(child.killed).toBe(true);
  });

  test("accepts token when validateTokenFn returns true", async () => {
    const child = new FakeChildProcess();
    const ws = new FakeWebSocket();
    const validateTokenFn = mock(async () => true);
    const login = new CdpBrowserLogin({
      logger: silentLogger(),
      userDataDir: "/tmp/akiflow-test-profile",
      port: 9999,
      chromePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      loginTimeoutMs: 1_000,
      discoveryTimeoutMs: 200,
      spawnFn: mock(() => child),
      fetchFn: makeDiscoveryFetchFn(9999),
      createWebSocketFn: mock(() => ws),
      validateTokenFn,
    });

    const promise = login.login();
    await new Promise((r) => setTimeout(r, 20));
    ws.emit("open");
    ws.emitMessage({
      method: "Network.responseReceived",
      params: { requestId: "r1", response: { url: "https://api.akiflow.com/user/me" } },
    });
    ws.emitMessage({ method: "Network.loadingFinished", params: { requestId: "r1" } });
    const cmd = ws.sentCommand(ws.sent.length - 1);
    ws.emitMessage({
      id: cmd.id,
      result: { body: JSON.stringify({ access_token: "valid-token" }), base64Encoded: false },
    });

    const token = await promise;
    expect(token?.accessToken).toBe("valid-token");
    expect(validateTokenFn).toHaveBeenCalledTimes(1);
  });
});

// --- parseTokenBody (pure) ------------------------------------------------

describe("parseTokenBody", () => {
  test("parses snake_case JSON with access_token, refresh_token, expires_in", () => {
    // Given
    const body = JSON.stringify({
      access_token: "AT",
      refresh_token: "RT",
      expires_in: 7200,
    });

    // When
    const token = parseTokenBody(body, false);

    // Then
    expect(token).not.toBeNull();
    expect(token?.accessToken).toBe("AT");
    expect(token?.refreshToken).toBe("RT");
    expect(token?.expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });

  test("decodes base64-encoded payloads before parsing", () => {
    // Given: a base64-encoded JSON payload (CDP returns binary bodies this way)
    const json = JSON.stringify({ accessToken: "AT2" });
    const encoded = Buffer.from(json, "utf-8").toString("base64");

    // When
    const token = parseTokenBody(encoded, true);

    // Then
    expect(token?.accessToken).toBe("AT2");
  });

  test("returns null when body is not valid JSON", () => {
    // Given
    const body = "this is not json";

    // When/Then
    expect(parseTokenBody(body, false)).toBeNull();
  });

  test("derives expiresAt from JWT exp claim when expires_in is absent", () => {
    // Given: a synthetic JWT whose payload exposes exp
    const exp = Math.floor(Date.now() / 1000) + 1800;
    const header = Buffer.from(JSON.stringify({ alg: "none" }), "utf-8").toString("base64url");
    const payload = Buffer.from(JSON.stringify({ exp }), "utf-8").toString("base64url");
    const jwt = `${header}.${payload}.sig`;
    const body = JSON.stringify({ access_token: jwt });

    // When
    const token = parseTokenBody(body, false);

    // Then
    expect(token?.expiresAt).toBe(exp);
  });
});

// --- pickStoredAccountToken (pure) ----------------------------------------

describe("pickStoredAccountToken", () => {
  test("returns null for a non-array value (no akiflow_system database yet)", () => {
    expect(pickStoredAccountToken(null)).toBeNull();
    expect(pickStoredAccountToken({ access_token: fakeJwt(nowSec() + 60) })).toBeNull();
  });

  test("skips expired and non-JWT access tokens", () => {
    // Given
    const rows = [{ access_token: fakeJwt(nowSec() - 60) }, { access_token: "not-a-jwt" }];

    // When/Then
    expect(pickStoredAccountToken(rows)).toBeNull();
  });

  test("picks the latest-expiring account when several are stored", () => {
    // Given
    const soon = nowSec() + 300;
    const later = nowSec() + 1800;
    const rows = [
      { access_token: fakeJwt(soon), refresh_token: "RT-soon" },
      { access_token: fakeJwt(later), refresh_token: "RT-later" },
    ];

    // When
    const token = pickStoredAccountToken(rows);

    // Then
    expect(token?.refreshToken).toBe("RT-later");
    expect(token?.expiresAt).toBe(later);
  });

  test("floors a fractional exp claim", () => {
    // Given: Akiflow issues exp with a fractional part
    const exp = nowSec() + 1800.28;

    // When/Then
    expect(pickStoredAccountToken([{ access_token: fakeJwt(exp) }])?.expiresAt).toBe(Math.floor(exp));
  });
});
