import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUN_RUN_FLAGS,
  buildServiceSpec,
  type CliWriter,
  type CommandResult,
  type CommandRunner,
  createLaunchdBackend,
  createServiceCommand,
  createSystemdBackend,
  installService,
  LAUNCHER_NAME,
  renderLaunchdPlist,
  renderLauncherScript,
  renderSystemdUnit,
  resolveServiceBackend,
  resolveServiceProgram,
  restartService,
  rotateServiceToken,
  SERVICE_LABEL,
  type ServiceBackend,
  type ServiceContext,
  ServiceError,
  type ServiceRuntime,
  serviceStatus,
  uninstallService,
} from "@cli/commands/service.ts";

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

const UID = 501;
const TARGET = `gui/${UID}/${SERVICE_LABEL}`;

const BUN_LINK = "/opt/mise/installs/bun/latest/bin/bun";
const AF_LINK = "/opt/mise/installs/af/latest/bin/af";
const AF_SCRIPT = "/opt/mise/installs/af/1.9.0/node_modules/akiflow-toolkit/dist/index.js";

const scriptOf = (program: readonly string[]) => program[1 + BUN_RUN_FLAGS.length];

function scriptRuntime(overrides: Partial<ServiceRuntime> = {}): ServiceRuntime {
  const onPath: Record<string, string> = { bun: BUN_LINK, af: AF_LINK };
  return {
    execPath: "/opt/mise/installs/bun/1.4.5/bin/bun",
    // Bun hands the script over by its resolved path, not the PATH link that started it.
    argv: ["/opt/mise/installs/bun/1.4.5/bin/bun", AF_SCRIPT, "service", "install"],
    cwd: "/work",
    which: (bin) => onPath[bin] ?? null,
    realpath: (path) => (path === AF_LINK ? AF_SCRIPT : path),
    ...overrides,
  };
}

function capture(): { stream: CliWriter; text: () => string } {
  const chunks: string[] = [];
  return {
    stream: {
      write(chunk: string) {
        chunks.push(chunk);
        return true;
      },
    },
    text: () => chunks.join(""),
  };
}

/** Simulates launchctl/systemctl: tracks whether the job is loaded and whether the port answers. */
class FakeSystem {
  calls: string[] = [];
  loaded = false;
  listening = false;
  failOn: string | null = null;

  readonly run: CommandRunner = async (cmd) => {
    const line = cmd.join(" ");
    this.calls.push(line);
    const ok: CommandResult = { code: 0, stdout: "", stderr: "" };
    if (this.failOn && line.includes(this.failOn)) return { code: 5, stdout: "", stderr: "Input/output error" };
    if (line.startsWith("launchctl print") || line.includes("is-active")) return { ...ok, code: this.loaded ? 0 : 3 };
    if (line.startsWith("launchctl bootstrap") || line.includes("enable --now")) {
      this.loaded = true;
      this.listening = true;
    }
    if (line.startsWith("launchctl bootout") || line.includes("disable --now")) {
      if (!this.loaded) return { code: 3, stdout: "", stderr: "Could not find service" };
      this.loaded = false;
      this.listening = false;
    }
    return ok;
  };

  readonly probe = async () => this.listening;
}

let home: string;
let configDir: string;
let sys: FakeSystem;
let out: ReturnType<typeof capture>;

function launchdContext(env: NodeJS.ProcessEnv = {}): ServiceContext {
  return context(createLaunchdBackend(home, UID, sys.run), env);
}

function context(backend: ServiceBackend, env: NodeJS.ProcessEnv = {}): ServiceContext {
  return {
    configDir,
    stdout: out.stream,
    env,
    runtime: scriptRuntime(),
    backend,
    probe: sys.probe,
    sleep: async () => {},
  };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "af-service-"));
  configDir = join(home, ".config", "akiflow");
  sys = new FakeSystem();
  out = capture();
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Program and spec resolution
// ---------------------------------------------------------------------------

