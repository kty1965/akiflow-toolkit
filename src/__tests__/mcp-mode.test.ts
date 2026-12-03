import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { detectMcpMode } from "../mcp-mode.ts";

const SCRIPT = "/opt/af/dist/index.js";
const argv = (...args: string[]) => ["bun", SCRIPT, ...args];

describe("detectMcpMode", () => {
  test.each([
    ["stdio", argv("--mcp"), { mcp: true, http: false }],
    ["http", argv("--mcp", "--http"), { mcp: true, http: true }],
    ["http, flags swapped", argv("--http", "--mcp"), { mcp: true, http: true }],
    ["compiled binary", ["bun", "/$bunfs/root/af", "--mcp", "--http"], { mcp: true, http: true }],
  ])("starts the server for leading mode flags: %s", (_name, args, expected) => {
    expect(detectMcpMode(args)).toEqual(expected);
  });

  test.each([
    ["a title of exactly --mcp", argv("add", "--mcp")],
    ["a title after --", argv("add", "--", "--mcp")],
    ["an option value", argv("add", "t", "--description", "--mcp")],
    ["an edited title", argv("task", "edit", "3", "--title", "--mcp")],
    ["mode flags after a command", argv("add", "x", "--mcp", "--http")],
    ["--http alone", argv("--http", "add", "x")],
    ["no arguments", argv()],
  ])("keeps the CLI for %s", (_name, args) => {
    expect(detectMcpMode(args)).toEqual({ mcp: false, http: false });
  });

  test("--http after a non-mode argument does not switch to http", () => {
    expect(detectMcpMode(argv("--mcp", "x", "--http"))).toEqual({ mcp: true, http: false });
  });
});

describe("entry point", () => {
  test("`af completion bash -- --mcp` runs the CLI instead of starting an MCP server", {
    timeout: 15_000,
  }, async () => {
    const home = await mkdtemp(join(tmpdir(), "af-mode-"));
    try {
      const proc = Bun.spawn(["bun", resolve(import.meta.dir, "../index.ts"), "completion", "bash", "--", "--mcp"], {
        env: { PATH: process.env.PATH ?? "", HOME: home, XDG_CONFIG_HOME: join(home, ".config") },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => proc.kill(), 10_000);
      const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      clearTimeout(timer);

      expect(stdout).toContain("complete -F _af_completion af");
      expect(code).toBe(0);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
