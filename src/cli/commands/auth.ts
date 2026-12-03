// ---------------------------------------------------------------------------
// af auth — subcommands for authentication (ADR-0003, ADR-0008)
// Commands: `af auth` (auto), `af auth status`, `af auth logout`,
//           `af auth refresh`, `af auth --manual`, `--switch-account`
// ---------------------------------------------------------------------------

import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { Writable } from "node:stream";
import { ValidationError } from "@core/errors/index.ts";
import type { LoggerPort } from "@core/ports/logger-port.ts";
import type { AccountSwitch, AuthStatus, Credentials, InteractiveAuthOptions } from "@core/types.ts";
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

export type YesNoPrompt = (question: string) => Promise<boolean>;

/**
 * Ask a yes/no question on the terminal, echoing the answer. Only `y` or
 * `yes` counts as yes; Enter, EOF and Ctrl+C all mean no.
 */
export function createYesNoPrompt(
  input: NodeJS.ReadableStream & { isTTY?: boolean },
  output: NodeJS.WritableStream,
): YesNoPrompt {
  return async (question) => {
    const rl: ReadlineInterface = createInterface({ input, output, terminal: input.isTTY === true });
    try {
      rl.setPrompt(question);
      rl.prompt();
      const answer = await new Promise<string>((resolve) => {
        rl.once("line", resolve);
        rl.once("close", () => resolve(""));
      });
      return /^y(es)?$/i.test(answer.trim());
    } finally {
      rl.close();
    }
  };
}

// Without a terminal on stdin nobody can answer, so a switch needs --switch-account.
const defaultYesNoPrompt = (): YesNoPrompt | null =>
  process.stdin.isTTY === true ? createYesNoPrompt(process.stdin, process.stderr) : null;

const SWITCH_ACCOUNT_ARG = {
  type: "boolean",
  description: "Without a terminal to confirm on, allow switching to another Akiflow account",
  default: false,
} as const;

export interface AuthCommandOptions {
  readStdin?: StdinReader;
  stdout?: CliWriter;
  /** null when stdin is not a terminal. */
  askYesNo?: YesNoPrompt | null;
}

export interface AccountSwitchConsent {
  askYesNo: YesNoPrompt | null;
  switchAccount: boolean;
}

export function createAuthCommand(components: AuthCommandComponents, options: AuthCommandOptions = {}) {
  const readStdin = options.readStdin ?? defaultStdinReader;
  const stdout = options.stdout ?? process.stdout;
  const consentFor = (switchAccount: boolean): AccountSwitchConsent => ({
    askYesNo: options.askYesNo === undefined ? defaultYesNoPrompt() : options.askYesNo,
    switchAccount,
  });

  const autoCmd = async (consent: AccountSwitchConsent) => {
    try {
      const creds = await components.authService.authenticateInteractive(accountSwitchOptions(stdout, consent));
      printAuthSuccess(stdout, creds);
    } catch (err) {
      handleCliError(err, components.logger);
    }
  };

  const manualCmd = async (consent: AccountSwitchConsent) => {
    try {
      const raw = (await readStdin()).trim();
      if (!raw) throw new ValidationError("refresh_token input was empty", "refresh_token");
      const creds = await components.authService.setManualToken(raw, accountSwitchOptions(stdout, consent));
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
      "switch-account": SWITCH_ACCOUNT_ARG,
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
        args: { "switch-account": SWITCH_ACCOUNT_ARG },
        async run({ args }) {
          await refreshCommand(
            components.authService,
            stdout,
            components.logger,
            consentFor(args["switch-account"] === true),
          );
        },
      }),
    },
    async run({ args, rawArgs }) {
      if (rawArgs.some((a) => AUTH_SUBCOMMAND_NAMES.has(a))) return;
      const consent = consentFor(args["switch-account"] === true);
      if (args.manual) {
        await manualCmd(consent);
      } else {
        await autoCmd(consent);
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
  consent: AccountSwitchConsent = { askYesNo: defaultYesNoPrompt(), switchAccount: false },
): Promise<void> {
  try {
    const creds = await authService.reauthenticateInteractive(accountSwitchOptions(stdout, consent));
    printAuthSuccess(stdout, creds);
  } catch (err) {
    handleCliError(err, logger);
  }
}

// On a terminal the person always answers, even with --switch-account: the
// prompt is where they first see which account the token belongs to.
function accountSwitchOptions(stdout: CliWriter, consent: AccountSwitchConsent): InteractiveAuthOptions {
  return {
    confirmAccountSwitch: async ({ from, to }: AccountSwitch) => {
      if (consent.askYesNo) {
        return consent.askYesNo(`Switch Akiflow account from ${showAccountId(from)} to ${showNewAccount(to)}? [y/N] `);
      }
      if (!consent.switchAccount) return false;
      stdout.write(`Switching Akiflow account: ${showAccountId(from)} -> ${showNewAccount(to)}.\n`);
      return true;
    },
    onAccountBound: (accountId) => {
      stdout.write(`Logged in to Akiflow account ${showAccountId(accountId)}.\n`);
    },
  };
}

function showNewAccount(id: string | undefined): string {
  return id === undefined ? "an unidentified account" : showAccountId(id);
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
