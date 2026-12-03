// ---------------------------------------------------------------------------
// Shared secret for the HTTP MCP server. `af --mcp --http` keys its
// challenge answers and derived bearers with it (ADR-0022); `af mcp
// auth-header` reads it to verify the server before deriving a bearer.
// ---------------------------------------------------------------------------

import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";

export const MCP_HTTP_TOKEN_FILENAME = "mcp-http-token";

export function httpTokenPath(configDir: string): string {
  return join(configDir, MCP_HTTP_TOKEN_FILENAME);
}

function newToken(): string {
  return randomBytes(32).toString("base64url");
}

export async function readHttpToken(configDir: string): Promise<string | null> {
  return readToken(httpTokenPath(configDir));
}

export async function readOrCreateHttpToken(configDir: string): Promise<string> {
  const path = httpTokenPath(configDir);
  const existing = await readToken(path);
  if (existing) return existing;

  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const token = newToken();
  try {
    const handle = await open(path, "wx", 0o600);
    await handle.writeFile(token);
    await handle.close();
    return token;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const raced = await readToken(path);
    if (!raced) throw new Error(`MCP HTTP token file ${path} is empty`);
    return raced;
  }
}

// Writes the new token next to the old one and renames it into place, so a
// reader never sees a partial or group-readable file.
export async function rotateHttpToken(configDir: string): Promise<string> {
  const path = httpTokenPath(configDir);
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const token = newToken();
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(token);
    } finally {
      await handle.close();
    }
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  return token;
}

async function readToken(path: string): Promise<string | null> {
  try {
    const token = (await readFile(path, "utf-8")).trim();
    return token === "" ? null : token;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}
