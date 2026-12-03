import { describe, expect, test } from "bun:test";
import { PassThrough, Writable } from "node:stream";
import {
  type AuthCommandComponents,
  type AuthServiceApi,
  type CliWriter,
  createAuthCommand,
  createStdinReader,
  createYesNoPrompt,
  formatStatus,
  logoutCommand,
  refreshCommand,
  type StdinReader,
  statusCommand,
  type YesNoPrompt,
} from "@cli/commands/auth.ts";
import { AccountSwitchRefusedError } from "@core/errors/index.ts";
import type { LoggerPort } from "@core/ports/logger-port.ts";
import type { AccountSwitch, AuthStatus, Credentials, InteractiveAuthOptions } from "@core/types.ts";
import { runCommand } from "citty";

// ---------------------------------------------------------------------------
// Test doubles — structurally typed against CliWriter/AuthServiceApi
// ---------------------------------------------------------------------------

interface AuthCalls {
  authenticate: number;
  authenticateInteractive: number;
  reauthenticateInteractive: number;
  setManualToken: string[];
  getStatus: number;
  logout: number;
}

function makeCredentials(overrides: Partial<Credentials> = {}): Credentials {
  return {
    accessToken: "access_abc",
    refreshToken: "refresh_abc",
    clientId: "client_1",
    expiresAt: Date.now() + 3_600_000,
    savedAt: new Date().toISOString(),
    source: "indexeddb",
    ...overrides,
  };
}

function createFakeAuthService(overrides?: {
  authenticate?: () => Promise<Credentials>;
  authenticateInteractive?: (options?: InteractiveAuthOptions) => Promise<Credentials>;
  reauthenticateInteractive?: (options?: InteractiveAuthOptions) => Promise<Credentials>;
  getStatus?: () => Promise<AuthStatus>;
  setManualToken?: (token: string, options?: InteractiveAuthOptions) => Promise<Credentials>;
  logout?: () => Promise<void>;
}): { service: AuthServiceApi; calls: AuthCalls } {
  const calls: AuthCalls = {
    authenticate: 0,
    authenticateInteractive: 0,
    reauthenticateInteractive: 0,
    setManualToken: [],
    getStatus: 0,
    logout: 0,
  };
  const defaultStatus: AuthStatus = {
    isAuthenticated: false,
    expiresAt: null,
    source: null,
    isExpired: false,
  };

  const service: AuthServiceApi = {
    async authenticate(): Promise<Credentials> {
      calls.authenticate++;
      return overrides?.authenticate ? overrides.authenticate() : makeCredentials();
    },
    async authenticateInteractive(options?: InteractiveAuthOptions): Promise<Credentials> {
      calls.authenticateInteractive++;
      return overrides?.authenticateInteractive ? overrides.authenticateInteractive(options) : makeCredentials();
    },
    async reauthenticateInteractive(options?: InteractiveAuthOptions): Promise<Credentials> {
      calls.reauthenticateInteractive++;
      return overrides?.reauthenticateInteractive ? overrides.reauthenticateInteractive(options) : makeCredentials();
    },
    async getStatus(): Promise<AuthStatus> {
      calls.getStatus++;
      return overrides?.getStatus ? overrides.getStatus() : defaultStatus;
    },
    async setManualToken(token: string, options?: InteractiveAuthOptions): Promise<Credentials> {
      calls.setManualToken.push(token);
      return overrides?.setManualToken
        ? overrides.setManualToken(token, options)
        : makeCredentials({ source: "manual", refreshToken: token });
    },
    async logout(): Promise<void> {
      calls.logout++;
      if (overrides?.logout) await overrides.logout();
    },
  };

  return { service, calls };
}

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

function createFakeTtyInput(): PassThrough & { isTTY: true; rawModes: boolean[] } {
  const rawModes: boolean[] = [];
  return Object.assign(new PassThrough(), {
    isTTY: true as const,
    rawModes,
    setRawMode(mode: boolean) {
      rawModes.push(mode);
    },
  });
}

