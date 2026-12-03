import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUN_RUN_FLAGS, type ServiceRuntime } from "@cli/commands/service.ts";
import {
  AKIFLOW_MCP_ENTRY,
  buildAuthHelperCommand,
  buildHttpEntry,
  buildHttpHelperEntry,
  type CliWriter,
  type ConfirmPrompt,
  createSetupCommand,
  formatAuthStatus,
  registerMcpServer,
  resolveSetupTarget,
  runSetupTarget,
  type SetupAuthService,
  type SetupCommandComponents,
} from "@cli/commands/setup.ts";
import { ValidationError } from "@core/errors/index.ts";
import type { LoggerPort } from "@core/ports/logger-port.ts";
import type { AuthStatus } from "@core/types.ts";
import { runCommand } from "citty";

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

function createSilentLogger(): LoggerPort {
  return {
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  };
}

function createCapturingStream(): { stream: CliWriter; chunks: string[] } {
  const chunks: string[] = [];
  const stream: CliWriter = {
    write(chunk: string) {
      chunks.push(chunk);
      return true;
    },
  };
  return { stream, chunks };
}

function yesConfirm(): ConfirmPrompt {
  return async () => true;
}

function noConfirm(): ConfirmPrompt {
  return async () => false;
}

function rejectingConfirm(): ConfirmPrompt {
  return async () => {
    throw new Error("confirm should not be called");
  };
}

function createComponents(status?: Partial<AuthStatus>): SetupCommandComponents {
  const service: SetupAuthService = {
    async getStatus(): Promise<AuthStatus> {
      return {
        isAuthenticated: false,
        expiresAt: null,
        source: null,
        isExpired: false,
        ...status,
      };
    },
  };
  return {
    authService: service,
    logger: createSilentLogger(),
    config: { configDir: home },
  };
}

// ---------------------------------------------------------------------------
// Scratch directory — each test gets a fresh HOME
// ---------------------------------------------------------------------------

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "af-setup-test-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// resolveSetupTarget
// ---------------------------------------------------------------------------

describe("resolveSetupTarget", () => {
  test("maps 'claude-code' to ~/.claude.json", () => {
    // Given: a home path
    // When: resolving claude-code
    const target = resolveSetupTarget("claude-code", { home: "/tmp/home", platform: "linux" });
    // Then: configPath is ~/.claude.json
    expect(target.configPath).toBe("/tmp/home/.claude.json");
    expect(target.name).toBe("claude-code");
  });

  test("maps 'cursor' to ~/.cursor/mcp.json", () => {
    // Given/When
    const target = resolveSetupTarget("cursor", { home: "/tmp/home", platform: "linux" });
    // Then
    expect(target.configPath).toBe("/tmp/home/.cursor/mcp.json");
  });

  test("maps 'claude-desktop' on darwin to Claude Desktop config", () => {
    // Given: macOS platform
    // When: resolving claude-desktop
    const target = resolveSetupTarget("claude-desktop", { home: "/tmp/home", platform: "darwin" });
    // Then: configPath is under Library/Application Support/Claude
    expect(target.configPath).toBe("/tmp/home/Library/Application Support/Claude/claude_desktop_config.json");
  });

  test("rejects 'claude-desktop' on non-darwin platforms", () => {
    // Given: Linux platform
    // When/Then: resolution throws ValidationError
    expect(() => resolveSetupTarget("claude-desktop", { home: "/tmp/home", platform: "linux" })).toThrow(
      ValidationError,
    );
  });

  test("rejects unknown target names", () => {
    // Given/When/Then
    expect(() => resolveSetupTarget("vscode", { home: "/tmp/home" })).toThrow(ValidationError);
  });
});

// ---------------------------------------------------------------------------
// registerMcpServer
// ---------------------------------------------------------------------------

