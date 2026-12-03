import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const PROBE_SCRIPT = resolve(import.meta.dir, "../../../scripts/mcp-api-probe.ts");

describe("scripts/mcp-api-probe.ts base URL validation", () => {
  let home: string;
  let server: ReturnType<typeof Bun.serve>;
  let requestCount: number;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "af-probe-"));
    await writeFile(join(home, "auth.json"), JSON.stringify({ accessToken: "dummy.fixture.token", source: "manual" }));
    requestCount = 0;
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        requestCount++;
        return new Response("[]");
      },
    });
  });

  afterEach(async () => {
    server.stop(true);
    await rm(home, { recursive: true, force: true });
  });

  // Explicit env only, so the probe can never see the developer's real
  // auth.json or base URL overrides.
  async function runProbe(extraEnv: Record<string, string> = {}): Promise<{ output: string; code: number }> {
    const proc = Bun.spawn(["bun", PROBE_SCRIPT], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        AF_CONFIG_DIR: home,
        AF_API_BASE_URL: `http://127.0.0.1:${server.port}`,
        ...extraEnv,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => proc.kill(), 10_000);
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    return { output: stdout + stderr, code };
  }

  test("refuses a plain-http AF_API_BASE_URL before sending the stored token", { timeout: 15_000 }, async () => {
    const { output, code } = await runProbe();

    expect(requestCount).toBe(0);
    expect(code).not.toBe(0);
    expect(output).toContain("AF_API_BASE_URL");
  });

  test("probes a plain-http base URL only when AF_ALLOW_INSECURE_BASE_URL=1", { timeout: 15_000 }, async () => {
    const { code } = await runProbe({ AF_ALLOW_INSECURE_BASE_URL: "1" });

    expect(requestCount).toBe(1);
    expect(code).toBe(0);
  });
});
