// ---------------------------------------------------------------------------
// CDP Browser Login — ADR-0003 Tier 3
// Launches Chrome with --remote-debugging-pipe, attaches to the login page
// over that pipe, and captures access/refresh tokens from /oauth/refreshToken
// or /user/me responses. No Puppeteer dependency — Bun.spawn + cdp-pipe.ts.
// ---------------------------------------------------------------------------

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { BrowserDataError } from "@core/errors/index.ts";
import type { LoggerPort } from "@core/ports/logger-port.ts";
import type { ExtractedToken } from "@core/types.ts";
import { isAkiflowHost } from "./akiflow-host.ts";
import { type CdpChildProcess, CdpConnection, type SpawnFn, spawnWithCdpPipe } from "./cdp-pipe.ts";

export type { CdpChildProcess, CdpPipe, SpawnFn } from "./cdp-pipe.ts";

const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 10_000;
const DISCOVERY_POLL_INTERVAL_MS = 100;
const DEFAULT_LOGIN_URL = "https://web.akiflow.com/auth/login";

// Fast-path hints only — Akiflow's SPA has moved its token-issuing endpoint
// before (web.akiflow.com → auth.akiflow.com split, see docs/akiflow-token-acquisition.md
// §3) and the *first-time* login exchange may not hit either of these at all
// (e.g. an authorization_code grant on a path neither pattern covers). Treat
// this list as an optimization, not the sole detection mechanism — see the
// mimeType-based fallback in waitForLogin().
const TOKEN_URL_PATTERNS = ["/oauth/refreshToken", "/oauth/token", "/user/me"] as const;

const DEFAULT_STORAGE_POLL_INTERVAL_MS = 1_500;
const MAX_REATTACHES = 5;
const REATTACH_DELAY_MS = 500;
const AKIFLOW_WEB_ORIGIN = "https://web.akiflow.com";

// A session restored from the profile can load the app without any token
// request hitting the network, so the network capture alone may never fire.
// The web app keeps its OAuth tokens in IndexedDB akiflow_system →
// local_accounts_data (one record per account). Reading through the page's
// own IndexedDB API also sidesteps the on-disk format (LevelDB vs. the SQLite
// backend Chrome 156+ uses for new data). `indexedDB.databases()` is checked
// first because `indexedDB.open()` would create the database if missing.
export const STORED_ACCOUNTS_EXPRESSION = `(async () => {
  if (location.origin !== ${JSON.stringify(AKIFLOW_WEB_ORIGIN)}) return null;
  const dbs = indexedDB.databases ? await indexedDB.databases() : [];
  if (!dbs.some((d) => d.name === "akiflow_system")) return null;
  const db = await new Promise((res, rej) => {
    const q = indexedDB.open("akiflow_system");
    q.onsuccess = () => res(q.result);
    q.onerror = () => rej(q.error);
  });
  try {
    if (!db.objectStoreNames.contains("local_accounts_data")) return null;
    const rows = await new Promise((res, rej) => {
      const q = db.transaction("local_accounts_data").objectStore("local_accounts_data").getAll();
      q.onsuccess = () => res(q.result);
      q.onerror = () => rej(q.error);
    });
    return rows
      .filter((r) => r && typeof r.access_token === "string")
      .map((r) => ({ access_token: r.access_token, refresh_token: typeof r.refresh_token === "string" ? r.refresh_token : null }));
  } finally {
    db.close();
  }
})()`;

class CdpSocketClosedError extends BrowserDataError {}

function isAkiflowPageUrl(url: string | null): boolean {
  if (!url) return false;
  try {
    return isAkiflowHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

function isHttpsAkiflowUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && isAkiflowHost(parsed.hostname);
  } catch {
    return false;
  }
}

const APP_REQUEST_TYPES: ReadonlySet<string> = new Set(["XHR", "Fetch"]);

