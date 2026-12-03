// ---------------------------------------------------------------------------
// AuthService — central authentication orchestrator (ADR-0003, ADR-0006, ADR-0011)
// 4-tier hierarchical authentication: disk → browser readers → CDP → manual
// CDP (TASK-19) is interactive-only — see authenticateInteractive().
// ---------------------------------------------------------------------------

import { AccountSwitchRefusedError, AuthExpiredError, AuthSourceMissingError, NetworkError } from "../errors/index.ts";
import type { BrowserDataPort } from "../ports/browser-data-port.ts";
import type { LoggerPort } from "../ports/logger-port.ts";
import type { StoragePort } from "../ports/storage-port.ts";
import type {
  AuthStatus,
  Credentials,
  ExtractedToken,
  InteractiveAuthOptions,
  TokenRefreshResponse,
} from "../types.ts";

const FALLBACK_TTL_MS = 30 * 60 * 1000;
export const PROACTIVE_REFRESH_SKEW_MS = 2 * 60 * 1000;
const MAX_ACCOUNT_ID_LENGTH = 128;

// Browser readers pick tokens out of stores that other people can write to,
// so a headless caller must never let one pick af's account: it may only
// renew the account that is already bound. Only an explicit login by the user
// may bind a first account or, once confirmed, switch to another.
type AccountPolicy =
  | { mode: "headless" }
  | ({ mode: "interactive"; previousAccountId?: string } & InteractiveAuthOptions);

const HEADLESS: AccountPolicy = { mode: "headless" };

export interface AuthServiceDeps {
  storage: StoragePort;
  browserReaders: BrowserDataPort[];
  refreshAccessToken: (refreshToken: string) => Promise<TokenRefreshResponse>;
  logger: LoggerPort;
  clientId?: string;
  cdpLogin?: { login(loginUrl?: string): Promise<ExtractedToken | null> };
}

export class AuthService {
  // Keyed by refresh token: a caller must never receive the exchange of a
  // token it did not ask for, which may belong to another account.
  private readonly inflightRefreshes = new Map<string, Promise<TokenRefreshResponse>>();
  private storedRefreshPromise: Promise<Credentials | null> | null = null;

  constructor(private readonly deps: AuthServiceDeps) {}

  private refreshOnce(refreshToken: string): Promise<TokenRefreshResponse> {
    let pending = this.inflightRefreshes.get(refreshToken);
    if (!pending) {
      pending = this.deps.refreshAccessToken(refreshToken).finally(() => {
        this.inflightRefreshes.delete(refreshToken);
      });
      this.inflightRefreshes.set(refreshToken, pending);
    }
    return pending;
  }

  async authenticate(): Promise<Credentials> {
    return this.resolveCredentials(HEADLESS);
  }

  private async resolveCredentials(policy: AccountPolicy): Promise<Credentials> {
    const stored = await this.deps.storage.loadCredentials();
    if (stored && !this.isExpiringSoon(stored)) return stored;

    // An expired access token is the normal state after its 30-minute TTL, so
    // refresh before touching browser readers — headless callers (MCP server)
    // have no browser to fall back to. Refreshing slightly early keeps an
    // in-flight request from racing the expiry.
    if (stored) {
      const refreshed = await this.recoverTier1Refresh(stored);
      if (refreshed) return refreshed;
      if (!this.isExpired(stored)) return stored;
    }

    const boundId = boundAccountId(stored, policy);
    if (policy.mode === "headless" && boundId === undefined) {
      throw new AuthSourceMissingError("no Akiflow account is logged in; run 'af auth' in a terminal");
    }

    for (const reader of this.deps.browserReaders) {
      try {
        const extracted = await reader.extract();
        if (extracted) {
          const creds = await this.bindAccount(
            await this.tokensToCredentials(extracted, stored),
            boundId,
            policy,
            reader.constructor.name,
          );
          if (!creds) continue;
          await this.deps.storage.saveCredentials(creds);
          return creds;
        }
      } catch (err) {
        if (err instanceof AccountSwitchRefusedError) throw err;
        this.deps.logger.debug("browser reader failed", {
          reader: reader.constructor.name,
          err: String(err),
        });
      }
    }

    // CDP login is intentionally excluded here — this method is on the withAuth()
    // recovery path used by every API call (including from the long-running MCP
    // server), which must never block on a human completing a browser login.
    // Interactive callers (af auth, af auth refresh) use authenticateInteractive().

    throw new AuthSourceMissingError("all sources exhausted");
  }

