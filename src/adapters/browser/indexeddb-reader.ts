import { existsSync } from "node:fs";
import { type FileHandle, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserProfile } from "@core/browser-paths.ts";
import type { BrowserDataPort } from "@core/ports/browser-data-port.ts";
import type { LoggerPort } from "@core/ports/logger-port.ts";
import type { ExtractedToken } from "@core/types.ts";

// Runs of base64url characters and dots long enough to hold "eyJ" + 10 + ".x.x".
const JWT_RUN_RE = /[A-Za-z0-9_.-]{17,}/g;
// Akiflow refresh token pattern (Laravel Passport encrypted token) — non-global: first match only
const REFRESH_RE = /def50200[a-f0-9]{200,}/;

/**
 * LevelDB moves its .log into a table once it passes write_buffer_size (4 MiB
 * by default) and cuts .ldb tables at max_file_size (2 MiB by default), so a
 * real IndexedDB file is far below this. Anything larger is not worth pinning
 * in memory and scanning on the event loop that every MCP client shares.
 */
export const INDEXEDDB_MAX_FILE_BYTES = 32 * 1024 * 1024;

/**
 * Finds what /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g would
 * match, in linear time. That regex rescans the rest of a base64url run from
 * every "eyJ" in it, so a long run that is not a JWT costs O(n²). Segments
 * cannot contain a dot, so its match from any start is fixed by the
 * dot-separated segments: the first "eyJ" of a segment with at least 10
 * characters after it, followed by two non-empty segments.
 */
function findJwts(content: string): string[] {
  const jwts: string[] = [];
  for (const [run] of content.matchAll(JWT_RUN_RE)) {
    const segments = run.split(".");
    let i = 0;
    while (i + 2 < segments.length) {
      const start = segments[i].indexOf("eyJ");
      if (start >= 0 && segments[i].length - start >= 13 && segments[i + 1] && segments[i + 2]) {
        jwts.push(`${segments[i].slice(start)}.${segments[i + 1]}.${segments[i + 2]}`);
        i += 3;
      } else {
        i += 1;
      }
    }
  }
  return jwts;
}

/** Decode base64url → UTF-8 string */
function base64urlDecode(input: string): string {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(padded, "base64").toString("utf-8");
}

/** Parse JWT payload, return null on failure */
function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(base64urlDecode(parts[1]));
  } catch {
    return null;
  }
}

/** Check if JWT is expired (exp is in seconds since epoch) */
function isExpired(payload: Record<string, unknown>): boolean {
  const exp = payload.exp;
  if (typeof exp !== "number") return false; // no exp → treat as valid
  return exp * 1000 < Date.now();
}

export class IndexedDbReader implements BrowserDataPort {
  private walk: Promise<ExtractedToken | null> | null = null;

  constructor(
    private readonly browser: BrowserProfile,
    private readonly logger: LoggerPort,
  ) {}

  /** Callers that arrive while a walk is running share it instead of scanning again. */
  extract(): Promise<ExtractedToken | null> {
    if (!this.walk) {
      this.walk = this.walkPaths().finally(() => {
        this.walk = null;
      });
    }
    return this.walk;
  }

  private async walkPaths(): Promise<ExtractedToken | null> {
    const paths = this.browser.indexedDbPaths;
    if (paths.length === 0) {
      this.logger.debug(`[indexeddb] ${this.browser.name}: no candidate paths configured`);
      return null;
    }

    for (const dbPath of paths) {
      const result = await this.extractFromPath(dbPath);
      if (result) return result;
    }
    return null;
  }

  private async extractFromPath(dbPath: string): Promise<ExtractedToken | null> {
    if (!existsSync(dbPath)) {
      this.logger.debug(`[indexeddb] ${this.browser.name}: path not found ${dbPath}`);
      return null;
    }

    let files: string[];
    try {
      files = (await readdir(dbPath)).filter((f) => f.endsWith(".log") || f.endsWith(".ldb"));
    } catch {
      this.logger.debug(`[indexeddb] ${this.browser.name}: cannot read directory ${dbPath}`);
      return null;
    }

    if (files.length === 0) {
      this.logger.debug(`[indexeddb] ${this.browser.name}: no .log/.ldb files in ${dbPath}`);
      return null;
    }

    const jwts: { token: string; exp: number }[] = [];
    let refreshToken: string | undefined;

    for (const file of files) {
      const content = await this.readLevelDbFile(join(dbPath, file));
      if (content === null) continue;

      for (const jwt of findJwts(content)) {
        const payload = decodeJwtPayload(jwt);
        if (!payload) continue;
        if (isExpired(payload)) continue;
        const exp = typeof payload.exp === "number" ? payload.exp : 0;
        jwts.push({ token: jwt, exp });
      }

      // Extract refresh tokens
      if (!refreshToken) {
        const refreshMatch = REFRESH_RE.exec(content);
        if (refreshMatch) {
          refreshToken = refreshMatch[0];
        }
      }
    }

    if (jwts.length === 0) {
      this.logger.debug(`[indexeddb] ${this.browser.name}: no valid JWTs in ${dbPath}`);
      return null;
    }

    // Sort by exp descending → pick newest
    jwts.sort((a, b) => b.exp - a.exp);
    const best = jwts[0];

    this.logger.info(`[indexeddb] ${this.browser.name}: found token (exp=${best.exp}) in ${dbPath}`);
    return {
      accessToken: best.token,
      refreshToken,
      expiresAt: best.exp || undefined,
      browser: this.browser.name,
    };
  }

  /** Reads at most the size the file had when opened, so a growing file cannot slip past the cap. */
  private async readLevelDbFile(path: string): Promise<string | null> {
    let handle: FileHandle | undefined;
    try {
      handle = await open(path, "r");
      const { size } = await handle.stat();
      if (size > INDEXEDDB_MAX_FILE_BYTES) {
        this.logger.debug(
          `[indexeddb] ${this.browser.name}: skipping ${path} (${size} bytes, over ${INDEXEDDB_MAX_FILE_BYTES})`,
        );
        return null;
      }
      const buffer = Buffer.allocUnsafe(size);
      let offset = 0;
      while (offset < size) {
        const { bytesRead } = await handle.read(buffer, offset, size - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      // LevelDB files are binary; read as latin1 to preserve byte values
      return buffer.toString("latin1", 0, offset);
    } catch {
      return null;
    } finally {
      await handle?.close().catch(() => {});
    }
  }
}