describe("resolveServiceProgram", () => {
  test("script install runs the PATH af link with the PATH bun, not the versioned paths", () => {
    expect(resolveServiceProgram(scriptRuntime())).toEqual([BUN_LINK, ...BUN_RUN_FLAGS, AF_LINK, "--mcp", "--http"]);
  });

  test("keeps the running script when the af on PATH is another file", () => {
    const rt = scriptRuntime({ which: (bin) => (bin === "af" ? "/home/u/.local/share/mise/shims/af" : BUN_LINK) });
    expect(scriptOf(resolveServiceProgram(rt))).toBe(AF_SCRIPT);
  });

  test("keeps the running script when neither path resolves", () => {
    const rt = scriptRuntime({ argv: ["bun", "/gone/index.js"], realpath: () => null });
    expect(scriptOf(resolveServiceProgram(rt))).toBe("/gone/index.js");
  });

  test("a mise shim on PATH falls back to execPath", () => {
    const rt = scriptRuntime({ which: (bin) => (bin === "bun" ? "/home/u/.local/share/mise/shims/bun" : null) });
    expect(resolveServiceProgram(rt)[0]).toBe("/opt/mise/installs/bun/1.4.5/bin/bun");
  });

  test("no bun on PATH falls back to execPath", () => {
    expect(resolveServiceProgram(scriptRuntime({ which: () => null }))[0]).toBe("/opt/mise/installs/bun/1.4.5/bin/bun");
  });

  test("a relative entry is resolved against cwd", () => {
    const rt = scriptRuntime({ argv: ["bun", "src/index.ts"] });
    expect(scriptOf(resolveServiceProgram(rt))).toBe("/work/src/index.ts");
  });

  test("a compiled binary runs itself", () => {
    const rt = scriptRuntime({ execPath: "/usr/local/bin/af", argv: ["bun", "/$bunfs/root/af", "service"] });
    expect(resolveServiceProgram(rt)).toEqual(["/usr/local/bin/af", "--mcp", "--http"]);
  });
});

describe("buildServiceSpec", () => {
  test("pins the config dir and logs at info", () => {
    const spec = buildServiceSpec(scriptRuntime(), "/cfg/akiflow", {});
    expect(spec.env).toEqual({ LOG_LEVEL: "info", AF_CONFIG_DIR: "/cfg/akiflow" });
    expect(spec.url).toBe("http://127.0.0.1:7823/mcp");
  });

  test("carries a custom port into the service and the url", () => {
    const spec = buildServiceSpec(scriptRuntime(), "/cfg", { AF_MCP_HTTP_PORT: "7900" });
    expect(spec.env.AF_MCP_HTTP_PORT).toBe("7900");
    expect(spec.url).toBe("http://127.0.0.1:7900/mcp");
  });
});

describe("unit rendering", () => {
  const spec = {
    program: ["/Users/a&b/bun", "/opt/af", "--mcp", "--http"],
    env: { LOG_LEVEL: "info", AF_CONFIG_DIR: "/cfg/100%/$HOME" },
    url: "http://127.0.0.1:7823/mcp",
  };

  test("launchd plist runs the launcher, escapes XML and restarts only after a failed exit", () => {
    const plist = renderLaunchdPlist(spec, "/Users/a&b/akiflow-mcp", "/logs/af.log");
    expect(plist).toContain("<array>\n    <string>/Users/a&amp;b/akiflow-mcp</string>\n  </array>");
    expect(plist).not.toContain("bun");
    expect(plist).toContain(`<string>${SERVICE_LABEL}</string>`);
    expect(plist).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(plist).toContain("<key>SuccessfulExit</key>\n    <false/>");
    expect(plist).toContain("<key>AF_CONFIG_DIR</key>\n    <string>/cfg/100%/$HOME</string>");
  });

  test("launcher execs the program with every argument intact", async () => {
    const launcher = join(home, LAUNCHER_NAME);
    await writeFile(launcher, renderLauncherScript({ ...spec, program: ["/bin/echo", "it's", "a b", "$HOME"] }));

    const proc = Bun.spawn(["/bin/sh", launcher], { stdout: "pipe" });
    expect(await new Response(proc.stdout).text()).toBe("it's a b $HOME\n");
    expect(await proc.exited).toBe(0);
  });

  test("systemd unit quotes arguments and escapes specifiers", () => {
    const unit = renderSystemdUnit(spec);
    expect(unit).toContain('ExecStart="/Users/a&b/bun" "/opt/af" "--mcp" "--http"');
    expect(unit).toContain('Environment="AF_CONFIG_DIR=/cfg/100%%/$HOME"');
    expect(unit).toContain("Restart=on-failure");
  });

  test("systemd ExecStart doubles $ so it is not expanded", () => {
    const unit = renderSystemdUnit({ ...spec, program: ["/opt/$x/bun"] });
    expect(unit).toContain('ExecStart="/opt/$$x/bun"');
  });
});

