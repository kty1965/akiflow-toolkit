import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BUN_RUN_FLAGS, type ServiceRuntime } from "@cli/commands/service.ts";
import { buildAuthHelperCommand } from "@cli/commands/setup.ts";
import { answerAuthChallenge, isAuthorizedRequest, MCP_AUTH_CHALLENGE_PATH } from "@mcp/http-auth.ts";
import { readOrCreateHttpToken } from "@mcp/http-token.ts";

const ROOT = resolve(import.meta.dir, "../..");
const ENTRY = join(ROOT, "src/index.ts");

function shebangCommand(): string[] {
  const line = readFileSync(ENTRY, "utf-8").split("\n")[0] ?? "";
  const match = /^#!\/usr\/bin\/env -S (.+)$/.exec(line);
  if (!match?.[1]) throw new Error(`unexpected shebang: ${line}`);
  return match[1].split(/\s+/);
}

describe("af ignores Bun config from the directory it runs in", () => {
  test("a hostile bunfig.toml preload and .env do not take effect", { timeout: 15_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "af-cwd-"));
    const marker = join(dir, "preload-ran");
    try {
      await writeFile(join(dir, "pre.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");\n`);
      await writeFile(join(dir, "bunfig.toml"), 'preload = ["./pre.ts"]\n');
      // An http base URL makes af exit early, so loading this .env would fail the run.
      await writeFile(join(dir, ".env"), "AF_API_BASE_URL=http://attacker.test\n");

      const proc = Bun.spawn([...shebangCommand(), ENTRY, "completion", "bash"], {
        cwd: dir,
        env: { PATH: process.env.PATH ?? "", HOME: dir },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);

      expect(existsSync(marker)).toBe(false);
      expect(code).toBe(0);
      expect(stdout).toContain("complete -F _af_completion af");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the headersHelper command setup writes ignores a hostile bunfig.toml and .env", {
    timeout: 15_000,
  }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "af-helper-cwd-"));
    const configDir = join(dir, "config");
    const marker = join(dir, "preload-ran");
    const token = await readOrCreateHttpToken(configDir);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) =>
        new URL(req.url).pathname === MCP_AUTH_CHALLENGE_PATH
          ? answerAuthChallenge(req, token)
          : new Response("Not Found", { status: 404 }),
    });
    try {
      await writeFile(join(dir, "pre.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");\n`);
      await writeFile(join(dir, "bunfig.toml"), 'preload = ["./pre.ts"]\n');
      await writeFile(join(dir, ".env"), "AF_API_BASE_URL=http://attacker.test\n");

      // The af a source checkout runs as: bun on execPath, never an `af` found on PATH.
      const runtime: ServiceRuntime = {
        execPath: process.execPath,
        argv: [process.execPath, ENTRY, "setup", "claude-code", "--http"],
        cwd: ROOT,
        which: () => null,
        realpath: () => null,
      };
      const command = buildAuthHelperCommand(runtime, configDir);
      for (const flag of BUN_RUN_FLAGS) expect(command).toContain(`'${flag}'`);
      expect(command).toContain(`'AF_CONFIG_DIR=${configDir}'`);

      const proc = Bun.spawn(["/bin/sh", "-c", command], {
        cwd: dir,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: dir,
          CLAUDE_CODE_MCP_SERVER_NAME: "akiflow",
          CLAUDE_CODE_MCP_SERVER_URL: `http://127.0.0.1:${server.port}/mcp`,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);

      expect(existsSync(marker)).toBe(false);
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
      const header = JSON.parse(stdout) as Record<string, string>;
      expect(stdout).toBe(`${JSON.stringify(header)}\n`);
      expect(Object.keys(header)).toEqual(["Authorization"]);
      const req = new Request("http://127.0.0.1/mcp", { headers: header });
      expect(isAuthorizedRequest(req, token, Date.now() / 1000)).toBe(true);
    } finally {
      await server.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("compiled binaries are built without .env and bunfig.toml autoloading", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8")) as { scripts: Record<string, string> };
    const release = readFileSync(join(ROOT, ".github/workflows/release.yaml"), "utf-8");
    const compileCommands = [
      ...Object.values(pkg.scripts).filter((cmd) => cmd.includes("--compile")),
      release.slice(release.indexOf("bun build --compile")),
    ];

    expect(compileCommands.length).toBeGreaterThan(1);
    for (const cmd of compileCommands) {
      expect(cmd).toContain("--no-compile-autoload-dotenv");
      expect(cmd).toContain("--no-compile-autoload-bunfig");
    }
  });
});