describe("registerMcpServer", () => {
  test("creates config file with mcpServers.akiflow when file is absent", async () => {
    // Given: no config file exists
    const configPath = join(home, "nested", "mcp.json");

    // When: registering the MCP server
    const result = await registerMcpServer(configPath, AKIFLOW_MCP_ENTRY, rejectingConfirm());

    // Then: file is created with akiflow entry and parent dir is auto-created
    expect(result.state).toBe("added");
    const written = JSON.parse(await readFile(configPath, "utf-8"));
    expect(written).toEqual({
      mcpServers: { akiflow: { command: "af", args: ["--mcp"] } },
    });
  });

  test("preserves existing keys when config lacks mcpServers", async () => {
    // Given: a config with unrelated fields but no mcpServers
    const configPath = join(home, ".claude.json");
    await writeFile(configPath, JSON.stringify({ theme: "dark", telemetry: { enabled: false } }, null, 2), "utf-8");

    // When: registering
    const result = await registerMcpServer(configPath, AKIFLOW_MCP_ENTRY, rejectingConfirm());

    // Then: unrelated fields are kept and mcpServers.akiflow is added
    expect(result.state).toBe("added");
    const written = JSON.parse(await readFile(configPath, "utf-8"));
    expect(written).toEqual({
      theme: "dark",
      telemetry: { enabled: false },
      mcpServers: { akiflow: { command: "af", args: ["--mcp"] } },
    });
  });

  test("returns 'already' when identical akiflow entry exists", async () => {
    // Given: file already contains the exact akiflow entry
    const configPath = join(home, ".claude.json");
    const original = { mcpServers: { akiflow: { command: "af", args: ["--mcp"] } } };
    await writeFile(configPath, JSON.stringify(original), "utf-8");

    // When: registering again
    const result = await registerMcpServer(configPath, AKIFLOW_MCP_ENTRY, rejectingConfirm());

    // Then: state is 'already' and file is unchanged
    expect(result.state).toBe("already");
    const written = await readFile(configPath, "utf-8");
    expect(JSON.parse(written)).toEqual(original);
  });

  test("asks for confirmation and overwrites when akiflow entry differs (accept)", async () => {
    // Given: a conflicting akiflow entry
    const configPath = join(home, ".claude.json");
    const existing = { mcpServers: { akiflow: { command: "node", args: ["/old/path"] } } };
    await writeFile(configPath, JSON.stringify(existing), "utf-8");

    // When: registering with confirm=yes
    const result = await registerMcpServer(configPath, AKIFLOW_MCP_ENTRY, yesConfirm());

    // Then: state is 'updated' and file contains the new entry
    expect(result.state).toBe("updated");
    expect(result.existing).toEqual({ command: "node", args: ["/old/path"] });
    const written = JSON.parse(await readFile(configPath, "utf-8"));
    expect(written.mcpServers.akiflow).toEqual({ command: "af", args: ["--mcp"] });
  });

  test("preserves original config when user rejects overwrite", async () => {
    // Given: a conflicting akiflow entry
    const configPath = join(home, ".claude.json");
    const existing = { mcpServers: { akiflow: { command: "node", args: ["/old"] }, other: { command: "x" } } };
    await writeFile(configPath, JSON.stringify(existing), "utf-8");

    // When: registering with confirm=no
    const result = await registerMcpServer(configPath, AKIFLOW_MCP_ENTRY, noConfirm());

    // Then: state is 'cancelled' and file is untouched
    expect(result.state).toBe("cancelled");
    const written = JSON.parse(await readFile(configPath, "utf-8"));
    expect(written).toEqual(existing);
  });

  test("returns 'invalid-json' without clobbering file on parse failure", async () => {
    // Given: corrupted JSON content
    const configPath = join(home, ".claude.json");
    const corrupted = "{ not json ";
    await writeFile(configPath, corrupted, "utf-8");

    // When: attempting to register
    const result = await registerMcpServer(configPath, AKIFLOW_MCP_ENTRY, rejectingConfirm());

    // Then: state is 'invalid-json' and original bytes remain
    expect(result.state).toBe("invalid-json");
    expect(await readFile(configPath, "utf-8")).toBe(corrupted);
  });

  test("treats empty file as empty object and adds mcpServers.akiflow", async () => {
    // Given: an empty config file
    const configPath = join(home, ".claude.json");
    await writeFile(configPath, "", "utf-8");

    // When: registering
    const result = await registerMcpServer(configPath, AKIFLOW_MCP_ENTRY, rejectingConfirm());

    // Then: akiflow entry is added
    expect(result.state).toBe("added");
    const written = JSON.parse(await readFile(configPath, "utf-8"));
    expect(written.mcpServers.akiflow).toEqual({ command: "af", args: ["--mcp"] });
  });
});