  /**
   * Like `authenticate()`, but falls back to an interactive CDP browser login
   * (ADR-0003 Tier 3b) when all other sources are exhausted. Only safe to call
   * from explicit interactive terminal entrypoints — never from `withAuth()`.
   */
  async authenticateInteractive(options: InteractiveAuthOptions = {}): Promise<Credentials> {
    return this.loginInteractive({ mode: "interactive", ...options });
  }

  /**
   * `af auth refresh`: drop the stored credentials and log in again. The
   * account that was logged out stays the reference for a switch, and a
   * refused switch puts the dropped credentials back.
   */
  async reauthenticateInteractive(options: InteractiveAuthOptions = {}): Promise<Credentials> {
    const previous = await this.deps.storage.loadCredentials();
    await this.logout();
    try {
      return await this.loginInteractive({
        mode: "interactive",
        ...options,
        previousAccountId: storedAccountId(previous),
      });
    } catch (err) {
      if (err instanceof AccountSwitchRefusedError && previous && !(await this.deps.storage.loadCredentials())) {
        await this.deps.storage.saveCredentials(previous);
      }
      throw err;
    }
  }

  private async loginInteractive(policy: AccountPolicy): Promise<Credentials> {
    try {
      return await this.resolveCredentials(policy);
    } catch (err) {
      if (!(err instanceof AuthSourceMissingError)) throw err;
      if (!this.deps.cdpLogin) throw err;

      let extracted: ExtractedToken | null;
      try {
        extracted = await this.deps.cdpLogin.login();
      } catch (cdpErr) {
        this.deps.logger.warn("cdp login failed", { err: String(cdpErr) });
        throw err;
      }
      if (!extracted) throw err;

      const stored = await this.deps.storage.loadCredentials();
      const creds = await this.bindAccount(
        await this.tokensToCredentials(extracted, null, "cdp"),
        boundAccountId(stored, policy),
        policy,
        "cdp",
      );
      if (!creds) throw err;
      await this.deps.storage.saveCredentials(creds);
      return creds;
    }
  }

  /**
   * Run `fn(accessToken)` with ADR-0003 Tier 1-3 automatic recovery:
   *   Tier 1 — refresh access token via refresh_token grant.
   *   Tier 2 — reload creds from disk (detects parallel-process refresh).
   *   Tier 3 — re-extract creds from browser readers.
   * Rethrows the original 401 if no tier produced fresh credentials; throws
   * AuthExpiredError only after Tier 3 actually produced new creds that also 401'd.
   */
  async withAuth<T>(fn: (token: string) => Promise<T>): Promise<T> {
    const creds = await this.authenticate();
    return this.executeWithRecovery(fn, creds);
  }

  private async executeWithRecovery<T>(fn: (token: string) => Promise<T>, initialCreds: Credentials): Promise<T> {
    let lastCreds = initialCreds;
    let lastUnauthorized: NetworkError;
    try {
      return await fn(lastCreds.accessToken);
    } catch (err) {
      if (!isUnauthorized(err)) throw err;
      lastUnauthorized = err;
    }

    // Tier 1 — refresh access token
    const tier1 = await this.recoverTier1Refresh(lastCreds);
    if (tier1) {
      try {
        return await fn(tier1.accessToken);
      } catch (err) {
        if (!isUnauthorized(err)) throw err;
        lastCreds = tier1;
        lastUnauthorized = err;
      }
    }

    // Tier 2 — reload from disk (parallel process may have refreshed)
    const tier2 = await this.recoverTier2Reload(lastCreds);
    if (tier2) {
      try {
        return await fn(tier2.accessToken);
      } catch (err) {
        if (!isUnauthorized(err)) throw err;
        lastCreds = tier2;
        lastUnauthorized = err;
      }
    }

    // Tier 3 — re-extract from browser readers
    const tier3 = await this.recoverTier3Browser();
    if (tier3) {
      try {
        return await fn(tier3.accessToken);
      } catch (err) {
        if (!isUnauthorized(err)) throw err;
        // Tier 3 produced fresh creds and they still 401 — auth is genuinely expired.
        throw new AuthExpiredError("all recovery tiers exhausted after browser re-extract");
      }
    }

    // No tier produced new creds — propagate the original 401 so callers can see the status.
    throw lastUnauthorized;
  }