describe("resolveServiceBackend", () => {
  test("rejects platforms without launchd or systemd", () => {
    expect(() => resolveServiceBackend("win32", home, {}, UID, sys.run)).toThrow(ServiceError);
  });
});

// ---------------------------------------------------------------------------
// launchd lifecycle
// ---------------------------------------------------------------------------

describe("installService — launchd", () => {
  test("fresh install writes the plist, bootstraps it and creates the shared token", async () => {
    await installService(launchdContext());

    const plistPath = join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);
    const launcherPath = join(home, "Library", "Application Support", "akiflow-toolkit", LAUNCHER_NAME);
    const plist = await readFile(plistPath, "utf-8");
    expect(plist).toContain(`<string>${launcherPath}</string>`);
    expect(plist).toContain(`<string>${configDir}</string>`);
    expect(await readFile(launcherPath, "utf-8")).toContain(
      `exec '${BUN_LINK}' '--no-env-file' '--config=/dev/null' '${AF_LINK}' '--mcp' '--http'`,
    );
    expect((await stat(launcherPath)).mode & 0o777).toBe(0o755);
    expect(out.text()).toContain(`background item "${LAUNCHER_NAME}"`);
    expect(sys.calls).toEqual([`launchctl print ${TARGET}`, `launchctl bootstrap gui/${UID} ${plistPath}`]);
    expect((await stat(join(configDir, "mcp-http-token"))).isFile()).toBe(true);
    expect(out.text()).toContain("http://127.0.0.1:7823/mcp (reachable)");
    expect(out.text()).toContain("af setup claude-code --http");
  });

  test("refuses when another process already serves the port", async () => {
    sys.listening = true;

    await expect(installService(launchdContext())).rejects.toBeInstanceOf(ServiceError);
    expect(sys.calls.some((c) => c.startsWith("launchctl bootstrap"))).toBe(false);
    await expect(stat(join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`))).rejects.toThrow();
  });

  test("reinstall boots the old job out before bootstrapping the new one", async () => {
    sys.loaded = true;
    sys.listening = true;

    await installService(launchdContext());

    const bootout = sys.calls.indexOf(`launchctl bootout ${TARGET}`);
    const bootstrap = sys.calls.findIndex((c) => c.startsWith("launchctl bootstrap"));
    expect(bootout).toBeGreaterThan(-1);
    expect(bootstrap).toBeGreaterThan(bootout);
  });

  test("warns when the service would run a source checkout", async () => {
    const ctx = launchdContext();
    ctx.runtime = scriptRuntime({ argv: ["bun", "/repo/src/index.ts", "service", "install"] });

    await installService(ctx);

    expect(out.text()).toContain("runs a source checkout");
  });

  test("a failed bootstrap surfaces launchctl's error", async () => {
    sys.failOn = "bootstrap";

    await expect(installService(launchdContext())).rejects.toThrow("Input/output error");
  });

  test("reports a server that never answers instead of claiming success", async () => {
    const ctx = launchdContext();
    ctx.probe = async () => false;

    await installService(ctx);

    expect(out.text()).toContain("not reachable yet");
    expect(out.text()).toContain("did not answer within 5s");
  });
});

describe("uninstallService — launchd", () => {
  test("boots the job out and removes the plist and launcher", async () => {
    await installService(launchdContext());
    sys.calls = [];

    await uninstallService(launchdContext());

    expect(sys.calls).toEqual([`launchctl bootout ${TARGET}`]);
    await expect(stat(join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`))).rejects.toThrow();
    await expect(
      stat(join(home, "Library", "Application Support", "akiflow-toolkit", LAUNCHER_NAME)),
    ).rejects.toThrow();
    expect(out.text()).toContain("af setup claude-code");
  });

  test("is a no-op with a message when nothing is installed", async () => {
    await uninstallService(launchdContext());

    expect(out.text()).toContain("Not installed");
  });
});

describe("restartService — launchd", () => {
  test("fails clearly when the service was never installed", async () => {
    await expect(restartService(launchdContext())).rejects.toThrow("af service install");
  });

  test("kickstarts the installed job", async () => {
    await installService(launchdContext());
    sys.calls = [];

    await restartService(launchdContext());

    expect(sys.calls).toEqual([`launchctl kickstart -k ${TARGET}`]);
    expect(out.text()).toContain("Restarted");
  });
});