// validateTokenFn only proves a token works, so an attacker's own account
// would pass it, and an Akiflow response URL is no proof either: a page in the
// login tab can form-POST its own refresh token to Akiflow's refresh endpoint.
// Only script requests that an Akiflow document sent may hand over a token.
function isAkiflowAppRequest(params: Record<string, unknown> | null): boolean {
  if (!APP_REQUEST_TYPES.has(readString(params, "type") ?? "")) return false;
  if (!isHttpsAkiflowUrl(readString(params, "documentURL") ?? "")) return false;
  const headers = readObject(readObject(params, "request"), "headers") ?? {};
  const originKey = Object.keys(headers).find((key) => key.toLowerCase() === "origin");
  if (originKey === undefined) return true;
  const origin = headers[originKey];
  return typeof origin === "string" && isHttpsAkiflowUrl(origin);
}

// --- Injection-friendly minimal interfaces --------------------------------

export interface CdpWebSocketEvent {
  data?: unknown;
  code?: number;
  reason?: string;
  message?: string;
}

export type CdpWebSocketEventName = "open" | "message" | "close" | "error";

/**
 * WebSocket-shaped view of one attached page session. waitForLogin() only
 * needs this surface, so it stays independent of the transport underneath.
 */
export interface MinimalWebSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(event: CdpWebSocketEventName, handler: (ev: CdpWebSocketEvent) => void): void;
}

/**
 * A page target attached as a flattened session on the browser pipe.
 * Command ids are remapped onto the connection's id space so they cannot
 * collide with browser-level calls; replies are handed back with the ids
 * waitForLogin() chose.
 */
class CdpPipeSession implements MinimalWebSocket {
  private readonly listeners: Record<CdpWebSocketEventName, Array<(ev: CdpWebSocketEvent) => void>> = {
    open: [],
    message: [],
    close: [],
    error: [],
  };
  private readonly localIds = new Map<number, number>();
  private open = true;
  private closeEvent: CdpWebSocketEvent | null = null;

  constructor(
    private readonly connection: CdpConnection,
    private readonly sessionId: string,
  ) {
    connection.registerSession(sessionId, {
      onMessage: (message) => this.deliver(message),
      onDetached: (reason) => this.detached(reason),
    });
  }

  send(data: string): void {
    if (!this.open) return;
    const command = JSON.parse(data) as { id: number; method: string; params?: Record<string, unknown> };
    const wireId = this.connection.post(command.method, command.params ?? {}, this.sessionId);
    this.localIds.set(wireId, command.id);
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    this.connection.unregisterSession(this.sessionId);
    if (!this.connection.closed) this.connection.post("Target.detachFromTarget", { sessionId: this.sessionId });
  }

  // Listeners are added after the session is attached, so "open" and an
  // early "close" are replayed to late listeners instead of being lost.
  addEventListener(event: CdpWebSocketEventName, handler: (ev: CdpWebSocketEvent) => void): void {
    this.listeners[event].push(handler);
    if (event === "open") {
      queueMicrotask(() => {
        if (this.open) handler({});
      });
    } else if (event === "close" && this.closeEvent) {
      const ev = this.closeEvent;
      queueMicrotask(() => handler(ev));
    }
  }

  private deliver(message: Record<string, unknown>): void {
    if (!this.open) return;
    const { sessionId: _sessionId, ...rest } = message;
    const wireId = readNumber(message, "id");
    if (wireId !== null) {
      const localId = this.localIds.get(wireId);
      if (localId === undefined) return;
      this.localIds.delete(wireId);
      rest.id = localId;
    }
    for (const h of this.listeners.message) h({ data: JSON.stringify(rest) });
  }

  private detached(reason: string): void {
    if (this.closeEvent) return;
    this.open = false;
    this.connection.unregisterSession(this.sessionId);
    this.closeEvent = { reason };
    for (const h of this.listeners.close) h(this.closeEvent);
  }
}

// --- Default platform-bound implementations -------------------------------

const defaultExists = (path: string): boolean => existsSync(path);

// Only accept executable-name-like tokens. Prevents any future caller from
// slipping shell metacharacters through `defaultWhich`.
const WHICH_SAFE_CMD = /^[A-Za-z0-9._/-]+$/;