  private async recoverTier1Refresh(creds: Credentials): Promise<Credentials | null> {
    try {
      return await this.refreshStoredOnce(creds);
    } catch (err) {
      this.deps.logger.debug("[auth] tier 1 refresh failed", { err: String(err) });
      return null;
    }
  }

  private refreshStoredOnce(creds: Credentials): Promise<Credentials | null> {
    if (!this.storedRefreshPromise) {
      const run = () => this.refreshStored(creds);
      const locked = this.deps.storage.withRefreshLock ? this.deps.storage.withRefreshLock(run) : run();
      this.storedRefreshPromise = locked.finally(() => {
        this.storedRefreshPromise = null;
      });
    }
    return this.storedRefreshPromise;
  }

  // Must run under the refresh lock. Akiflow rotates refresh tokens, so another
  // process (CLI vs. MCP server) may have spent ours while we waited: adopt its
  // result, or refresh with the token currently on disk rather than our copy.
  // Binds headlessly even for `af auth`: the stored refresh token is af's own,
  // so another account from it is refused rather than offered, and no prompt
  // ever waits while the lock is held.
  private async refreshStored(creds: Credentials): Promise<Credentials | null> {
    // Nothing on disk means a logout happened meanwhile; refreshing our copy
    // would log back in.
    const onDisk = await this.deps.storage.loadCredentials();
    if (!onDisk) return null;
    if (onDisk.accessToken !== creds.accessToken && !this.isExpiringSoon(onDisk)) return onDisk;
    if (!onDisk.refreshToken) return null;

    const refreshed = await this.refreshOnce(onDisk.refreshToken);
    const newCreds = await this.bindAccount(
      {
        ...onDisk,
        accessToken: refreshed.access_token,
        refreshToken: refreshed.refresh_token ?? onDisk.refreshToken,
        expiresAt: Date.now() + refreshed.expires_in * 1000,
        savedAt: new Date().toISOString(),
      },
      storedAccountId(onDisk),
      HEADLESS,
      "refresh",
    );
    if (!newCreds) return null;
    await this.deps.storage.saveCredentials(newCreds);
    return newCreds;
  }

  private async recoverTier2Reload(lastTried: Credentials): Promise<Credentials | null> {
    const reloaded = await this.deps.storage.loadCredentials();
    if (!reloaded) return null;
    if (reloaded.accessToken === lastTried.accessToken) return null;
    if (this.isExpired(reloaded)) return null;
    return reloaded;
  }

  private async recoverTier3Browser(): Promise<Credentials | null> {
    const stored = await this.deps.storage.loadCredentials();
    const boundId = storedAccountId(stored);
    if (boundId === undefined) return null;
    for (const reader of this.deps.browserReaders) {
      try {
        const extracted = await reader.extract();
        if (!extracted) continue;
        const newCreds = await this.bindAccount(
          await this.tokensToCredentials(extracted, stored),
          boundId,
          HEADLESS,
          reader.constructor.name,
        );
        if (!newCreds) continue;
        await this.deps.storage.saveCredentials(newCreds);
        return newCreds;
      } catch (err) {
        this.deps.logger.debug("[auth] tier 3 browser reader failed", {
          reader: reader.constructor.name,
          err: String(err),
        });
      }
    }
    return null;
  }

  async setManualToken(refreshToken: string, options: InteractiveAuthOptions = {}): Promise<Credentials> {
    const refreshed = await this.deps.refreshAccessToken(refreshToken);
    const stored = await this.deps.storage.loadCredentials();
    const policy: AccountPolicy = { mode: "interactive", ...options };
    const creds = await this.bindAccount(
      {
        accessToken: refreshed.access_token,
        refreshToken: refreshed.refresh_token ?? refreshToken,
        clientId: this.deps.clientId ?? stored?.clientId ?? crypto.randomUUID(),
        expiresAt: Date.now() + refreshed.expires_in * 1000,
        savedAt: new Date().toISOString(),
        source: "manual",
      },
      boundAccountId(stored, policy),
      policy,
      "manual",
    );
    if (!creds) throw new AuthSourceMissingError("manual token was refused");
    await this.deps.storage.saveCredentials(creds);
    return creds;
  }

  async getStatus(): Promise<AuthStatus> {
    const stored = await this.deps.storage.loadCredentials();
    if (!stored) {
      return {
        isAuthenticated: false,
        expiresAt: null,
        source: null,
        isExpired: false,
      };
    }
    const expired = this.isExpired(stored);
    return {
      isAuthenticated: !expired,
      expiresAt: stored.expiresAt,
      source: stored.source,
      isExpired: expired,
    };
  }