describe("rotateServiceToken", () => {
  const tokenPath = () => join(configDir, "mcp-http-token");

  test("replaces the token with a new 0600 file and restarts the installed job", async () => {
    // Given: an installed service with its token
    await installService(launchdContext());
    const before = await readFile(tokenPath(), "utf-8");
    sys.calls = [];

    // When
    await rotateServiceToken(launchdContext());

    // Then: a different owner-only token, no temp file left, and the job restarted
    const after = await readFile(tokenPath(), "utf-8");
    expect(after).not.toBe(before);
    expect(after).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await stat(tokenPath())).mode & 0o777).toBe(0o600);
    expect(await readdir(configDir)).toEqual(["mcp-http-token"]);
    expect(sys.calls).toEqual([`launchctl kickstart -k ${TARGET}`]);
    expect(out.text()).toContain("Restarted");
    expect(out.text()).not.toContain(before);
    expect(out.text()).not.toContain(after);
  });

  test("notes that only static-header clients need the new token", async () => {
    // Given/When
    await installService(launchdContext());
    await rotateServiceToken(launchdContext());

    // Then: a single line for the clients that cannot use headersHelper
    const note = out
      .text()
      .split("\n")
      .filter((line) => line.includes("static header"));
    expect(note).toHaveLength(1);
    expect(note[0]).toContain("Claude Code via headersHelper needs no change");
    expect(note[0]).toContain("Cursor");
    expect(note[0]).toContain("Claude Desktop");
  });

  test("without an installed service it still rotates and says to restart a manual server", async () => {
    // Given: no service, no token yet
    // When
    await rotateServiceToken(launchdContext());

    // Then
    expect((await stat(tokenPath())).mode & 0o777).toBe(0o600);
    expect(sys.calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(out.text()).toContain("not installed");
    expect(out.text()).toContain("af --mcp --http");
  });

  test("is wired as 'af service rotate-token'", () => {
    const cmd = createServiceCommand(
      { logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {} }, config: { configDir } },
      { platform: "darwin", home, run: sys.run, probe: sys.probe, runtime: scriptRuntime() },
    );
    expect(Object.keys((cmd as { subCommands?: Record<string, unknown> }).subCommands ?? {})).toContain("rotate-token");
  });
});

describe("serviceStatus", () => {
  test("shows installed, active and reachable after install", async () => {
    await installService(launchdContext());
    const status = capture();

    await serviceStatus({ ...launchdContext(), stdout: status.stream });

    expect(status.text()).toContain("(installed)");
    expect(status.text()).toContain("State:   active");
    expect(status.text()).toContain("(reachable)");
  });

  test("shows not installed and unreachable before install", async () => {
    await serviceStatus(launchdContext());

    expect(out.text()).toContain("(not installed)");
    expect(out.text()).toContain("State:   inactive");
    expect(out.text()).toContain("(unreachable)");
  });
});

// ---------------------------------------------------------------------------
// systemd lifecycle
// ---------------------------------------------------------------------------

describe("systemd backend", () => {
  test("installs under XDG_CONFIG_HOME and enables the unit", async () => {
    const env = { XDG_CONFIG_HOME: join(home, "xdg") };
    await installService(context(createSystemdBackend(home, env, sys.run), env));

    const unitPath = join(home, "xdg", "systemd", "user", "akiflow-mcp.service");
    expect(await readFile(unitPath, "utf-8")).toContain(
      '"--no-env-file" "--config=/dev/null" "/opt/mise/installs/af/latest/bin/af" "--mcp" "--http"',
    );
    expect(out.text()).toContain("loginctl enable-linger");
    expect(sys.calls).toEqual([
      "systemctl --user is-active --quiet akiflow-mcp.service",
      "systemctl --user daemon-reload",
      "systemctl --user enable --now akiflow-mcp.service",
    ]);
  });

  test("uninstall disables the unit, removes it and reloads systemd", async () => {
    const backend = createSystemdBackend(home, {}, sys.run);
    await installService(context(backend));
    sys.calls = [];

    await uninstallService(context(backend));

    expect(sys.calls).toEqual(["systemctl --user disable --now akiflow-mcp.service", "systemctl --user daemon-reload"]);
    await expect(stat(backend.unitPath)).rejects.toThrow();
  });

  test("an existing unit file is overwritten on reinstall", async () => {
    const backend = createSystemdBackend(home, {}, sys.run);
    await installService(context(backend));
    await writeFile(backend.unitPath, "stale");

    await installService(context(backend));

    expect(await readFile(backend.unitPath, "utf-8")).toContain("[Service]");
  });
});