describe("registerMcpServer — http entry", () => {
  test("writes the Claude Code http shape with the bearer header", async () => {
    // Given: no config yet
    const configPath = join(home, ".claude.json");

    // When: registering an http entry
    const result = await registerMcpServer(configPath, buildHttpEntry("tok", 7823), rejectingConfirm());

    // Then: entry matches Claude Code's { type, url, headers } format
    expect(result.state).toBe("added");
    const written = JSON.parse(await readFile(configPath, "utf-8"));
    expect(written.mcpServers.akiflow).toEqual({
      type: "http",
      url: "http://127.0.0.1:7823/mcp",
      headers: { Authorization: "Bearer tok" },
    });
  });

  test("switching an existing stdio entry to http asks before overwriting", async () => {
    // Given: the stdio entry from a previous setup
    const configPath = join(home, ".claude.json");
    await writeFile(configPath, JSON.stringify({ mcpServers: { akiflow: { command: "af", args: ["--mcp"] } } }));
    let asked = false;

    // When: registering http with confirm=yes
    const result = await registerMcpServer(configPath, buildHttpEntry("tok", 7823), async () => {
      asked = true;
      return true;
    });

    // Then: confirmed and replaced
    expect(asked).toBe(true);
    expect(result.state).toBe("updated");
    const written = JSON.parse(await readFile(configPath, "utf-8"));
    expect(written.mcpServers.akiflow.type).toBe("http");
  });

  test("strips group/other bits from an existing config because it now holds the token", async () => {
    // Given: a group-readable config with the stdio entry
    const configPath = join(home, ".claude.json");
    await writeFile(configPath, JSON.stringify({ mcpServers: {} }));
    await chmod(configPath, 0o664);

    // When: registering the http entry
    await registerMcpServer(configPath, buildHttpEntry("tok", 7823), rejectingConfirm());

    // Then: owner-only
    expect((await stat(configPath)).mode & 0o777).toBe(0o600);
  });

  test("stdio registration preserves the existing file mode", async () => {
    // Given: a config with a custom mode
    const configPath = join(home, ".claude.json");
    await writeFile(configPath, "{}");
    await chmod(configPath, 0o640);

    // When: registering the stdio entry
    await registerMcpServer(configPath, AKIFLOW_MCP_ENTRY, rejectingConfirm());

    // Then: mode unchanged rather than reset by the tmp-file rename
    expect((await stat(configPath)).mode & 0o777).toBe(0o640);
  });

  test("identical http entry → 'already', a rotated token → differs", async () => {
    // Given: an http entry already registered
    const configPath = join(home, ".claude.json");
    await registerMcpServer(configPath, buildHttpEntry("tok", 7823), rejectingConfirm());

    // When: registering the same entry, then one with a different token
    const same = await registerMcpServer(configPath, buildHttpEntry("tok", 7823), rejectingConfirm());
    const rotated = await registerMcpServer(configPath, buildHttpEntry("new-tok", 7823), noConfirm());

    // Then: same is a no-op, rotated needs confirmation
    expect(same.state).toBe("already");
    expect(rotated.state).toBe("cancelled");
  });

  test("the overwrite prompt hides the old bearer token", async () => {
    // Given: an http entry whose token no longer matches
    const configPath = join(home, ".claude.json");
    await registerMcpServer(configPath, buildHttpEntry("old-secret", 7823), rejectingConfirm());
    let prompt = "";

    // When: registering the new token and declining
    await registerMcpServer(configPath, buildHttpEntry("new-tok", 7823), async (message) => {
      prompt = message;
      return false;
    });

    // Then: the header is named, its value is not
    expect(prompt).toContain('"Authorization": "<redacted>"');
    expect(prompt).toContain('"url": "http://127.0.0.1:7823/mcp"');
    expect(prompt).not.toContain("old-secret");
  });

  test("the overwrite prompt hides env values of a custom stdio entry", async () => {
    // Given: a hand-edited stdio entry carrying a secret in env
    const configPath = join(home, ".claude.json");
    await writeFile(
      configPath,
      JSON.stringify({ mcpServers: { akiflow: { command: "af", args: ["--mcp"], env: { AF_TOKEN: "s3cret" } } } }),
    );
    let prompt = "";

    // When: switching to http and declining
    await registerMcpServer(configPath, buildHttpEntry("tok", 7823), async (message) => {
      prompt = message;
      return false;
    });

    // Then: the command stays readable, the env value does not appear
    expect(prompt).toContain('"command": "af"');
    expect(prompt).toContain('"AF_TOKEN": "<redacted>"');
    expect(prompt).not.toContain("s3cret");
  });
});