  async logout(): Promise<void> {
    await this.deps.storage.clearCredentials();
  }

  // Any token not proven to be the bound account, one without a `sub`
  // included, is a switch. Headless callers get null for it and must keep what
  // is stored; interactive ones get it only once the person confirms. With no
  // account bound, the only headless caller that reaches here is the refresh
  // of af's own stored token, whose account it may adopt.
  private async bindAccount(
    creds: Credentials,
    boundId: string | undefined,
    policy: AccountPolicy,
    origin: string,
  ): Promise<Credentials | null> {
    const accountId = accountIdFromAccessToken(creds.accessToken);
    const bound = { ...creds, accountId };
    if (boundId === undefined) {
      if (policy.mode === "interactive" && accountId !== undefined) policy.onAccountBound?.(accountId);
      return bound;
    }
    if (accountId === boundId) return bound;

    if (policy.mode === "headless") {
      this.deps.logger.warn(
        "[auth] refused a token for another Akiflow account; kept the stored credentials. To switch accounts, run 'af auth refresh', which asks before switching.",
        { origin, storedAccountId: boundId, tokenAccountId: accountId ?? null },
      );
      return null;
    }

    const confirmed = await policy.confirmAccountSwitch?.({ from: boundId, to: accountId });
    if (confirmed !== true) throw new AccountSwitchRefusedError("account switch was not confirmed");
    return bound;
  }

  private isExpired(creds: Credentials): boolean {
    return creds.expiresAt <= Date.now();
  }

  private isExpiringSoon(creds: Credentials): boolean {
    return creds.expiresAt - PROACTIVE_REFRESH_SKEW_MS <= Date.now();
  }

  private async tokensToCredentials(
    extracted: ExtractedToken,
    existing: Credentials | null,
    sourceOverride?: Credentials["source"],
  ): Promise<Credentials> {
    const clientId = this.deps.clientId ?? existing?.clientId ?? crypto.randomUUID();
    const source: Credentials["source"] = sourceOverride ?? (extracted.refreshToken ? "indexeddb" : "cookie");
    const savedAt = new Date().toISOString();

    if (extracted.refreshToken) {
      const refreshed = await this.refreshOnce(extracted.refreshToken);
      return {
        accessToken: refreshed.access_token,
        refreshToken: refreshed.refresh_token ?? extracted.refreshToken,
        clientId,
        expiresAt: Date.now() + refreshed.expires_in * 1000,
        savedAt,
        source,
      };
    }

    const expFromExtract = extracted.expiresAt ? extracted.expiresAt * 1000 : null;
    const expFromJwt = decodeJwtExp(extracted.accessToken);
    const expiresAt = expFromExtract ?? expFromJwt ?? Date.now() + FALLBACK_TTL_MS;

    return {
      accessToken: extracted.accessToken,
      refreshToken: "",
      clientId,
      expiresAt,
      savedAt,
      source,
    };
  }
}

function isUnauthorized(err: unknown): err is NetworkError {
  return err instanceof NetworkError && err.status === 401;
}

// auth.json written before account binding has no accountId; its access token
// still names the account the user logged in to, so bind to that at once.
function storedAccountId(stored: Credentials | null): string | undefined {
  return stored?.accountId ?? (stored ? accountIdFromAccessToken(stored.accessToken) : undefined);
}

function boundAccountId(stored: Credentials | null, policy: AccountPolicy): string | undefined {
  return storedAccountId(stored) ?? (policy.mode === "interactive" ? policy.previousAccountId : undefined);
}

function accountIdFromAccessToken(token: string): string | undefined {
  const sub = decodeJwtPayload(token)?.sub;
  const id = typeof sub === "number" && Number.isSafeInteger(sub) ? String(sub) : sub;
  return typeof id === "string" && id.length > 0 && id.length <= MAX_ACCOUNT_ID_LENGTH ? id : undefined;
}

function decodeJwtExp(token: string): number | null {
  const exp = decodeJwtPayload(token)?.exp;
  return typeof exp === "number" ? exp * 1000 : null;
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const padded = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (padded.length % 4)) % 4;
    const payload: unknown = JSON.parse(atob(padded + "=".repeat(padLen)));
    return typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
