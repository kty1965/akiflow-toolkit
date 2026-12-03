import { describe, expect, test } from "bun:test";
import { PassThrough, Writable } from "node:stream";
import {
  type AuthCommandComponents,
  type AuthServiceApi,
  type CliWriter,
  createAuthCommand,
  createStdinReader,
  formatStatus,
  logoutCommand,
  refreshCommand,
  type StdinReader,
  statusCommand,
} from "@cli/commands/auth.ts";
import type { LoggerPort } from "@core/ports/logger-port.ts";
import type { AuthStatus, Credentials, InteractiveAuthOptions } from "@core/types.ts";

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

  test("prints the account switch notice before the success line", async () => {
    // Given: a re-login that lands on another account
    const { service } = createFakeAuthService({
      reauthenticateInteractive: async (options) => {
        options?.onAccountSwitch?.({ from: "1001", to: "2002" });
        return makeCredentials();
      },
    });
    const { stream, chunks } = createCapturingStream();

    // When
    await refreshCommand(service, stream, createSilentLogger());

    // Then: one notice line naming both accounts, ahead of the success line
    expect(chunks).toEqual(["Switching Akiflow account: 1001 -> 2002.\n", expect.stringContaining("Authenticated")]);
  });
});

// ---------------------------------------------------------------------------
// createAuthCommand — account switch notice
// ---------------------------------------------------------------------------

describe("createAuthCommand account switch notice", () => {
  function buildCommand(service: AuthServiceApi, stream: CliWriter, stdin?: StdinReader) {
    return createAuthCommand(
      { authService: service, logger: createSilentLogger() },
      { readStdin: stdin, stdout: stream },
    );
  }

  test("af auth prints the notice when the login lands on another account", async () => {
    // Given
    const { service } = createFakeAuthService({
      authenticateInteractive: async (options) => {
        options?.onAccountSwitch?.({ from: "1001", to: "2002" });
        return makeCredentials();
      },
    });
    const { stream, chunks } = createCapturingStream();
    const cmd = buildCommand(service, stream);

    // When
    await cmd.run?.({ rawArgs: [], args: { _: [], manual: false }, cmd });

    // Then
    expect(chunks[0]).toBe("Switching Akiflow account: 1001 -> 2002.\n");
    expect(chunks[1]).toContain("Authenticated");
  });

  test("af auth --manual prints the notice when the pasted token is another account's", async () => {
    // Given
    const { service } = createFakeAuthService({
      setManualToken: async (token, options) => {
        options?.onAccountSwitch?.({ from: "1001", to: "2002" });
        return makeCredentials({ source: "manual", refreshToken: token });
      },
    });
    const { stream, chunks } = createCapturingStream();
    const cmd = buildCommand(service, stream, async () => "def50200abcdef");

    // When
    await cmd.run?.({ rawArgs: ["--manual"], args: { _: [], manual: true }, cmd });

    // Then
    expect(chunks[0]).toBe("Switching Akiflow account: 1001 -> 2002.\n");
    expect(chunks[1]).toContain("Authenticated");
  });

  test("no notice when the account did not change", async () => {
    // Given: the default fake never reports a switch
    const { service } = createFakeAuthService();
    const { stream, chunks } = createCapturingStream();
    const cmd = buildCommand(service, stream);

    // When
    await cmd.run?.({ rawArgs: [], args: { _: [], manual: false }, cmd });

    // Then
    expect(chunks.join("")).not.toContain("Switching");
  });

  test("account ids from the token cannot drive the terminal or flood it", async () => {
    // Given: a crafted id with an escape sequence and a line break, and a very long one
    const { service } = createFakeAuthService({
      authenticateInteractive: async (options) => {
        options?.onAccountSwitch?.({ from: "1001", to: `x\u001b]52;c;Zm9v\u0007\nAuthenticated ${"y".repeat(500)}` });
        return makeCredentials();
      },
    });
    const { stream, chunks } = createCapturingStream();
    const cmd = buildCommand(service, stream);

    // When
    await cmd.run?.({ rawArgs: [], args: { _: [], manual: false }, cmd });

    // Then: still one line, no control characters, and bounded in length
    const notice = chunks[0] ?? "";
    expect(notice.endsWith("\n")).toBe(true);
    expect(notice.slice(0, -1)).not.toMatch(/\p{Cc}/u);
    expect(notice.length).toBeLessThan(120);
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