// ---------------------------------------------------------------------------
// Claude Code http entry — headersHelper instead of the token (ADR-0022)
// ---------------------------------------------------------------------------

const BUN = "/opt/mise/installs/bun/latest/bin/bun";
const AF_SCRIPT = "/opt/af/node_modules/akiflow-toolkit/dist/index.js";

function scriptRuntime(): ServiceRuntime {
  return {
    execPath: "/opt/mise/installs/bun/1.4.5/bin/bun",
    argv: ["/opt/mise/installs/bun/1.4.5/bin/bun", AF_SCRIPT, "setup", "claude-code", "--http"],
    cwd: "/work",
    which: (bin) => (bin === "bun" ? BUN : null),
    realpath: () => null,
  };
}

function compiledRuntime(): ServiceRuntime {
  return {
    execPath: "/usr/local/bin/af",
    argv: ["/usr/local/bin/af", "/$bunfs/root/af", "setup"],
    cwd: "/work",
    which: () => null,
    realpath: () => null,
  };
}

async function shellWords(command: string): Promise<string[]> {
  const proc = Bun.spawn(["/bin/sh", "-c", `printf '%s\\n' ${command}`], { stdout: "pipe" });
  return (await new Response(proc.stdout).text()).trimEnd().split("\n");
}

describe("buildAuthHelperCommand", () => {
  test("runs the script with the bun isolation flags and a pinned config dir", () => {
    // Given/When: the command for a script install
    const command = buildAuthHelperCommand(scriptRuntime(), "/home/me/.config/akiflow");

    // Then: every word is quoted, the env pins AF_CONFIG_DIR and bun skips cwd config
    expect(command).toBe(
      [
        "'/usr/bin/env'",
        "'AF_CONFIG_DIR=/home/me/.config/akiflow'",
        `'${BUN}'`,
        ...BUN_RUN_FLAGS.map((flag) => `'${flag}'`),
        `'${AF_SCRIPT}'`,
        "'mcp'",
        "'auth-header'",
      ].join(" "),
    );
  });

  test("a compiled binary runs itself", () => {
    // Given/When
    const command = buildAuthHelperCommand(compiledRuntime(), "/home/me/.config/akiflow");

    // Then
    expect(command).toBe(
      "'/usr/bin/env' 'AF_CONFIG_DIR=/home/me/.config/akiflow' '/usr/local/bin/af' 'mcp' 'auth-header'",
    );
  });

  test("the shell gets every argument back intact, quotes and spaces included", async () => {
    // Given: a config dir no shell would leave alone unquoted
    const configDir = "/tmp/it's a $HOME `dir`";

    // When: a POSIX shell splits the command
    const words = await shellWords(buildAuthHelperCommand(compiledRuntime(), configDir));

    // Then: the dir arrives as one literal word
    expect(words).toEqual(["/usr/bin/env", `AF_CONFIG_DIR=${configDir}`, "/usr/local/bin/af", "mcp", "auth-header"]);
  });

  test("a relative config dir is pinned as an absolute path", () => {
    // Given/When: Claude Code runs the helper from ~/.claude, not from here
    const command = buildAuthHelperCommand(compiledRuntime(), "rel/config");

    // Then
    expect(command).toContain(`'AF_CONFIG_DIR=${join(process.cwd(), "rel/config")}'`);
  });
});