function createCapturingOutput(isTTY: boolean): { stream: Writable; text: () => string } {
  let written = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      written += chunk.toString();
      callback();
    },
  });
  Object.assign(stream, { isTTY, columns: 80 });
  return { stream, text: () => written };
}

// ---------------------------------------------------------------------------
// statusCommand
// ---------------------------------------------------------------------------

describe("statusCommand", () => {
  test("prints 'Not authenticated' when no credentials exist", async () => {
    // Given: AuthService reports no credentials
    const { service, calls } = createFakeAuthService();
    const { stream, chunks } = createCapturingStream();

    // When: statusCommand runs
    await statusCommand(service, stream);

    // Then: 'Not authenticated' is written to stdout
    expect(calls.getStatus).toBe(1);
    expect(chunks.join("")).toContain("Not authenticated");
  });

  test("prints active state with source and expiry when authenticated", async () => {
    // Given: AuthService reports an active session
    const futureMs = Date.now() + 60_000;
    const { service } = createFakeAuthService({
      getStatus: async () => ({
        isAuthenticated: true,
        expiresAt: futureMs,
        source: "indexeddb",
        isExpired: false,
      }),
    });
    const { stream, chunks } = createCapturingStream();

    // When: statusCommand runs
    await statusCommand(service, stream);

    // Then: printed text contains 'active', source, and expiry ISO timestamp
    const output = chunks.join("");
    expect(output).toContain("active");
    expect(output).toContain("indexeddb");
    expect(output).toContain(new Date(futureMs).toISOString());
  });
});

// ---------------------------------------------------------------------------
// logoutCommand
// ---------------------------------------------------------------------------

describe("logoutCommand", () => {
  test("invokes AuthService.logout and prints confirmation", async () => {
    // Given: a fake service
    const { service, calls } = createFakeAuthService();
    const { stream, chunks } = createCapturingStream();

    // When: logoutCommand runs
    await logoutCommand(service, stream);

    // Then: AuthService.logout was called exactly once and message written
    expect(calls.logout).toBe(1);
    expect(chunks.join("")).toContain("Logged out.");
  });
});

// ---------------------------------------------------------------------------
// refreshCommand
// ---------------------------------------------------------------------------

describe("refreshCommand", () => {
  test("re-authenticates from scratch and prints the success line", async () => {
    // Given: a fake service where re-authentication succeeds
    const { service, calls } = createFakeAuthService();
    const { stream, chunks } = createCapturingStream();
    const logger = createSilentLogger();

    // When: refreshCommand runs
    await refreshCommand(service, stream, logger);

    // Then: the service logs out and back in as one step, and success is printed
    expect(calls.reauthenticateInteractive).toBe(1);
    expect(calls.authenticateInteractive).toBe(0);
    expect(chunks.join("")).toContain("Authenticated");
  });
});

// ---------------------------------------------------------------------------
// createAuthCommand — --manual dispatch
// ---------------------------------------------------------------------------

