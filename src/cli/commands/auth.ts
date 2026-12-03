// ---------------------------------------------------------------------------
// af auth — subcommands for authentication (ADR-0003, ADR-0008)
// Commands: `af auth` (auto), `af auth status`, `af auth logout`,
//           `af auth refresh`, `af auth --manual`
// ---------------------------------------------------------------------------

import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { Writable } from "node:stream";
import { ValidationError } from "@core/errors/index.ts";
import type { LoggerPort } from "@core/ports/logger-port.ts";
import type { AuthStatus, Credentials, InteractiveAuthOptions } from "@core/types.ts";
import { sanitizeForTerminal } from "@core/utils/sanitize-text.ts";
import { defineCommand } from "citty";
import { handleCliError } from "../app.ts";

export interface AuthServiceApi {
  authenticate(): Promise<Credentials>;
  authenticateInteractive(options?: InteractiveAuthOptions): Promise<Credentials>;
  reauthenticateInteractive(options?: InteractiveAuthOptions): Promise<Credentials>;
  setManualToken(refreshToken: string, options?: InteractiveAuthOptions): Promise<Credentials>;
  getStatus(): Promise<AuthStatus>;
  logout(): Promise<void>;
}

export interface AuthCommandComponents {
  authService: AuthServiceApi;
  logger: LoggerPort;
}

export interface CliWriter {
  write(chunk: string): boolean;
}

export type StdinReader = () => Promise<string>;

const AUTH_SUBCOMMAND_NAMES = new Set(["status", "logout", "refresh"]);
const MAX_SHOWN_ACCOUNT_ID_LENGTH = 64;

/**
 * Prompt for the refresh token without ever echoing it.
 *
 * Readline only ever writes to a sink. On a TTY it runs in terminal mode,
 * which also turns off the terminal's own echo (raw mode). On redirected
 * stdin terminal mode stays off: readline would otherwise echo the file's
 * contents whenever stderr happens to be a terminal.
 */
export function createStdinReader(
  input: NodeJS.ReadableStream & { isTTY?: boolean },
  output: NodeJS.WritableStream,
): StdinReader {
  return async () => {
    const rl: ReadlineInterface = createInterface({
      input,
      output: new Writable({ write: (_chunk, _encoding, callback) => callback() }),
      terminal: input.isTTY === true,
    });
    try {
      output.write("Paste refresh_token and press Enter:\n> ");
      // A `line` listener rather than rl.question(): Bun does not hand a final
      // line without a trailing newline to the question callback.
      const answer = await new Promise<string>((resolve) => {
        rl.once("line", resolve);
        // Raw mode routes Ctrl+C to readline, which closes instead of raising SIGINT.
        rl.once("close", () => resolve(""));
      });
      output.write("\n");
      return answer;
    } finally {
      rl.close();
    }
  };
}

const defaultStdinReader: StdinReader = () => createStdinReader(process.stdin, process.stderr)();

export interface AuthCommandOptions {
  readStdin?: StdinReader;
  stdout?: CliWriter;
}

export function createAuthCommand(components: AuthCommandComponents, options: AuthCommandOptions = {}) {
  const readStdin = options.readStdin ?? defaultStdinReader;
  const stdout = options.stdout ?? process.stdout;

  const autoCmd = async () => {
    try {
      const creds = await components.authService.authenticateInteractive(announceAccountSwitch(stdout));
      printAuthSuccess(stdout, creds);
    } catch (err) {
      handleCliError(err, components.logger);
    }
  };

  const manualCmd = async () => {
    try {
      const raw = (await readStdin()).trim();
      if (!raw) throw new ValidationError("refresh_token input was empty", "refresh_token");
      const creds = await components.authService.setManualToken(raw, announceAccountSwitch(stdout));
      printAuthSuccess(stdout, creds);
    } catch (err) {
      handleCliError(err, components.logger);
    }
  };

  return defineCommand({
    meta: { name: "auth", description: "Manage Akiflow authentication" },
    args: {
      manual: {
        type: "boolean",
        description: "Enter refresh_token manually via stdin",
        default: false,
      },
    },
    subCommands: {
      status: defineCommand({
        meta: { name: "status", description: "Show current authentication status" },
        async run() {
          await statusCommand(components.authService, stdout);
        },
      }),
      logout: defineCommand({
        meta: { name: "logout", description: "Remove stored credentials" },
        async run() {
          await logoutCommand(components.authService, stdout);
        },
      }),
      refresh: defineCommand({
        meta: { name: "refresh", description: "Force re-authentication (logout + authenticate)" },
        async run() {
          await refreshCommand(components.authService, stdout, components.logger);
        },
      }),
    },
    async run({ args, rawArgs }) {
      if (rawArgs.some((a) => AUTH_SUBCOMMAND_NAMES.has(a))) return;
      if (args.manual) {
        await manualCmd();
      } else {
        await autoCmd();
      }
    },
  });
}

export async function statusCommand(authService: AuthServiceApi, stdout: CliWriter): Promise<void> {
  const status = await authService.getStatus();
  stdout.write(`${formatStatus(status)}\n`);
}

export async function logoutCommand(authService: AuthServiceApi, stdout: CliWriter): Promise<void> {
  await authService.logout();
  stdout.write("Logged out.\n");
}

export async function refreshCommand(
  authService: AuthServiceApi,
  stdout: CliWriter,
  logger: LoggerPort,
): Promise<void> {
  try {
    const creds = await authService.reauthenticateInteractive(announceAccountSwitch(stdout));
    printAuthSuccess(stdout, creds);
  } catch (err) {
    handleCliError(err, logger);
  }
}

function announceAccountSwitch(stdout: CliWriter): InteractiveAuthOptions {
  return {
    onAccountSwitch: ({ from, to }) => {
      stdout.write(`Switching Akiflow account: ${showAccountId(from)} -> ${showAccountId(to)}.\n`);
    },
  };
}

// The id comes from an unverified JWT when a browser handed over no refresh token.
function showAccountId(id: string): string {
  const safe = sanitizeForTerminal(id);
  return safe.length > MAX_SHOWN_ACCOUNT_ID_LENGTH ? `${safe.slice(0, MAX_SHOWN_ACCOUNT_ID_LENGTH)}…` : safe;
}

function printAuthSuccess(stdout: CliWriter, creds: Credentials): void {
  const expiresAt = new Date(creds.expiresAt).toISOString();
  stdout.write(`Authenticated (source=${creds.source}, expiresAt=${expiresAt}).\n`);
}

export function formatStatus(status: AuthStatus): string {
  if (!status.isAuthenticated && !status.expiresAt) {
    return "Not authenticated.";
  }
  const expiresAt = status.expiresAt ? new Date(status.expiresAt).toISOString() : "unknown";
  const state = status.isExpired ? "expired" : "active";
  return `Authenticated: ${state}\n  source: ${status.source ?? "unknown"}\n  expiresAt: ${expiresAt}`;
}