describe("registerMcpServer — headersHelper entry", () => {
  const HELPER = "'/usr/bin/env' 'AF_CONFIG_DIR=/x' '/usr/local/bin/af' 'mcp' 'auth-header'";

  test("writes type, url and headersHelper, and no headers", async () => {
    // Given: no config yet
    const configPath = join(home, ".claude.json");

    // When
    const result = await registerMcpServer(configPath, buildHttpHelperEntry(HELPER, 7823), rejectingConfirm());

    // Then
    expect(result.state).toBe("added");
    const written = JSON.parse(await readFile(configPath, "utf-8"));
    expect(written.mcpServers.akiflow).toEqual({
      type: "http",
      url: "http://127.0.0.1:7823/mcp",
      headersHelper: HELPER,
    });
  });

  test("keeps the file mode, since the entry holds no secret", async () => {
    // Given: a config with a custom mode
    const configPath = join(home, ".claude.json");
    await writeFile(configPath, "{}");
    await chmod(configPath, 0o640);

    // When
    await registerMcpServer(configPath, buildHttpHelperEntry(HELPER, 7823), rejectingConfirm());

    // Then
    expect((await stat(configPath)).mode & 0o777).toBe(0o640);
  });

  test("a leftover static Authorization header makes the entry differ and is dropped", async () => {
    // Given: the same helper, but the old token header still in place
    const configPath = join(home, ".claude.json");
    const stale = {
      type: "http",
      url: "http://127.0.0.1:7823/mcp",
      headersHelper: HELPER,
      headers: { Authorization: "Bearer old-secret" },
    };
    await writeFile(configPath, JSON.stringify({ mcpServers: { akiflow: stale } }));

    // When
    const result = await registerMcpServer(configPath, buildHttpHelperEntry(HELPER, 7823), yesConfirm());

    // Then
    expect(result.state).toBe("updated");
    const written = await readFile(configPath, "utf-8");
    expect(JSON.parse(written).mcpServers.akiflow.headers).toBeUndefined();
    expect(written).not.toContain("old-secret");
  });

  test("an identical helper entry is 'already' registered", async () => {
    // Given
    const configPath = join(home, ".claude.json");
    await registerMcpServer(configPath, buildHttpHelperEntry(HELPER, 7823), rejectingConfirm());

    // When/Then
    const again = await registerMcpServer(configPath, buildHttpHelperEntry(HELPER, 7823), rejectingConfirm());
    expect(again.state).toBe("already");
  });

  test("the prompt for replacing a static-token entry hides the token", async () => {
    // Given: the static-header entry an older setup wrote
    const configPath = join(home, ".claude.json");
    await registerMcpServer(configPath, buildHttpEntry("old-secret", 7823), rejectingConfirm());
    let prompt = "";

    // When: switching to the helper and declining
    await registerMcpServer(configPath, buildHttpHelperEntry(HELPER, 7823), async (message) => {
      prompt = message;
      return false;
    });

    // Then
    expect(prompt).toContain('"Authorization": "<redacted>"');
    expect(prompt).toContain("headersHelper");
    expect(prompt).not.toContain("old-secret");
  });

  test("the prompt hides a hand-written headersHelper, which may inline a secret", async () => {
    // Given: a custom helper with a token in its command
    const configPath = join(home, ".claude.json");
    const custom = { type: "http", url: "http://127.0.0.1:7823/mcp", headersHelper: "echo inline-s3cret" };
    await writeFile(configPath, JSON.stringify({ mcpServers: { akiflow: custom } }));
    let prompt = "";

    // When
    await registerMcpServer(configPath, buildHttpHelperEntry(HELPER, 7823), async (message) => {
      prompt = message;
      return false;
    });

    // Then
    expect(prompt).toContain('"headersHelper": "<redacted>"');
    expect(prompt).not.toContain("inline-s3cret");
  });
});

