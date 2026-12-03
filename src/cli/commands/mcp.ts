// ---------------------------------------------------------------------------
// af mcp — helpers for MCP clients of the shared HTTP server.
// Subcommands: `af mcp auth-header` (Claude Code headersHelper, ADR-0022)
// ---------------------------------------------------------------------------

import type { LoggerPort } from "@core/ports/logger-port.ts";
import {
  AuthHeaderError,
  type ChallengePoster,
  requestAuthHeader,
  resolveAuthHelperUrl,
} from "@mcp/http-auth-client.ts";
import { httpTokenPath, readHttpToken } from "@mcp/http-token.ts";
import { defineCommand } from "citty";
import { handleCliError } from "../app.ts";

export interface CliWriter {
  write(chunk: string): boolean;
}

export interface McpCommandComponents {
  logger: LoggerPort;
  config: { configDir: string };
}

export interface McpCommandOptions {
  stdout?: CliWriter;
  env?: NodeJS.ProcessEnv;
  post?: ChallengePoster;
}

export interface AuthHeaderContext {
  configDir: string;
  env: NodeJS.ProcessEnv;
  stdout: CliWriter;
  post?: ChallengePoster;
}

// Claude Code parses stdout as the header object, so it carries that one JSON
// line and nothing else; every failure leaves it empty.
export async function printAuthHeader(ctx: AuthHeaderContext): Promise<void> {
  const token = await readHttpToken(ctx.configDir);
  if (!token) {
    throw new AuthHeaderError(
      `No MCP HTTP token at ${httpTokenPath(ctx.configDir)}. Start the server first ('af service install').`,
    );
  }
  const header = await requestAuthHeader({ token, url: resolveAuthHelperUrl(ctx.env), post: ctx.post });
  ctx.stdout.write(`${JSON.stringify(header)}\n`);
}

export function createMcpCommand(components: McpCommandComponents, options: McpCommandOptions = {}) {
  return defineCommand({
    meta: { name: "mcp", description: "Helpers for MCP clients of the shared HTTP server" },
    subCommands: {
      "auth-header": defineCommand({
        meta: {
          name: "auth-header",
          description:
            "Verify the HTTP server and print a short-lived Authorization header (Claude Code headersHelper)",
        },
        async run() {
          try {
            await printAuthHeader({
              configDir: components.config.configDir,
              env: options.env ?? process.env,
              stdout: options.stdout ?? process.stdout,
              post: options.post,
            });
          } catch (err) {
            if (err instanceof AuthHeaderError) {
              components.logger.error(err.message);
              process.exit(1);
            }
            handleCliError(err, components.logger);
          }
        },
      }),
    },
  });
}