const defaultWhich = (cmd: string): string | null => {
  if (!WHICH_SAFE_CMD.test(cmd)) return null;
  try {
    const out = execFileSync("/usr/bin/env", ["which", cmd], { encoding: "utf-8" }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
};

// --- Options & class ------------------------------------------------------

export interface CdpBrowserLoginOptions {
  logger: LoggerPort;
  userDataDir: string;
  chromePath?: string;
  loginTimeoutMs?: number;
  discoveryTimeoutMs?: number;
  storagePollIntervalMs?: number;
  // Injection seams (default to real platform implementations)
  spawnFn?: SpawnFn;
  existsFn?: (path: string) => boolean;
  whichFn?: (cmd: string) => string | null;
  platform?: NodeJS.Platform;
  /**
   * Optional check of a captured token before it is accepted, e.g. a call to
   * the Akiflow API with the new Bearer JWT that must succeed.
   *
   * Returning `false` makes `login()` reject the capture and throw.
   */
  validateTokenFn?: (token: ExtractedToken) => Promise<boolean>;
}

const MAC_CHROME_CANDIDATES: readonly string[] = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Arc.app/Contents/MacOS/Arc",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
];

const LINUX_CHROME_CANDIDATES: readonly string[] = ["google-chrome", "chromium-browser", "chromium"];

const MAC_CHROME_LABEL: Record<string, string> = {
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome": "Chrome",
  "/Applications/Arc.app/Contents/MacOS/Arc": "Arc",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser": "Brave",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge": "Edge",
};

export class CdpBrowserLogin {
  private readonly logger: LoggerPort;
  private readonly userDataDir: string;
  private readonly chromePath: string | undefined;
  private readonly loginTimeoutMs: number;
  private readonly discoveryTimeoutMs: number;
  private readonly storagePollIntervalMs: number;
  private readonly spawnFn: SpawnFn;
  private readonly existsFn: (path: string) => boolean;
  private readonly whichFn: (cmd: string) => string | null;
  private readonly platform: NodeJS.Platform;
  private readonly validateTokenFn?: (token: ExtractedToken) => Promise<boolean>;

  constructor(options: CdpBrowserLoginOptions) {
    this.logger = options.logger;
    this.userDataDir = options.userDataDir;
    this.chromePath = options.chromePath;
    this.loginTimeoutMs = options.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
    this.discoveryTimeoutMs = options.discoveryTimeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
    this.storagePollIntervalMs = options.storagePollIntervalMs ?? DEFAULT_STORAGE_POLL_INTERVAL_MS;
    this.spawnFn = options.spawnFn ?? spawnWithCdpPipe;
    this.existsFn = options.existsFn ?? defaultExists;
    this.whichFn = options.whichFn ?? defaultWhich;
    this.platform = options.platform ?? process.platform;
    this.validateTokenFn = options.validateTokenFn;
  }

  /**
   * Run the full CDP login flow: launch Chrome, wait for token capture, return token.
   * Returns null if Chrome cannot be located. Throws on connection / timeout failures
   * — caller (TASK-19 AuthService integration) decides whether to fall back.
   */
  async login(loginUrl?: string): Promise<ExtractedToken | null> {
    const chromePath = this.chromePath ?? this.findChromePath();
    if (!chromePath) {
      this.logger.error("[cdp] Chrome/Arc/Brave/Edge not found. Install Chrome or pass --chrome-path.");
      return null;
    }

    const url = loginUrl ?? DEFAULT_LOGIN_URL;
    this.logger.info(`[cdp] launching ${chromePath}`);
    const child = this.launchChrome(chromePath, url);
    const connection = new CdpConnection(child.pipe);
    let session: MinimalWebSocket | null = null;
    try {
      await connection.call("Browser.getVersion", {}, this.discoveryTimeoutMs);
      const deadline = Date.now() + this.loginTimeoutMs;
      let captured: ExtractedToken | null = null;
      let reattaches = 0;
      while (!captured) {
        session = await this.attachToPage(connection);
        try {
          captured = await this.waitForLogin(session, Math.max(0, deadline - Date.now()));
        } catch (err) {
          // The page session can drop while Chrome itself is still running
          // (target swap during the login redirect, tab closed and reopened).
          // Re-discover the page and attach again; if Chrome is gone, the
          // pipe is closed and attachToPage() fails with that instead.
          if (!(err instanceof CdpSocketClosedError) || Date.now() >= deadline) throw err;
          if (reattaches >= MAX_REATTACHES) throw err;
          reattaches += 1;
          this.logger.info(`[cdp] ${err.message} — reattaching to the page (${reattaches}/${MAX_REATTACHES})`);
          session.close();
          session = null;
          await sleep(REATTACH_DELAY_MS);
        }
      }
      const token: ExtractedToken = { ...captured, browser: this.labelFor(chromePath) };

      if (this.validateTokenFn) {
        const ok = await this.validateTokenFn(token);
        if (!ok) {
          throw new BrowserDataError("captured CDP token failed validation — discarding");
        }
      }

      return token;
    } finally {
      try {
        session?.close();
        connection.close();
      } catch {
        // best-effort cleanup
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // best-effort cleanup
      }
    }
  }

  /** Locate a Chromium-family browser executable. Returns null if none found. */
  findChromePath(): string | null {
    if (this.platform === "darwin") {
      for (const path of MAC_CHROME_CANDIDATES) {
        if (this.existsFn(path)) return path;
      }
      return null;
    }
    if (this.platform === "linux") {
      for (const cmd of LINUX_CHROME_CANDIDATES) {
        const found = this.whichFn(cmd);
        if (found) return found;
      }
      return null;
    }
    return null;
  }

  /**
   * Spawn Chrome with CDP enabled. Caller must kill the returned process.
   *
   * DevTools runs over the inherited fds 3/4 instead of a TCP port, so there
   * is no loopback endpoint another local account could connect to while
   * the login window is open, or bind first to impersonate Chrome. Without
   * a WebSocket server there is no Origin check, so no --remote-allow-origins.
   */
  launchChrome(chromePath: string, loginUrl: string): CdpChildProcess {
    const args = [
      "--remote-debugging-pipe",
      `--user-data-dir=${this.userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      loginUrl,
    ];
    return this.spawnFn(chromePath, args);
  }

  /**
   * Find the login page target and attach to it. The browser-level session
   * on the pipe cannot receive `Network.*` events, so waitForLogin() needs a
   * page session; `flatten: true` lets that session share the pipe, its
   * messages tagged with a `sessionId`.
   */
  async attachToPage(connection: CdpConnection): Promise<MinimalWebSocket> {
    const targetId = await this.findPageTarget(connection);
    const result = await connection.call("Target.attachToTarget", { targetId, flatten: true }, this.discoveryTimeoutMs);
    const sessionId = readString(result, "sessionId");
    if (!sessionId) throw new BrowserDataError(`CDP Target.attachToTarget returned no sessionId for ${targetId}`);
    return new CdpPipeSession(connection, sessionId);
  }

  private async findPageTarget(connection: CdpConnection): Promise<string> {
    const start = Date.now();
    let lastError: unknown;

    while (Date.now() - start < this.discoveryTimeoutMs) {
      if (connection.closed) {
        throw new BrowserDataError("Chrome closed the DevTools pipe before a page target appeared");
      }
      try {
        const result = await connection.call("Target.getTargets", {}, this.discoveryTimeoutMs);
        const infos = Array.isArray(result.targetInfos) ? result.targetInfos : [];
        const pages = infos.filter((info) => readString(info, "type") === "page");
        const akiflowPage = pages.find((info) => isAkiflowPageUrl(readString(info, "url")));
        const targetId = readString(akiflowPage ?? pages[0], "targetId");
        if (targetId) return targetId;
      } catch (err) {
        if (connection.closed) throw err;
        lastError = err;
      }
      await sleep(DISCOVERY_POLL_INTERVAL_MS);
    }
    const errSuffix = lastError ? ` (last error: ${(lastError as Error).message})` : "";
    throw new BrowserDataError(`CDP page target discovery timed out after ${this.discoveryTimeoutMs}ms${errSuffix}`);
  }

  /**
   * Wait until a token is available, from either source, and resolve with it:
   *   - a token-bearing response to an XHR/fetch an Akiflow page sent, or
   *   - the web app's IndexedDB account record, polled via Runtime.evaluate.
   * Rejects on timeout, ws close, or ws error.
   */
  waitForLogin(ws: MinimalWebSocket, timeoutMs: number = this.loginTimeoutMs): Promise<ExtractedToken> {
    return new Promise<ExtractedToken>((resolve, reject) => {
      let nextCmdId = 0;
      // requestIds whose Network.requestWillBeSent passed isAkiflowAppRequest()
      const appRequests = new Set<string>();
      // requestId -> response url for endpoints we care about
      const trackedRequests = new Map<string, string>();
      // command id -> requestId, for matching getResponseBody replies
      const pendingBodyCmds = new Map<number, string>();
      let pendingStorageCmd: number | null = null;
      let pollTimer: ReturnType<typeof setInterval> | undefined;
      let settled = false;

      const send = (method: string, params?: Record<string, unknown>): number => {
        nextCmdId += 1;
        const id = nextCmdId;
        ws.send(JSON.stringify({ id, method, params: params ?? {} }));
        return id;
      };

      const settle = (action: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(pollTimer);
        action();
      };

      const timer = setTimeout(() => {
        settle(() => reject(new BrowserDataError(`CDP login timed out after ${this.loginTimeoutMs}ms`)));
      }, timeoutMs);

      const pollStorage = (): void => {
        if (settled || pendingStorageCmd !== null) return;
        pendingStorageCmd = send("Runtime.evaluate", {
          expression: STORED_ACCOUNTS_EXPRESSION,
          awaitPromise: true,
          returnByValue: true,
        });
      };

      ws.addEventListener("open", () => {
        send("Network.enable");
        send("Page.enable");
        pollTimer = setInterval(pollStorage, this.storagePollIntervalMs);
      });

      ws.addEventListener("close", (ev) => {
        settle(() =>
          reject(
            new CdpSocketClosedError(
              `CDP session closed before token captured (${ev.reason ?? `code=${ev.code ?? "n/a"}`})`,
            ),
          ),
        );
      });

      ws.addEventListener("error", (ev) => {
        settle(() => reject(new BrowserDataError(`CDP session error: ${ev.message ?? "unknown"}`)));
      });

      ws.addEventListener("message", (ev) => {
        if (settled) return;
        if (typeof ev.data !== "string" || ev.data.length === 0) return;

        let msg: unknown;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (!isObject(msg)) return;

        const method = readString(msg, "method");
        if (method === "Network.requestWillBeSent") {
          const params = readObject(msg, "params");
          const requestId = readString(params, "requestId");
          if (!requestId) return;
          // A redirect re-sends the same requestId, so each hop is judged again.
          if (isAkiflowAppRequest(params)) appRequests.add(requestId);
          else appRequests.delete(requestId);
          return;
        }

        if (method === "Network.responseReceived") {
          const params = readObject(msg, "params");
          const requestId = readString(params, "requestId");
          const response = readObject(params, "response");
          const url = readString(response, "url") ?? "";
          const mimeType = readString(response, "mimeType") ?? "";
          if (!requestId || !appRequests.delete(requestId)) return;
          if (!isHttpsAkiflowUrl(url)) return;
          // Known endpoints are a fast-path hint, not a gate: any JSON response
          // from an Akiflow https origin is a candidate, since we can't be sure
          // which endpoint the SPA uses for a first-time (no prior
          // refresh_token) login exchange. A response only ever resolves the
          // promise if its body actually parses into a token shape
          // (parseTokenBody) — false positives here just get silently
          // discarded below, so the path match stays safe to widen.
          const isCandidate = TOKEN_URL_PATTERNS.some((p) => url.includes(p)) || mimeType.includes("json");
          if (isCandidate) {
            trackedRequests.set(requestId, url);
          }
          return;
        }

        if (method === "Network.loadingFinished") {
          const params = readObject(msg, "params");
          const requestId = readString(params, "requestId");
          if (!requestId) return;
          appRequests.delete(requestId);
          if (trackedRequests.has(requestId)) {
            const cmdId = send("Network.getResponseBody", { requestId });
            pendingBodyCmds.set(cmdId, requestId);
          }
          return;
        }

        if (method === "Network.loadingFailed") {
          const requestId = readString(readObject(msg, "params"), "requestId");
          if (requestId) {
            appRequests.delete(requestId);
            trackedRequests.delete(requestId);
          }
          return;
        }

        // Reply to a sent command — match by id
        const replyId = readNumber(msg, "id");
        if (replyId !== null && replyId === pendingStorageCmd) {
          pendingStorageCmd = null;
          const remote = readObject(readObject(msg, "result"), "result");
          const token = pickStoredAccountToken(remote?.value);
          if (token) {
            this.logger.info("[cdp] read token from web app IndexedDB (akiflow_system/local_accounts_data)");
            settle(() => resolve(token));
          }
          return;
        }
        if (replyId !== null && pendingBodyCmds.has(replyId)) {
          const requestId = pendingBodyCmds.get(replyId);
          pendingBodyCmds.delete(replyId);
          if (!requestId) return;
          const url = trackedRequests.get(requestId) ?? "";
          trackedRequests.delete(requestId);

          const result = readObject(msg, "result");
          const body = readString(result, "body") ?? "";
          const base64Encoded = readBoolean(result, "base64Encoded") ?? false;
          if (!body) return;

          const token = parseTokenBody(body, base64Encoded);
          if (token) {
            this.logger.info(`[cdp] captured token from ${url}`);
            settle(() => resolve(token));
          }
        }
      });
    });
  }

  private labelFor(chromePath: string): string {
    if (MAC_CHROME_LABEL[chromePath]) return MAC_CHROME_LABEL[chromePath];
    if (chromePath.includes("chromium")) return "Chromium";
    return "Chrome";
  }
}

// --- Pure helpers ---------------------------------------------------------

/**
 * Parse a CDP response body into an ExtractedToken. Supports base64-encoded payloads,
 * snake_case (access_token / refresh_token / expires_in) and camelCase keys, and
 * derives expiresAt from a JWT `exp` claim when expires_in is absent.
 */
export function parseTokenBody(body: string, base64Encoded: boolean): ExtractedToken | null {
  let text = body;
  if (base64Encoded) {
    try {
      text = Buffer.from(body, "base64").toString("utf-8");
    } catch {
      return null;
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;

  const accessToken = readString(parsed, "access_token") ?? readString(parsed, "accessToken");
  if (!accessToken) return null;

  const refreshToken = readString(parsed, "refresh_token") ?? readString(parsed, "refreshToken");
  let expiresAt: number | undefined;

  const expiresIn = readNumber(parsed, "expires_in") ?? readNumber(parsed, "expiresIn");
  if (expiresIn !== null) {
    expiresAt = Math.floor(Date.now() / 1000) + expiresIn;
  } else {
    const jwtExp = extractJwtExp(accessToken);
    if (jwtExp !== null) expiresAt = jwtExp;
  }

  return {
    accessToken,
    refreshToken: refreshToken ?? undefined,
    expiresAt,
    browser: "Chrome",
  };
}

/**
 * Pick the usable token from the account records returned by
 * STORED_ACCOUNTS_EXPRESSION: the access token must be a JWT that has not
 * expired yet, and with several accounts the latest-expiring one wins.
 */
export function pickStoredAccountToken(value: unknown, nowSec: number = Date.now() / 1000): ExtractedToken | null {
  if (!Array.isArray(value)) return null;
  let best: ExtractedToken | null = null;
  for (const row of value) {
    const accessToken = readString(row, "access_token");
    if (!accessToken) continue;
    const exp = extractJwtExp(accessToken);
    if (exp === null || exp <= nowSec) continue;
    if (best?.expiresAt !== undefined && best.expiresAt >= exp) continue;
    best = {
      accessToken,
      refreshToken: readString(row, "refresh_token") ?? undefined,
      expiresAt: Math.floor(exp),
      browser: "Chrome",
    };
  }
  return best;
}

function extractJwtExp(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf-8"));
    if (isObject(payload)) {
      const exp = readNumber(payload, "exp");
      if (exp !== null) return exp;
    }
    return null;
  } catch {
    return null;
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function readString(obj: unknown, key: string): string | null {
  if (!isObject(obj)) return null;
  const v = obj[key];
  return typeof v === "string" ? v : null;
}

function readNumber(obj: unknown, key: string): number | null {
  if (!isObject(obj)) return null;
  const v = obj[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function readBoolean(obj: unknown, key: string): boolean | null {
  if (!isObject(obj)) return null;
  const v = obj[key];
  return typeof v === "boolean" ? v : null;
}

function readObject(obj: unknown, key: string): Record<string, unknown> | null {
  if (!isObject(obj)) return null;
  const v = obj[key];
  return isObject(v) ? v : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