describe("createAuthCommand --manual", () => {
  test("reads stdin and calls setManualToken when --manual is passed", async () => {
    // Given: fake service + stdin reader that yields a token
    const { service, calls } = createFakeAuthService();
    const components: AuthCommandComponents = {
      authService: service,
      logger: createSilentLogger(),
    };
    const { stream, chunks } = createCapturingStream();
    const stdin: StdinReader = async () => "def502001234567890abcdef1234567890abcdef";

    const cmd = createAuthCommand(components, { readStdin: stdin, stdout: stream });

    // When: the parent run is invoked with manual=true (no subcommand)
    await cmd.run?.({
      rawArgs: ["--manual"],
      args: { _: [], manual: true },
      cmd,
    });

    // Then: setManualToken was called with the stdin value, auth was NOT auto-triggered
    expect(calls.setManualToken.length).toBe(1);
    expect(calls.setManualToken[0]).toBe("def502001234567890abcdef1234567890abcdef");
    expect(calls.authenticate).toBe(0);
    expect(chunks.join("")).toContain("Authenticated");
  });

  test("parent run is a no-op when a subcommand name is in rawArgs", async () => {
    // Given: service with trackable calls
    const { service, calls } = createFakeAuthService();
    const components: AuthCommandComponents = {
      authService: service,
      logger: createSilentLogger(),
    };
    const { stream } = createCapturingStream();
    const cmd = createAuthCommand(components, { stdout: stream });

    // When: run is called with 'status' in rawArgs (simulating `af auth status` double-dispatch scenario)
    await cmd.run?.({
      rawArgs: ["status"],
      args: { _: ["status"], manual: false },
      cmd,
    });

    // Then: neither authenticate nor setManualToken nor getStatus was invoked from the parent
    expect(calls.authenticate).toBe(0);
    expect(calls.setManualToken.length).toBe(0);
    expect(calls.getStatus).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// createStdinReader — the default `--manual` prompt
// ---------------------------------------------------------------------------

describe("createStdinReader", () => {
  const TOKEN = `def50200${"c".repeat(64)}`;

  test("never writes the pasted token to the terminal when stdin is a TTY", async () => {
    // Given: an interactive terminal on both stdin and stderr
    const input = createFakeTtyInput();
    const output = createCapturingOutput(true);

    // When: the user pastes the token and presses Enter
    const pending = createStdinReader(input, output.stream)();
    input.write(`${TOKEN}\r`);
    const answer = await pending;

    // Then: the token is read, the prompt is shown, the token is not echoed,
    // and the terminal's own echo was turned off while reading
    expect(answer).toBe(TOKEN);
    expect(output.text()).toContain("Paste refresh_token");
    expect(output.text()).not.toContain(TOKEN);
    expect(input.rawModes[0]).toBe(true);
    expect(input.rawModes.at(-1)).toBe(false);
  });

  test("returns an empty answer when the user presses Ctrl+C at the TTY prompt", { timeout: 2_000 }, async () => {
    // Given: raw mode means Ctrl+C reaches readline instead of raising SIGINT
    const input = createFakeTtyInput();
    const output = createCapturingOutput(true);

    // When
    const pending = createStdinReader(input, output.stream)();
    input.write("\x03");

    // Then: the prompt settles (the caller reports empty input) and echo is restored
    expect(await pending).toBe("");
    expect(input.rawModes.at(-1)).toBe(false);
  });

  test("reads the token from redirected stdin without echoing it to a terminal stderr", async () => {
    // Given: `af auth --manual < token.txt` run from a terminal
    const input = new PassThrough();
    const output = createCapturingOutput(true);

    // When
    const pending = createStdinReader(input, output.stream)();
    input.end(`${TOKEN}\n`);
    const answer = await pending;

    // Then
    expect(answer).toBe(TOKEN);
    expect(output.text()).not.toContain(TOKEN);
  });

  test("reads a redirected token file that has no trailing newline", async () => {
    // Given: a token saved with e.g. `printf %s "$TOKEN" > token.txt`
    const input = new PassThrough();
    const output = createCapturingOutput(false);

    // When
    const pending = createStdinReader(input, output.stream)();
    input.end(TOKEN);

    // Then
    expect(await pending).toBe(TOKEN);
  });

  test("reads the token from redirected stdin when stderr is not a terminal", async () => {
    // Given: fully non-interactive use, e.g. a script piping the token in
    const input = new PassThrough();
    const output = createCapturingOutput(false);

    // When
    const pending = createStdinReader(input, output.stream)();
    input.end(`${TOKEN}\n`);

    // Then
    expect(await pending).toBe(TOKEN);
  });
});

// ---------------------------------------------------------------------------
// Account switch confirmation — af auth, af auth --manual, af auth refresh
// ---------------------------------------------------------------------------

// handleCliError calls process.exit; a throwing stub keeps the test runner alive.
async function withMockedExit(run: () => Promise<unknown>): Promise<number[]> {
  const exits: number[] = [];
  const origExit = process.exit;
  const mockExit: typeof process.exit = (code) => {
    exits.push(typeof code === "number" ? code : 0);
    throw new Error("__exit__");
  };
  process.exit = mockExit;
  try {
    await run();
  } catch (err) {
    if (!(err instanceof Error && err.message === "__exit__")) throw err;
  } finally {
    process.exit = origExit;
  }
  return exits;
}

/** A login that lands on `change.to` while `change.from` is bound, as AuthService does it. */
function switchingLogin(change: AccountSwitch, saved: Array<string | undefined>) {
  return async (options?: InteractiveAuthOptions): Promise<Credentials> => {
    if ((await options?.confirmAccountSwitch?.(change)) !== true) {
      throw new AccountSwitchRefusedError("account switch was not confirmed");
    }
    saved.push(change.to);
    return makeCredentials({ accountId: change.to });
  };
}

function createSwitchingService(change: AccountSwitch = { from: "1001", to: "2002" }) {
  const saved: Array<string | undefined> = [];
  const login = switchingLogin(change, saved);
  const { service } = createFakeAuthService({
    authenticateInteractive: login,
    reauthenticateInteractive: login,
    setManualToken: (_token, options) => login(options),
  });
  return { service, saved };
}

function scriptedPrompt(answer: boolean): { askYesNo: YesNoPrompt; questions: string[] } {
  const questions: string[] = [];
  return {
    questions,
    askYesNo: async (question) => {
      questions.push(question);
      return answer;
    },
  };
}

function createRecordingLogger(): { logger: LoggerPort; lines: string[] } {
  const lines: string[] = [];
  const record = (message: string) => {
    lines.push(message);
  };
  return { logger: { ...createSilentLogger(), error: record, info: record }, lines };
}

describe("account switch confirmation", () => {
  const PROMPT = "Switch Akiflow account from 1001 to 2002? [y/N] ";

  function buildCommand(service: AuthServiceApi, stream: CliWriter, askYesNo: YesNoPrompt | null, logger?: LoggerPort) {
    return createAuthCommand(
      { authService: service, logger: logger ?? createSilentLogger() },
      { readStdin: async () => "def50200abcdef", stdout: stream, askYesNo },
    );
  }

  describe("on a terminal", () => {
    const entries = [
      { name: "af auth", rawArgs: [] as string[] },
      { name: "af auth --manual", rawArgs: ["--manual"] },
      { name: "af auth refresh", rawArgs: ["refresh"] },
    ];

    for (const { name, rawArgs } of entries) {
      test(`${name}: y switches after asking with both account ids`, async () => {
        // Given: the person answers yes
        const { service, saved } = createSwitchingService();
        const { askYesNo, questions } = scriptedPrompt(true);
        const { stream, chunks } = createCapturingStream();

        // When
        await runCommand(buildCommand(service, stream, askYesNo), { rawArgs });

        // Then
        expect(questions).toEqual([PROMPT]);
        expect(saved).toEqual(["2002"]);
        expect(chunks.join("")).toContain("Authenticated");
      });

      test(`${name}: any other answer refuses, saves nothing and exits with the auth code`, async () => {
        // Given: the person answers no (or just presses Enter)
        const { service, saved } = createSwitchingService();
        const { askYesNo, questions } = scriptedPrompt(false);
        const { stream, chunks } = createCapturingStream();

        // When
        const exits = await withMockedExit(() => runCommand(buildCommand(service, stream, askYesNo), { rawArgs }));

        // Then
        expect(questions).toEqual([PROMPT]);
        expect(saved).toEqual([]);
        expect(exits).toEqual([2]);
        expect(chunks.join("")).not.toContain("Authenticated");
      });
    }

    test("--switch-account does not skip the question", async () => {
      // Given
      const { service, saved } = createSwitchingService();
      const { askYesNo, questions } = scriptedPrompt(false);
      const { stream } = createCapturingStream();

      // When
      const exits = await withMockedExit(() =>
        runCommand(buildCommand(service, stream, askYesNo), { rawArgs: ["refresh", "--switch-account"] }),
      );

      // Then
      expect(questions).toEqual([PROMPT]);
      expect(saved).toEqual([]);
      expect(exits).toEqual([2]);
    });

    test("a token naming no account is asked about as an unidentified account", async () => {
      // Given
      const { service } = createSwitchingService({ from: "1001", to: undefined });
      const { askYesNo, questions } = scriptedPrompt(false);
      const { stream } = createCapturingStream();

      // When
      await withMockedExit(() => runCommand(buildCommand(service, stream, askYesNo), { rawArgs: [] }));

      // Then
      expect(questions).toEqual(["Switch Akiflow account from 1001 to an unidentified account? [y/N] "]);
    });

    test("account ids from the token cannot drive the terminal or flood the question", async () => {
      // Given: a crafted id with an escape sequence and a line break, and a very long one
      const { service } = createSwitchingService({
        from: "1001",
        to: `x\u001b]52;c;Zm9v\u0007\nAuthenticated ${"y".repeat(500)}`,
      });
      const { askYesNo, questions } = scriptedPrompt(false);
      const { stream } = createCapturingStream();

      // When
      await withMockedExit(() => runCommand(buildCommand(service, stream, askYesNo), { rawArgs: [] }));

      // Then: one line, no control characters, and bounded in length
      const question = questions[0] ?? "";
      expect(question).not.toMatch(/\p{Cc}/u);
      expect(question.length).toBeLessThan(140);
    });
  });

  describe("without a terminal", () => {
    const entries = [
      { name: "af auth", rawArgs: [] as string[] },
      { name: "af auth --manual", rawArgs: ["--manual"] },
      { name: "af auth refresh", rawArgs: ["refresh"] },
    ];

    for (const { name, rawArgs } of entries) {
      test(`${name}: a switch is refused without --switch-account`, async () => {
        // Given: stdin is not a terminal
        const { service, saved } = createSwitchingService();
        const { stream, chunks } = createCapturingStream();
        const { logger, lines } = createRecordingLogger();

        // When
        const exits = await withMockedExit(() => runCommand(buildCommand(service, stream, null, logger), { rawArgs }));

        // Then: refused with the auth exit code, and the hint names the flag
        expect(saved).toEqual([]);
        expect(exits).toEqual([2]);
        expect(chunks.join("")).toBe("");
        expect(lines.join("\n")).toContain("--switch-account");
      });

      test(`${name} --switch-account switches and says so`, async () => {
        // Given
        const { service, saved } = createSwitchingService();
        const { stream, chunks } = createCapturingStream();

        // When
        await runCommand(buildCommand(service, stream, null), { rawArgs: [...rawArgs, "--switch-account"] });

        // Then
        expect(saved).toEqual(["2002"]);
        expect(chunks[0]).toBe("Switching Akiflow account: 1001 -> 2002.\n");
        expect(chunks[1]).toContain("Authenticated");
      });
    }
  });

  test("refreshCommand takes the consent from its caller", async () => {
    // Given
    const { service, saved } = createSwitchingService();
    const { stream } = createCapturingStream();

    // When
    await refreshCommand(service, stream, createSilentLogger(), { askYesNo: null, switchAccount: true });

    // Then
    expect(saved).toEqual(["2002"]);
  });

  test("a first login names the account it logged in to", async () => {
    // Given: no account was bound, so the login binds 2002 without a question
    const { service } = createFakeAuthService({
      authenticateInteractive: async (options) => {
        options?.onAccountBound?.("2002");
        return makeCredentials({ accountId: "2002" });
      },
    });
    const { askYesNo, questions } = scriptedPrompt(false);
    const { stream, chunks } = createCapturingStream();

    // When
    await runCommand(buildCommand(service, stream, askYesNo), { rawArgs: [] });

    // Then
    expect(questions).toEqual([]);
    expect(chunks[0]).toBe("Logged in to Akiflow account 2002.\n");
    expect(chunks[1]).toContain("Authenticated");
  });

  test("no question and no line when the account did not change", async () => {
    // Given: the default fake never reports a switch or a first login
    const { service } = createFakeAuthService();
    const { askYesNo, questions } = scriptedPrompt(false);
    const { stream, chunks } = createCapturingStream();

    // When
    await runCommand(buildCommand(service, stream, askYesNo), { rawArgs: [] });

    // Then
    expect(questions).toEqual([]);
    expect(chunks).toEqual([expect.stringContaining("Authenticated")]);
  });
});

// ---------------------------------------------------------------------------
// createYesNoPrompt — the default account switch question
// ---------------------------------------------------------------------------

describe("createYesNoPrompt", () => {
  const QUESTION = "Switch Akiflow account from 1001 to 2002? [y/N] ";

  async function answerWith(keys: string): Promise<{ answer: boolean; shown: string; rawModes: boolean[] }> {
    const input = createFakeTtyInput();
    const output = createCapturingOutput(true);
    const pending = createYesNoPrompt(input, output.stream)(QUESTION);
    input.write(keys);
    const answer = await pending;
    return { answer, shown: output.text(), rawModes: input.rawModes };
  }

  for (const keys of ["y\r", "Y\r", "yes\r", " YES \r"]) {
    test(`${JSON.stringify(keys)} is a yes`, async () => {
      expect((await answerWith(keys)).answer).toBe(true);
    });
  }

  for (const keys of ["n\r", "\r", "no\r", "yep\r", "sure\r"]) {
    test(`${JSON.stringify(keys)} is a no`, async () => {
      expect((await answerWith(keys)).answer).toBe(false);
    });
  }

  test("Ctrl+C is a no and gives the terminal back", { timeout: 2_000 }, async () => {
    const { answer, rawModes } = await answerWith("\x03");
    expect(answer).toBe(false);
    expect(rawModes.at(-1)).toBe(false);
  });

  test("shows the question and echoes the answer", async () => {
    const { shown } = await answerWith("yes\r");
    expect(shown).toContain(QUESTION);
    expect(shown.slice(shown.indexOf(QUESTION) + QUESTION.length)).toContain("yes");
  });

  test("answers on the terminal that just took the --manual token", async () => {
    // Given: af auth --manual reads the token, then asks about the switch on the same terminal
    const input = createFakeTtyInput();
    const output = createCapturingOutput(true);
    const token = createStdinReader(input, output.stream)();
    input.write(`def50200${"c".repeat(64)}\r`);
    await token;

    // When
    const pending = createYesNoPrompt(input, output.stream)(QUESTION);
    input.write("y\r");

    // Then
    expect(await pending).toBe(true);
    expect(input.rawModes.at(-1)).toBe(false);
  });

  test("end of input is a no", async () => {
    // Given: stdin closes before any answer
    const input = new PassThrough();
    const output = createCapturingOutput(false);

    // When
    const pending = createYesNoPrompt(input, output.stream)(QUESTION);
    input.end();

    // Then
    expect(await pending).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// formatStatus
// ---------------------------------------------------------------------------

describe("formatStatus", () => {
  test("renders 'Not authenticated' when no session exists", () => {
    // Given: an empty status
    const status: AuthStatus = {
      isAuthenticated: false,
      expiresAt: null,
      source: null,
      isExpired: false,
    };

    // When/Then
    expect(formatStatus(status)).toBe("Not authenticated.");
  });

  test("renders 'expired' state when session has past expiry", () => {
    // Given: an expired session
    const status: AuthStatus = {
      isAuthenticated: false,
      expiresAt: 1000,
      source: "manual",
      isExpired: true,
    };

    // When: formatting
    const text = formatStatus(status);

    // Then: indicates expired + preserves source
    expect(text).toContain("expired");
    expect(text).toContain("manual");
  });
});
