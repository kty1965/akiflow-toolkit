// ---------------------------------------------------------------------------
// af service — keep the shared HTTP MCP server (af --mcp --http) running as a
// user service: a launchd agent on macOS, a systemd user unit on Linux.
// Subcommands: `af service install|uninstall|restart|status|rotate-token`
// ---------------------------------------------------------------------------

import { realpathSync } from "node:fs";
import { access, chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { LoggerPort } from "@core/ports/logger-port.ts";
import { MCP_HTTP_DEFAULT_HOST, MCP_HTTP_PATH, resolveMcpHttpPort } from "@mcp/http-server.ts";
import { httpTokenPath, readOrCreateHttpToken, rotateHttpToken } from "@mcp/http-token.ts";
import { defineCommand } from "citty";
import { handleCliError } from "../app.ts";

// Raised for conditions the user fixes themselves; the CLI prints the message as-is
// because AkiflowError's generic userMessage would hide which step failed.
export class ServiceError extends Error {}

export const SERVICE_LABEL = "com.github.kty1965.akiflow-mcp";
export const SYSTEMD_UNIT = "akiflow-mcp.service";
export const LAUNCHER_NAME = "akiflow-mcp";

export interface CliWriter {
  write(chunk: string): boolean;
}

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (cmd: readonly string[]) => Promise<CommandResult>;
export type ServerProbe = (url: string) => Promise<boolean>;

export interface ServiceRuntime {
  execPath: string;
  argv: readonly string[];
  cwd: string;
  which: (bin: string) => string | null;
  realpath: (path: string) => string | null;
}

export interface ServiceSpec {
  readonly program: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly url: string;
}

export interface ServiceCommandComponents {
  logger: LoggerPort;
  config: { configDir: string };
}

export interface ServiceCommandOptions {
  stdout?: CliWriter;
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
  uid?: number;
  runtime?: ServiceRuntime;
  run?: CommandRunner;
  probe?: ServerProbe;
  sleep?: (ms: number) => Promise<void>;
}

export interface ServiceContext {
  configDir: string;
  stdout: CliWriter;
  env: NodeJS.ProcessEnv;
  runtime: ServiceRuntime;
  backend: ServiceBackend;
  probe: ServerProbe;
  sleep: (ms: number) => Promise<void>;
}

export interface ServiceBackend {
  readonly kind: string;
  readonly unitPath: string;
  readonly launcherPath?: string;
  readonly logHint: string;
  readonly installNote?: string;
  render(spec: ServiceSpec): string;
  isLoaded(): Promise<boolean>;
  load(): Promise<void>;
  unload(): Promise<void>;
  afterRemove(): Promise<void>;
  restart(): Promise<void>;
}

const READY_TIMEOUT_MS = 5000;
const POLL_INTERVAL_MS = 200;

// Bun otherwise loads .env and bunfig.toml (including its preload scripts) from the
// working directory; the shebang in src/index.ts passes the same flags for direct runs.
export const BUN_RUN_FLAGS: readonly string[] = ["--no-env-file", "--config=/dev/null"];

// The absolute command line that runs this af with `args`, for launchers that do
// not load the user's shell profile.
export function resolveAfProgram(rt: ServiceRuntime, args: readonly string[]): string[] {
  const entry = rt.argv[1];
  // A `bun build --compile` binary embeds its entry under /$bunfs/ and runs as itself.
  if (!entry || entry.startsWith("/$bunfs/")) return [rt.execPath, ...args];
  // Services start without the user's shell, so a mise shim cannot resolve a tool
  // version there. A PATH hit like mise's bun/latest still beats execPath, which
  // pins the exact bun version and breaks once that version is uninstalled.
  const found = rt.which("bun");
  const bun = found && !found.includes("/shims/") ? found : rt.execPath;
  return [bun, ...BUN_RUN_FLAGS, stableScriptPath(rt, resolve(rt.cwd, entry)), ...args];
}

export function resolveServiceProgram(rt: ServiceRuntime): string[] {
  return resolveAfProgram(rt, ["--mcp", "--http"]);
}

// Bun reports the script by its resolved path, so an af started through mise's
// latest/bin/af arrives as <version>/.../dist/index.js. Keep the PATH link when it
// leads to the same file, so the service follows the next upgrade.
function stableScriptPath(rt: ServiceRuntime, script: string): string {
  const onPath = rt.which("af");
  if (!onPath) return script;
  const real = rt.realpath(script);
  return real !== null && rt.realpath(onPath) === real ? onPath : script;
}

export function buildServiceSpec(rt: ServiceRuntime, configDir: string, env: NodeJS.ProcessEnv): ServiceSpec {
  const port = resolveMcpHttpPort(env);
  // The service does not inherit the shell's XDG_CONFIG_HOME/AF_CONFIG_DIR, so pin
  // the dir that holds auth.json and the token `af setup --http` hands to clients.
  const vars: Record<string, string> = { LOG_LEVEL: "info", AF_CONFIG_DIR: configDir };
  if (env.AF_MCP_HTTP_PORT !== undefined) vars.AF_MCP_HTTP_PORT = String(port);
  return {
    program: resolveServiceProgram(rt),
    env: vars,
    url: `http://${MCP_HTTP_DEFAULT_HOST}:${port}${MCP_HTTP_PATH}`,
  };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function quoteShellArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function renderLauncherScript(spec: ServiceSpec): string {
  return `#!/bin/sh
# Written by 'af service install'. macOS lists background items by this file's name.
exec ${spec.program.map(quoteShellArg).join(" ")}
`;
}

// The plist runs the launcher rather than bun: System Settings names a background
// item after its executable's signer, which for bun is a person, not this tool.
export function renderLaunchdPlist(spec: ServiceSpec, launcherPath: string, logPath: string): string {
  const env = Object.entries(spec.env)
    .map(([key, value]) => `    <key>${escapeXml(key)}</key>\n    <string>${escapeXml(value)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(launcherPath)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${escapeXml(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(logPath)}</string>
</dict>
</plist>
`;
}

// `%` starts a systemd specifier everywhere; `$` expands variables only in ExecStart.
function quoteSystemdArg(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
}

function quoteSystemdEnv(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
}

export function renderSystemdUnit(spec: ServiceSpec): string {
  const env = Object.entries(spec.env)
    .map(([key, value]) => `Environment=${quoteSystemdEnv(`${key}=${value}`)}`)
    .join("\n");
  return `[Unit]
Description=Akiflow MCP server (streamable http, shared by all MCP clients)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${spec.program.map(quoteSystemdArg).join(" ")}
Restart=on-failure
RestartSec=5
${env}

[Install]
WantedBy=default.target
`;
}

async function runChecked(run: CommandRunner, cmd: readonly string[]): Promise<void> {
  const result = await run(cmd);
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new ServiceError(`${cmd.join(" ")} exited with ${result.code}${detail ? `: ${detail}` : ""}`);
  }
}

export function createLaunchdBackend(home: string, uid: number, run: CommandRunner): ServiceBackend {
  const unitPath = join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);
  const launcherPath = join(home, "Library", "Application Support", "akiflow-toolkit", LAUNCHER_NAME);
  const logPath = join(home, "Library", "Logs", "akiflow-mcp.log");
  const domain = `gui/${uid}`;
  const target = `${domain}/${SERVICE_LABEL}`;
  return {
    kind: `launchd agent ${SERVICE_LABEL}`,
    unitPath,
    launcherPath,
    logHint: logPath,
    installNote: `macOS may notify you that a background item "${LAUNCHER_NAME}" was added: that is this server (System Settings > General > Login Items).`,
    render: (spec) => renderLaunchdPlist(spec, launcherPath, logPath),
    isLoaded: async () => (await run(["launchctl", "print", target])).code === 0,
    load: async () => {
      await mkdir(dirname(logPath), { recursive: true });
      await runChecked(run, ["launchctl", "bootstrap", domain, unitPath]);
    },
    unload: async () => {
      await run(["launchctl", "bootout", target]);
    },
    afterRemove: async () => {},
    restart: () => runChecked(run, ["launchctl", "kickstart", "-k", target]),
  };
}

export function createSystemdBackend(home: string, env: NodeJS.ProcessEnv, run: CommandRunner): ServiceBackend {
  const configHome = env.XDG_CONFIG_HOME ?? join(home, ".config");
  const unitPath = join(configHome, "systemd", "user", SYSTEMD_UNIT);
  return {
    kind: `systemd user unit ${SYSTEMD_UNIT}`,
    unitPath,
    logHint: `journalctl --user -u ${SYSTEMD_UNIT} -f`,
    installNote: "User units stop at logout; keep it running with 'loginctl enable-linger $USER'.",
    render: renderSystemdUnit,
    isLoaded: async () => (await run(["systemctl", "--user", "is-active", "--quiet", SYSTEMD_UNIT])).code === 0,
    load: async () => {
      await runChecked(run, ["systemctl", "--user", "daemon-reload"]);
      await runChecked(run, ["systemctl", "--user", "enable", "--now", SYSTEMD_UNIT]);
    },
    unload: async () => {
      await run(["systemctl", "--user", "disable", "--now", SYSTEMD_UNIT]);
    },
    afterRemove: async () => {
      await run(["systemctl", "--user", "daemon-reload"]);
    },
    restart: () => runChecked(run, ["systemctl", "--user", "restart", SYSTEMD_UNIT]),
  };
}

export function resolveServiceBackend(
  platform: NodeJS.Platform,
  home: string,
  env: NodeJS.ProcessEnv,
  uid: number,
  run: CommandRunner,
): ServiceBackend {
  if (platform === "darwin") return createLaunchdBackend(home, uid, run);
  if (platform === "linux") return createSystemdBackend(home, env, run);
  throw new ServiceError(
    `af service supports macOS (launchd) and Linux (systemd), not ${platform}. Run 'af --mcp --http' yourself instead.`,
  );
}

async function waitFor(check: () => Promise<boolean>, sleep: (ms: number) => Promise<void>): Promise<boolean> {
  for (let waited = 0; waited < READY_TIMEOUT_MS; waited += POLL_INTERVAL_MS) {
    if (await check()) return true;
    await sleep(POLL_INTERVAL_MS);
  }
  return check();
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export const probeMcpServer: ServerProbe = async (url) => {
  try {
    await fetch(url, { signal: AbortSignal.timeout(1000) });
    return true;
  } catch {
    return false;
  }
};

export async function installService(ctx: ServiceContext): Promise<void> {
  const { backend, probe, sleep, stdout } = ctx;
  await readOrCreateHttpToken(ctx.configDir);
  const spec = buildServiceSpec(ctx.runtime, ctx.configDir, ctx.env);

  if (await backend.isLoaded()) {
    await backend.unload();
    const freed = await waitFor(async () => !(await probe(spec.url)), sleep);
    if (!freed) throw new ServiceError(`The previous service still holds ${spec.url} after stopping it.`);
  } else if (await probe(spec.url)) {
    throw new ServiceError(
      `Something is already listening on ${spec.url}. Stop it (e.g. a manual 'af --mcp --http') and retry.`,
    );
  }

  if (backend.launcherPath) {
    await mkdir(dirname(backend.launcherPath), { recursive: true });
    await writeFile(backend.launcherPath, renderLauncherScript(spec), "utf-8");
    await chmod(backend.launcherPath, 0o755);
  }
  await mkdir(dirname(backend.unitPath), { recursive: true });
  await writeFile(backend.unitPath, backend.render(spec), { encoding: "utf-8", mode: 0o644 });
  await backend.load();

  const up = await waitFor(() => probe(spec.url), sleep);
  stdout.write(`✓ Installed ${backend.kind}\n`);
  stdout.write(`  Unit:    ${backend.unitPath}\n`);
  if (backend.launcherPath) stdout.write(`  Runs:    ${backend.launcherPath}\n`);
  stdout.write(`  Command: ${spec.program.join(" ")}\n`);
  stdout.write(`  Server:  ${spec.url} (${up ? "reachable" : "not reachable yet"})\n`);
  stdout.write(`  Logs:    ${backend.logHint}\n`);
  if (!up) stdout.write("\nThe server did not answer within 5s. Check the logs above.\n");
  if (backend.installNote) stdout.write(`\n${backend.installNote}\n`);
  if (spec.program.some((arg) => arg.endsWith(".ts"))) {
    stdout.write("\nThe service runs a source checkout, so it follows whatever branch is checked out there.\n");
    stdout.write("Install from the released 'af' to have it follow upgrades instead.\n");
  }
  stdout.write("\nNext: 'af setup claude-code --http', then start a new Claude Code session.\n");
}

export async function uninstallService(ctx: ServiceContext): Promise<void> {
  const { backend, stdout } = ctx;
  const installed = await fileExists(backend.unitPath);
  await backend.unload();
  await rm(backend.unitPath, { force: true });
  if (backend.launcherPath) await rm(backend.launcherPath, { force: true });
  await backend.afterRemove();
  if (!installed) {
    stdout.write(`Not installed: ${backend.unitPath}\n`);
    return;
  }
  stdout.write(`✓ Removed ${backend.kind} (${backend.unitPath})\n`);
  stdout.write("Clients configured with 'af setup claude-code --http' now fail to connect.\n");
  stdout.write("Switch them back to stdio with 'af setup claude-code'.\n");
}

export async function restartService(ctx: ServiceContext): Promise<void> {
  const { backend, probe, sleep, stdout } = ctx;
  if (!(await fileExists(backend.unitPath))) {
    throw new ServiceError("The service is not installed. Run 'af service install' first.");
  }
  const spec = buildServiceSpec(ctx.runtime, ctx.configDir, ctx.env);
  await backend.restart();
  const up = await waitFor(() => probe(spec.url), sleep);
  stdout.write(`✓ Restarted ${backend.kind}: ${spec.url} (${up ? "reachable" : "not reachable yet"})\n`);
}

export async function rotateServiceToken(ctx: ServiceContext): Promise<void> {
  const { backend, stdout } = ctx;
  await rotateHttpToken(ctx.configDir);
  stdout.write(`✓ Wrote a new MCP HTTP token to ${httpTokenPath(ctx.configDir)}\n`);
  if (await fileExists(backend.unitPath)) {
    await restartService(ctx);
  } else {
    stdout.write("The service is not installed: restart any 'af --mcp --http' you started yourself.\n");
  }
  stdout.write(
    "Claude Code via headersHelper needs no change; clients that send the token as a static header (Cursor, Claude Desktop, a pre-headersHelper 'af setup claude-code --http' entry) need the new one.\n",
  );
}

export async function serviceStatus(ctx: ServiceContext): Promise<void> {
  const { backend, probe, stdout } = ctx;
  const spec = buildServiceSpec(ctx.runtime, ctx.configDir, ctx.env);
  const installed = await fileExists(backend.unitPath);
  const loaded = await backend.isLoaded();
  const reachable = await probe(spec.url);
  stdout.write(`Service: ${backend.kind}\n`);
  stdout.write(`Unit:    ${backend.unitPath} (${installed ? "installed" : "not installed"})\n`);
  stdout.write(`State:   ${loaded ? "active" : "inactive"}\n`);
  stdout.write(`Server:  ${spec.url} (${reachable ? "reachable" : "unreachable"})\n`);
  stdout.write(`Logs:    ${backend.logHint}\n`);
}

const defaultRunner: CommandRunner = async (cmd) => {
  const proc = Bun.spawn([...cmd], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
};

export const defaultServiceRuntime = (): ServiceRuntime => ({
  execPath: process.execPath,
  argv: process.argv,
  cwd: process.cwd(),
  which: (bin) => Bun.which(bin),
  realpath: (path) => {
    try {
      return realpathSync(path);
    } catch {
      return null;
    }
  },
});

export function createServiceCommand(components: ServiceCommandComponents, options: ServiceCommandOptions = {}) {
  const context = (): ServiceContext => {
    const env = options.env ?? process.env;
    const run = options.run ?? defaultRunner;
    const backend = resolveServiceBackend(
      options.platform ?? process.platform,
      options.home ?? homedir(),
      env,
      options.uid ?? process.getuid?.() ?? 0,
      run,
    );
    return {
      configDir: components.config.configDir,
      stdout: options.stdout ?? process.stdout,
      env,
      runtime: options.runtime ?? defaultServiceRuntime(),
      backend,
      probe: options.probe ?? probeMcpServer,
      sleep: options.sleep ?? ((ms) => Bun.sleep(ms)),
    };
  };

  const action = (fn: (ctx: ServiceContext) => Promise<void>) => async () => {
    try {
      await fn(context());
    } catch (err) {
      if (err instanceof ServiceError) {
        components.logger.error(err.message);
        process.exit(1);
      }
      handleCliError(err, components.logger);
    }
  };

  return defineCommand({
    meta: { name: "service", description: "Run the shared HTTP MCP server as a login service" },
    subCommands: {
      install: defineCommand({
        meta: { name: "install", description: "Install and start the service (launchd on macOS, systemd on Linux)" },
        run: action(installService),
      }),
      uninstall: defineCommand({
        meta: { name: "uninstall", description: "Stop and remove the service" },
        run: action(uninstallService),
      }),
      restart: defineCommand({
        meta: { name: "restart", description: "Restart the service, e.g. after upgrading af" },
        run: action(restartService),
      }),
      status: defineCommand({
        meta: { name: "status", description: "Show whether the service is installed, running and reachable" },
        run: action(serviceStatus),
      }),
      "rotate-token": defineCommand({
        meta: { name: "rotate-token", description: "Replace the HTTP server's token and restart the service" },
        run: action(rotateServiceToken),
      }),
    },
  });
}
