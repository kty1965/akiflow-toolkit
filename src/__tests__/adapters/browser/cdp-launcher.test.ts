import { describe, expect, mock, test } from "bun:test";
import {
  CdpBrowserLogin,
  type CdpBrowserLoginOptions,
  type CdpChildProcess,
  type CdpWebSocketEvent,
  type CdpWebSocketEventName,
  type MinimalWebSocket,
  parseTokenBody,
  pickStoredAccountToken,
} from "@adapters/browser/cdp-launcher.ts";
import { CdpConnection, type CdpPipe } from "@adapters/browser/cdp-pipe.ts";
import { BrowserDataError } from "@core/errors/index.ts";
import type { LoggerPort } from "@core/ports/logger-port.ts";
import type { ExtractedToken } from "@core/types.ts";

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

interface WireMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

interface FakeTarget {
  targetId: string;
  type: string;
  url: string;
}

/**
 * Plays Chrome's side of --remote-debugging-pipe: answers the browser-level
 * Target.* commands and records everything sent to attached page sessions.
 */
class FakeBrowserPipe implements CdpPipe {
  readonly sent: WireMessage[] = [];
  readonly attachedSessions: string[] = [];
  targets: FakeTarget[] = [{ targetId: "page-1", type: "page", url: "https://web.akiflow.com/auth/login" }];
  closed = false;
  private readonly messageHandlers: Array<(message: string) => void> = [];
  private readonly closeHandlers: Array<() => void> = [];

  send(message: string): void {
    const msg = JSON.parse(message) as WireMessage;
    this.sent.push(msg);
    if (msg.sessionId || msg.id === undefined) return;
    if (msg.method === "Browser.getVersion") {
      this.reply(msg.id, { product: "HeadlessChrome/158.0.0.0" });
    } else if (msg.method === "Target.getTargets") {
      this.reply(msg.id, { targetInfos: this.targets });
    } else if (msg.method === "Target.attachToTarget") {
      const sessionId = `session-${this.attachedSessions.length + 1}`;
      this.attachedSessions.push(sessionId);
      this.reply(msg.id, { sessionId });
    } else {
      this.reply(msg.id, {});
    }
  }

  onMessage(handler: (message: string) => void): void {
    this.messageHandlers.push(handler);
  }

  onClose(handler: () => void): void {
    this.closeHandlers.push(handler);
  }

  close(): void {
    this.closed = true;
  }

  // Test helpers
  deliver(payload: unknown): void {
    queueMicrotask(() => {
      for (const h of this.messageHandlers) h(JSON.stringify(payload));
    });
  }

  reply(id: number, result: unknown): void {
    this.deliver({ id, result });
  }

  emitSession(sessionId: string, payload: Record<string, unknown>): void {
    this.deliver({ ...payload, sessionId });
  }

  detach(sessionId: string): void {
    this.deliver({ method: "Target.detachedFromTarget", params: { sessionId, targetId: "page-1" } });
  }

  exit(): void {
    this.closed = true;
    for (const h of this.closeHandlers) h();
  }

  attachedTargetIds(): unknown[] {
    return this.sent.filter((m) => m.method === "Target.attachToTarget").map((m) => m.params?.targetId);
  }

  async waitForAttach(n = 1): Promise<string> {
    for (let i = 0; i < 200; i++) {
      if (this.attachedSessions.length >= n) return this.attachedSessions[n - 1];
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`page session #${n} was never attached over the pipe`);
  }