describe("af setup claude-code --http", () => {
  function setupCommand(stream: CliWriter, runtime: ServiceRuntime, confirm: ConfirmPrompt = rejectingConfirm()) {
    return createSetupCommand(createComponents(), {
      home,
      platform: "darwin",
      stdout: stream,
      confirm,
      probe: async () => false,
      runtime,
    });
  }

  test("writes a headersHelper entry without any token", async () => {
    // Given: a script install of af
    const { stream } = createCapturingStream();

    // When
    await runCommand(setupCommand(stream, scriptRuntime()), { rawArgs: ["claude-code", "--http"] });

    // Then: the helper runs af through bun with the isolation flags and the pinned dir
    const raw = await readFile(join(home, ".claude.json"), "utf-8");
    const entry = JSON.parse(raw).mcpServers.akiflow;
    expect(entry.type).toBe("http");
    expect(entry.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(entry.headers).toBeUndefined();
    expect(entry.headersHelper).toBe(buildAuthHelperCommand(scriptRuntime(), home));
    for (const flag of BUN_RUN_FLAGS) expect(entry.headersHelper).toContain(`'${flag}'`);
    expect(entry.headersHelper).toContain(`'AF_CONFIG_DIR=${home}'`);
    expect(entry.headersHelper).toContain("'mcp' 'auth-header'");
    expect(raw).not.toContain("Bearer");
  });

  test("a compiled binary is written as the helper program", async () => {
    // Given/When
    const { stream } = createCapturingStream();
    await runCommand(setupCommand(stream, compiledRuntime()), { rawArgs: ["claude-code", "--http"] });

    // Then
    const entry = JSON.parse(await readFile(join(home, ".claude.json"), "utf-8")).mcpServers.akiflow;
    expect(entry.headersHelper).toContain("'/usr/local/bin/af' 'mcp' 'auth-header'");
    expect(entry.headersHelper).toContain(`'AF_CONFIG_DIR=${home}'`);
  });

  test("replacing a static-token entry suggests rotating the token", async () => {
    // Given: the entry an older 'af setup claude-code --http' wrote
    await registerMcpServer(join(home, ".claude.json"), buildHttpEntry("old-secret"), rejectingConfirm());
    const { stream, chunks } = createCapturingStream();

    // When
    await runCommand(setupCommand(stream, compiledRuntime(), yesConfirm()), { rawArgs: ["claude-code", "--http"] });

    // Then
    const output = chunks.join("");
    expect(output).toContain("Updated akiflow MCP server");
    expect(output).toContain("af service rotate-token");
    expect(output).not.toContain("old-secret");
  });

  test("stdio setup leaves the token alone and does not suggest rotation", async () => {
    // Given/When
    const { stream, chunks } = createCapturingStream();
    await runCommand(setupCommand(stream, compiledRuntime()), { rawArgs: ["claude-code"] });

    // Then
    expect(JSON.parse(await readFile(join(home, ".claude.json"), "utf-8")).mcpServers.akiflow).toEqual({
      command: "af",
      args: ["--mcp"],
    });
    expect(chunks.join("")).not.toContain("rotate-token");
  });
});

// ---------------------------------------------------------------------------
// runSetupTarget — user-visible output
// ---------------------------------------------------------------------------

describe("runSetupTarget", () => {
  test("prints success message including target + auth status on first add", async () => {
    // Given: a fresh home with no config and an authenticated service
    const target = resolveSetupTarget("claude-code", { home, platform: "linux" });
    const components: SetupCommandComponents = {
      authService: {
        async getStatus(): Promise<AuthStatus> {
          return {
            isAuthenticated: true,
            expiresAt: Date.now() + 60_000,
            source: "indexeddb",
            isExpired: false,
          };
        },
      },
      logger: createSilentLogger(),
      config: { configDir: home },
    };
    const { stream, chunks } = createCapturingStream();

    // When: running the setup target
    await runSetupTarget(target, components, stream, rejectingConfirm());

    // Then: output contains ✓ Registered, the config path, and an active auth line
    const output = chunks.join("");
    expect(output).toContain("Registered akiflow MCP server");
    expect(output).toContain(target.configPath);
    expect(output).toContain("Auth status: active");
    expect(output).toContain("Next: restart Claude Code");
  });

  test("throws ValidationError when config file has invalid JSON", async () => {
    // Given: a corrupted file at the target path
    const target = resolveSetupTarget("claude-code", { home, platform: "linux" });
    await writeFile(target.configPath, "{oops", "utf-8");
    const components = createComponents();
    const { stream } = createCapturingStream();

    // When/Then: running rejects with ValidationError
    await expect(runSetupTarget(target, components, stream, rejectingConfirm())).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  test("reports 'Already registered' and does not rewrite file on identical entry", async () => {
    // Given: the target already contains the canonical akiflow entry
    const target = resolveSetupTarget("cursor", { home, platform: "linux" });
    const original = { mcpServers: { akiflow: { command: "af", args: ["--mcp"] } } };
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(home, ".cursor"), { recursive: true });
    await writeFile(target.configPath, JSON.stringify(original, null, 2), "utf-8");
    const components = createComponents();
    const { stream, chunks } = createCapturingStream();

    // When: running
    await runSetupTarget(target, components, stream, rejectingConfirm());

    // Then: stdout says "Already registered" and file content is unchanged
    expect(chunks.join("")).toContain("Already registered");
    const written = await readFile(target.configPath, "utf-8");
    expect(JSON.parse(written)).toEqual(original);
  });

  test("prints 'Cancelled' message when user declines overwrite", async () => {
    // Given: a differing akiflow entry
    const target = resolveSetupTarget("claude-code", { home, platform: "linux" });
    const existing = { mcpServers: { akiflow: { command: "other", args: [] } } };
    await writeFile(target.configPath, JSON.stringify(existing), "utf-8");
    const components = createComponents();
    const { stream, chunks } = createCapturingStream();

    // When: running with confirm=no
    await runSetupTarget(target, components, stream, noConfirm());

    // Then: stdout says "Cancelled" and file stays the same
    expect(chunks.join("")).toContain("Cancelled");
    expect(JSON.parse(await readFile(target.configPath, "utf-8"))).toEqual(existing);
  });
});

// ---------------------------------------------------------------------------
// createSetupCommand — routing through citty subCommands
// ---------------------------------------------------------------------------

describe("createSetupCommand", () => {
  test("exposes the three target subcommands", () => {
    // Given: a setup command with a stubbed home
    const cmd = createSetupCommand(createComponents(), {
      home,
      platform: "darwin",
      stdout: createCapturingStream().stream,
      confirm: yesConfirm(),
    });

    // When: inspecting command metadata (citty returns { subCommands })
    const subCommands = (cmd as { subCommands?: Record<string, unknown> }).subCommands ?? {};

    // Then: subCommands object contains claude-code, cursor, claude-desktop
    expect(Object.keys(subCommands).sort()).toEqual(["claude-code", "claude-desktop", "cursor"]);
  });
});

// ---------------------------------------------------------------------------
// formatAuthStatus
// ---------------------------------------------------------------------------

describe("formatAuthStatus", () => {
  test("reports 'not authenticated' for an empty status", () => {
    // Given/When/Then
    expect(
      formatAuthStatus({
        isAuthenticated: false,
        expiresAt: null,
        source: null,
        isExpired: false,
      }),
    ).toContain("not authenticated");
  });

  test("reports 'expired' when the stored credentials are past expiry", () => {
    // Given/When/Then
    expect(
      formatAuthStatus({
        isAuthenticated: false,
        expiresAt: 1000,
        source: "manual",
        isExpired: true,
      }),
    ).toContain("expired");
  });

  test("reports 'active' on a valid session", () => {
    // Given/When/Then
    expect(
      formatAuthStatus({
        isAuthenticated: true,
        expiresAt: Date.now() + 60_000,
        source: "indexeddb",
        isExpired: false,
      }),
    ).toBe("active");
  });
});

// ---------------------------------------------------------------------------
// runSetupTarget — http server reachability hint
// ---------------------------------------------------------------------------

describe("runSetupTarget — http server hint", () => {
  test("points at 'af service install' when nothing answers at the url", async () => {
    // Given: no server listening
    const target = resolveSetupTarget("claude-code", { home, platform: "darwin" });
    const { stream, chunks } = createCapturingStream();

    // When: registering the http entry
    await runSetupTarget(
      target,
      createComponents(),
      stream,
      rejectingConfirm(),
      buildHttpEntry("tok"),
      async () => false,
    );

    // Then: the output tells the user how to start the server
    const output = chunks.join("");
    expect(output).toContain("Nothing answers at http://127.0.0.1:7823/mcp");
    expect(output).toContain("af service install");
  });

  test("confirms a running server, also when the entry was already registered", async () => {
    // Given: the http entry already registered and a server answering
    const target = resolveSetupTarget("claude-code", { home, platform: "darwin" });
    await registerMcpServer(target.configPath, buildHttpEntry("tok"), rejectingConfirm());
    const { stream, chunks } = createCapturingStream();

    // When: running setup again
    await runSetupTarget(
      target,
      createComponents(),
      stream,
      rejectingConfirm(),
      buildHttpEntry("tok"),
      async () => true,
    );

    // Then: it reports the server as up and does not suggest installing it
    const output = chunks.join("");
    expect(output).toContain("Already registered");
    expect(output).toContain("The HTTP server is up");
    expect(output).not.toContain("af service install");
  });

  test("stdio entries skip the probe", async () => {
    // Given: a probe that must not run
    const target = resolveSetupTarget("claude-code", { home, platform: "darwin" });
    const { stream } = createCapturingStream();

    // When / Then: registering stdio never probes
    await runSetupTarget(target, createComponents(), stream, rejectingConfirm(), AKIFLOW_MCP_ENTRY, async () => {
      throw new Error("probe should not run for stdio");
    });
  });
});
