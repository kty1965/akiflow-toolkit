import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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