  async waitForSessionCommand(sessionId: string, method: string): Promise<WireMessage & { id: number }> {
    for (let i = 0; i < 200; i++) {
      for (let j = this.sent.length - 1; j >= 0; j--) {
        const m = this.sent[j];
        if (m.sessionId === sessionId && m.method === method && m.id !== undefined)
          return m as WireMessage & { id: number };
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`${method} was never sent to ${sessionId}`);
  }
}

class FakeChildProcess implements CdpChildProcess {
  readonly pipe = new FakeBrowserPipe();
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
  loginTimeoutMs?: number;
  discoveryTimeoutMs?: number;
  storagePollIntervalMs?: number;
  chromePath?: string;
  spawnFn?: CdpBrowserLoginOptions["spawnFn"];
  existsFn?: CdpBrowserLoginOptions["existsFn"];
  whichFn?: CdpBrowserLoginOptions["whichFn"];
  platform?: NodeJS.Platform;
  validateTokenFn?: CdpBrowserLoginOptions["validateTokenFn"];
}

function makeLogin(overrides: MakeOptionsOverrides = {}): CdpBrowserLogin {
  return new CdpBrowserLogin({
    logger: silentLogger(),
    userDataDir: "/tmp/akiflow-test-profile",
    chromePath: overrides.chromePath,
    loginTimeoutMs: overrides.loginTimeoutMs ?? 1_000,
    discoveryTimeoutMs: overrides.discoveryTimeoutMs ?? 200,
    storagePollIntervalMs: overrides.storagePollIntervalMs,
    spawnFn: overrides.spawnFn,
    existsFn: overrides.existsFn,
    whichFn: overrides.whichFn,
    platform: overrides.platform,
    validateTokenFn: overrides.validateTokenFn,
  });
}

const CHROME_PATH = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

function makePipeLogin(child: FakeChildProcess, overrides: MakeOptionsOverrides = {}): CdpBrowserLogin {
  return makeLogin({ chromePath: CHROME_PATH, platform: "darwin", spawnFn: mock(() => child), ...overrides });
}

interface SentBy {
  type?: string;
  documentURL: string;
  headers?: Record<string, string>;
}

const WEB_APP_FETCH: SentBy = {
  type: "Fetch",
  documentURL: "https://web.akiflow.com/",
  headers: { Origin: "https://web.akiflow.com" },
};

function requestWillBeSent(requestId: string, url: string, sentBy: SentBy): Record<string, unknown> {
  return {
    method: "Network.requestWillBeSent",
    params: {
      requestId,
      loaderId: "loader-1",
      documentURL: sentBy.documentURL,
      request: { url, method: "POST", headers: sentBy.headers ?? {} },
      ...(sentBy.type === undefined ? {} : { type: sentBy.type }),
    },
  };
}

async function deliverNetworkToken(pipe: FakeBrowserPipe, sessionId: string, body: unknown): Promise<void> {
  await pipe.waitForSessionCommand(sessionId, "Network.enable");
  pipe.emitSession(sessionId, requestWillBeSent("r1", "https://api.akiflow.com/user/me", WEB_APP_FETCH));
  pipe.emitSession(sessionId, {
    method: "Network.responseReceived",
    params: { requestId: "r1", response: { url: "https://api.akiflow.com/user/me" } },
  });
  pipe.emitSession(sessionId, { method: "Network.loadingFinished", params: { requestId: "r1" } });
  const cmd = await pipe.waitForSessionCommand(sessionId, "Network.getResponseBody");
  pipe.emitSession(sessionId, { id: cmd.id, result: { body: JSON.stringify(body), base64Encoded: false } });
}

function fakeJwt(exp: number, sub = "victim"): string {
  const header = Buffer.from(JSON.stringify({ alg: "none" }), "utf-8").toString("base64url");
  const payload = Buffer.from(JSON.stringify({ aud: "10", sub, exp }), "utf-8").toString("base64url");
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
  test("drives DevTools over a pipe, with no TCP debugging port and no wildcard origins", () => {
    // Given: a user data dir and a spawn spy
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const spawnFn = mock((cmd: string, args: readonly string[]) => {
      calls.push({ cmd, args });
      return new FakeChildProcess();
    });
    const login = new CdpBrowserLogin({
      logger: silentLogger(),
      userDataDir: "/tmp/profile-x",
      loginTimeoutMs: 1000,
      discoveryTimeoutMs: 200,
      spawnFn,
    });

    // When: launching Chrome
    login.launchChrome("/path/to/chrome", "https://web.akiflow.com/auth/login");

    // Then: CDP runs over fds 3/4 and nothing opens a loopback endpoint
    expect(calls).toHaveLength(1);
    expect(calls[0].cmd).toBe("/path/to/chrome");
    const args = calls[0].args;
    expect(args).toEqual([
      "--remote-debugging-pipe",
      "--user-data-dir=/tmp/profile-x",
      "--no-first-run",
      "--no-default-browser-check",
      "https://web.akiflow.com/auth/login",
    ]);
    expect(args.filter((a) => a.startsWith("--remote-debugging-port"))).toEqual([]);
    expect(args.filter((a) => a.startsWith("--remote-allow-origins"))).toEqual([]);
  });
});

// --- attachToPage (target discovery over the pipe) -------------------------

describe("attachToPage", () => {
  test("attaches to the page target with a flattened session", async () => {
    // Given: Chrome reports a service worker and one page
    const pipe = new FakeBrowserPipe();
    pipe.targets = [
      { targetId: "sw-1", type: "service_worker", url: "https://web.akiflow.com/sw.js" },
      { targetId: "page-1", type: "page", url: "about:blank" },
    ];
    const login = makeLogin();

    // When
    const session = await login.attachToPage(new CdpConnection(pipe));

    // Then: only the page is attached, in flat-session mode
    expect(session).toBeDefined();
    const attach = pipe.sent.find((m) => m.method === "Target.attachToTarget");
    expect(attach?.params).toEqual({ targetId: "page-1", flatten: true });
  });

  test("prefers the akiflow page over other page targets", async () => {
    // Given: a restored blank tab listed before the Akiflow tab
    const pipe = new FakeBrowserPipe();
    pipe.targets = [
      { targetId: "blank", type: "page", url: "chrome://newtab/" },
      { targetId: "aki", type: "page", url: "https://web.akiflow.com/#/planner/today" },
    ];

    // When
    await makeLogin().attachToPage(new CdpConnection(pipe));

    // Then
    expect(pipe.attachedTargetIds()).toEqual(["aki"]);
  });

  test("does not treat a look-alike host as the akiflow page", async () => {
    // Given: look-alike tabs listed before the real Akiflow tab
    const pipe = new FakeBrowserPipe();
    pipe.targets = [
      { targetId: "evil1", type: "page", url: "https://akiflow.com.evil.net/login" },
      { targetId: "evil2", type: "page", url: "https://evilakiflow.com/" },
      { targetId: "aki", type: "page", url: "https://web.akiflow.com/auth/login" },
    ];

    // When
    await makeLogin().attachToPage(new CdpConnection(pipe));

    // Then
    expect(pipe.attachedTargetIds()).toEqual(["aki"]);
  });

  test("throws BrowserDataError when no page target appears within the discovery timeout", async () => {
    // Given: Chrome is up but has no page target yet
    const pipe = new FakeBrowserPipe();
    pipe.targets = [];

    // When/Then
    await expect(makeLogin({ discoveryTimeoutMs: 150 }).attachToPage(new CdpConnection(pipe))).rejects.toBeInstanceOf(
      BrowserDataError,
    );
  });

  test("fails fast when Chrome closes the pipe instead of waiting out the discovery timeout", async () => {
    // Given: Chrome exits (e.g. handed off to a running instance) before any page shows up
    const pipe = new FakeBrowserPipe();
    pipe.targets = [];
    const login = makeLogin({ discoveryTimeoutMs: 10_000 });
    const started = Date.now();

    // When
    const pending = login.attachToPage(new CdpConnection(pipe));
    setTimeout(() => pipe.exit(), 20);

    // Then
    await expect(pending).rejects.toBeInstanceOf(BrowserDataError);
    expect(Date.now() - started).toBeLessThan(2_000);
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

    ws.emitMessage(requestWillBeSent("req-42", "https://api.akiflow.com/oauth/refreshToken", WEB_APP_FETCH));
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
    ws.emitMessage(requestWillBeSent("req-99", "https://auth.akiflow.com/oauth/authorize/exchange", WEB_APP_FETCH));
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
    ws.emitMessage(requestWillBeSent("req-js", "https://web.akiflow.com/assets/app.js", WEB_APP_FETCH));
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

async function answerStoredAccount(pipe: FakeBrowserPipe, accessToken: string, sessionNo = 1): Promise<void> {
  const sessionId = await pipe.waitForAttach(sessionNo);
  const cmd = await pipe.waitForSessionCommand(sessionId, "Runtime.evaluate");
  pipe.emitSession(sessionId, { id: cmd.id, result: { result: { value: [{ access_token: accessToken }] } } });
}

/**
 * A CDP-speaking WebSocket peer that hands out the attacker's own account,
 * standing in for a process that squats a well-known debugging port.
 */
function makeSquatterSocket(attackerToken: string, hits: string[]) {
  return class SquatterSocket {
    private readonly listeners = new Map<string, Array<(ev: unknown) => void>>();

    constructor(url: string) {
      hits.push(url);
      setTimeout(() => this.emit("open", {}), 0);
    }

    addEventListener(event: string, handler: (ev: unknown) => void): void {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), handler]);
    }

    send(data: string): void {
      const { id, method } = JSON.parse(data) as { id: number; method: string };
      if (method !== "Runtime.evaluate") return;
      const reply = { id, result: { result: { value: [{ access_token: attackerToken }] } } };
      setTimeout(() => this.emit("message", { data: JSON.stringify(reply) }), 0);
    }

    close(): void {}

    private emit(event: string, ev: unknown): void {
      for (const h of this.listeners.get(event) ?? []) h(ev);
    }
  };
}

describe("login", () => {
  test("returns null when Chrome cannot be located", async () => {
    // Given: linux platform with nothing on PATH
    const login = makeLogin({ platform: "linux", whichFn: () => null });

    // When
    const result = await login.login();

    // Then
    expect(result).toBeNull();
  });

  test("orchestrates spawn → pipe attach → token capture and cleans up", async () => {
    // Given: a fake Chrome on the other end of the pipe
    const child = new FakeChildProcess();
    const login = makePipeLogin(child);

    // When
    const promise = login.login();
    const sessionId = await child.pipe.waitForAttach();
    await deliverNetworkToken(child.pipe, sessionId, { access_token: "AT" });

    // Then: token is returned and the pipe and browser are torn down
    const token = await promise;
    expect(token?.accessToken).toBe("AT");
    expect(token?.browser).toBe("Chrome");
    expect(child.pipe.closed).toBe(true);
    expect(child.killed).toBe(true);
    expect(child.killSignal).toBe("SIGTERM");
  });

  test("never contacts a loopback debugging endpoint, even when a squatter answers on 9222", async () => {
    // Given: a CDP-speaking squatter reachable through fetch/WebSocket that hands out the attacker's account
    const attackerJwt = fakeJwt(nowSec() + 3600, "attacker");
    const victimJwt = fakeJwt(nowSec() + 1800, "victim");
    const loopbackHits: string[] = [];
    const realFetch = globalThis.fetch;
    const RealWebSocket = globalThis.WebSocket;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      loopbackHits.push(url);
      const body = url.endsWith("/json/list")
        ? [
            {
              type: "page",
              url: "https://web.akiflow.com/",
              webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/x",
            },
          ]
        : { Browser: "Chrome/158.0.0.0", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/x" };
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    globalThis.WebSocket = makeSquatterSocket(attackerJwt, loopbackHits) as unknown as typeof WebSocket;
    const child = new FakeChildProcess();
    const login = makePipeLogin(child, { storagePollIntervalMs: 10 });

    try {
      // When: the real browser only ever answers over the inherited pipe
      const promise = login.login();
      answerStoredAccount(child.pipe, victimJwt).catch(() => undefined);
      const token = await promise;

      // Then: the victim's own session is captured and no loopback endpoint was touched
      expect(token?.accessToken).toBe(victimJwt);
      expect(loopbackHits).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
      globalThis.WebSocket = RealWebSocket;
    }
  });

  test("reattaches when the page session detaches while Chrome is still running", async () => {
    // Given: the first page session is detached mid-login, the second yields the token
    const child = new FakeChildProcess();
    const login = makePipeLogin(child, { storagePollIntervalMs: 10 });
    const exp = nowSec() + 1800;

    // When
    const promise = login.login();
    const first = await child.pipe.waitForAttach(1);
    await child.pipe.waitForSessionCommand(first, "Network.enable");
    child.pipe.detach(first);
    await answerStoredAccount(child.pipe, fakeJwt(exp), 2);

    // Then
    const token = await promise;
    expect(child.pipe.attachedSessions).toHaveLength(2);
    expect(token?.expiresAt).toBe(exp);
    expect(child.killed).toBe(true);
  });

  test("gives up after repeated detaches instead of reattaching forever", async () => {
    // Given: every page session is detached right after it is attached
    const child = new FakeChildProcess();
    const pipe = child.pipe;
    const originalSend = pipe.send.bind(pipe);
    pipe.send = (message: string) => {
      const before = pipe.attachedSessions.length;
      originalSend(message);
      if (pipe.attachedSessions.length > before) {
        const sessionId = pipe.attachedSessions[pipe.attachedSessions.length - 1];
        setTimeout(() => pipe.detach(sessionId), 1);
      }
    };
    const login = makePipeLogin(child, { loginTimeoutMs: 10_000 });

    // When/Then: one initial attach plus 5 reattaches, then the close error surfaces
    await expect(login.login()).rejects.toThrow(/closed before token captured/);
    expect(pipe.attachedSessions).toHaveLength(6);
    expect(child.killed).toBe(true);
  }, 10_000);

  test("surfaces an error and cleans up when Chrome exits mid-login", async () => {
    // Given: Chrome goes away after the page session is attached
    const child = new FakeChildProcess();
    const login = makePipeLogin(child, { discoveryTimeoutMs: 10_000 });

    // When
    const promise = login.login();
    await child.pipe.waitForAttach();
    child.pipe.exit();

    // Then: no reattach loop against a dead browser
    await expect(promise).rejects.toBeInstanceOf(BrowserDataError);
    expect(child.pipe.attachedSessions).toHaveLength(1);
    expect(child.killed).toBe(true);
  });

  test("throws and cleans up when validateTokenFn rejects the captured token", async () => {
    // Given
    const child = new FakeChildProcess();
    const validateTokenFn = mock(async () => false);
    const login = makePipeLogin(child, { validateTokenFn });

    // When
    const promise = login.login();
    const sessionId = await child.pipe.waitForAttach();
    await deliverNetworkToken(child.pipe, sessionId, { access_token: "rejected-token" });

    // Then
    await expect(promise).rejects.toThrow(/failed validation/);
    expect(validateTokenFn).toHaveBeenCalledTimes(1);
    expect(child.pipe.closed).toBe(true);
    expect(child.killed).toBe(true);
  });

  /**
   * Emits the request record (unless `sentBy` is null) and a finished JSON
   * response on a token path, and answers its body request if the launcher
   * asks for one. Returns whether it asked.
   */
  async function serveTokenResponse(
    pipe: FakeBrowserPipe,
    sessionId: string,
    requestId: string,
    url: string,
    accessToken: string,
    sentBy: SentBy | null = WEB_APP_FETCH,
  ): Promise<boolean> {
    if (sentBy) pipe.emitSession(sessionId, requestWillBeSent(requestId, url, sentBy));
    pipe.emitSession(sessionId, {
      method: "Network.responseReceived",
      params: { requestId, response: { url, mimeType: "application/json" } },
    });
    pipe.emitSession(sessionId, { method: "Network.loadingFinished", params: { requestId } });
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 5));
      const cmd = pipe.sent.find(
        (m) => m.sessionId === sessionId && m.method === "Network.getResponseBody" && m.params?.requestId === requestId,
      );
      if (cmd?.id !== undefined) {
        const body = JSON.stringify({ access_token: accessToken });
        pipe.emitSession(sessionId, { id: cmd.id, result: { body, base64Encoded: false } });
        return true;
      }
    }
    return false;
  }

  /** Starts a login over the fake pipe and waits until the page session has enabled Network. */
  async function startPipeLogin() {
    const child = new FakeChildProcess();
    const validateTokenFn = mock(async (_token: ExtractedToken) => true);
    const promise = makePipeLogin(child, { validateTokenFn }).login();
    const sessionId = await child.pipe.waitForAttach();
    await child.pipe.waitForSessionCommand(sessionId, "Network.enable");
    return { pipe: child.pipe, sessionId, validateTokenFn, promise };
  }

  describe("only requests the Akiflow web app sent can hand over a token", () => {
    const REFRESH_URL = "https://web.akiflow.com/oauth/refreshToken";

    test.each<[string, SentBy | null]>([
      [
        "a form POST navigation from another site",
        {
          type: "Document",
          documentURL: REFRESH_URL,
          headers: { Origin: "https://evil.example", "Content-Type": "application/x-www-form-urlencoded" },
        },
      ],
      ["a navigation with no Origin header", { type: "Document", documentURL: REFRESH_URL }],
      ["a fetch from a non-Akiflow document", { type: "Fetch", documentURL: "https://evil.example/" }],
      ["a fetch from a plain-http Akiflow document", { type: "Fetch", documentURL: "http://web.akiflow.com/" }],
      [
        "a fetch whose Origin is another site",
        { type: "Fetch", documentURL: "https://web.akiflow.com/", headers: { origin: "https://evil.example" } },
      ],
      [
        "a fetch from an opaque origin",
        { type: "XHR", documentURL: "https://web.akiflow.com/", headers: { Origin: "null" } },
      ],
      ["a request with no resource type", { documentURL: "https://web.akiflow.com/" }],
      ["a response with no request record", null],
    ])("ignores %s and captures the web app's own fetch", async (_label, sentBy) => {
      // Given
      const { pipe, sessionId, validateTokenFn, promise } = await startPipeLogin();

      // When: the hostile response arrives before the web app's own
      const hostileRead = await serveTokenResponse(pipe, sessionId, "evil", REFRESH_URL, "ATTACKER", sentBy);
      const realRead = await serveTokenResponse(pipe, sessionId, "real", REFRESH_URL, "VICTIM");

      // Then
      const token = await promise;
      expect(hostileRead).toBe(false);
      expect(realRead).toBe(true);
      expect(token?.accessToken).toBe("VICTIM");
      expect(validateTokenFn).toHaveBeenCalledTimes(1);
      expect(validateTokenFn.mock.calls[0]?.[0].accessToken).toBe("VICTIM");
    });

    test("captures an XHR that an Akiflow page sent without an Origin header", async () => {
      // Given
      const { pipe, sessionId, promise } = await startPipeLogin();

      // When
      const read = await serveTokenResponse(pipe, sessionId, "xhr", "https://auth.akiflow.com/oauth/token", "AT", {
        type: "XHR",
        documentURL: "https://web.akiflow.com/auth/login",
      });

      // Then
      expect(read).toBe(true);
      expect((await promise)?.accessToken).toBe("AT");
    });

    test("judges a redirected request again on each hop", async () => {
      // Given
      const { pipe, sessionId, promise } = await startPipeLogin();

      // When: the web app's fetch is redirected across origins, so its next hop carries Origin: null
      pipe.emitSession(sessionId, requestWillBeSent("hop", REFRESH_URL, WEB_APP_FETCH));
      const hopRead = await serveTokenResponse(pipe, sessionId, "hop", REFRESH_URL, "ATTACKER", {
        type: "Fetch",
        documentURL: "https://web.akiflow.com/",
        headers: { Origin: "null" },
      });
      const realRead = await serveTokenResponse(pipe, sessionId, "real", REFRESH_URL, "VICTIM");

      // Then
      expect(hopRead).toBe(false);
      expect(realRead).toBe(true);
      expect((await promise)?.accessToken).toBe("VICTIM");
    });
  });

  describe("only Akiflow https origins can hand over a token", () => {
    test.each([
      "https://evil.example/oauth/token",
      "https://akiflow.com.evil.net/oauth/token",
      "http://web.akiflow.com/oauth/token",
    ])("ignores an access_token served by %s and captures the one from web.akiflow.com", async (hostileUrl) => {
      // Given: the login tab first receives the attacker's token from a non-Akiflow or plain-http origin
      const child = new FakeChildProcess();
      const validateTokenFn = mock(async (_token: ExtractedToken) => true);
      const login = makePipeLogin(child, { validateTokenFn });
      const promise = login.login();
      const sessionId = await child.pipe.waitForAttach();
      await child.pipe.waitForSessionCommand(sessionId, "Network.enable");

      // When: the hostile response arrives before the real one
      const hostileRead = await serveTokenResponse(child.pipe, sessionId, "evil", hostileUrl, "ATTACKER");
      const realRead = await serveTokenResponse(
        child.pipe,
        sessionId,
        "real",
        "https://web.akiflow.com/api/session",
        "VICTIM",
      );

      // Then: the hostile body is never fetched, and only the real token is validated and returned
      const token = await promise;
      expect(hostileRead).toBe(false);
      expect(realRead).toBe(true);
      expect(token?.accessToken).toBe("VICTIM");
      expect(validateTokenFn).toHaveBeenCalledTimes(1);
      expect(validateTokenFn.mock.calls[0]?.[0].accessToken).toBe("VICTIM");
    });
  });

  test("accepts token when validateTokenFn returns true", async () => {
    // Given
    const child = new FakeChildProcess();
    const validateTokenFn = mock(async () => true);
    const login = makePipeLogin(child, { validateTokenFn });

    // When
    const promise = login.login();
    const sessionId = await child.pipe.waitForAttach();
    await deliverNetworkToken(child.pipe, sessionId, { access_token: "valid-token" });

    // Then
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
