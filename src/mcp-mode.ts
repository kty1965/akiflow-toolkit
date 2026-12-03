// The mode flags must lead the command line. Other programs pass untrusted text
// to `af` (e.g. `af add "$title" --description -`), so a `--mcp` inside a title,
// an option value or after `--` must stay CLI input instead of turning the
// process into an MCP server that reads the caller's stdin as JSON-RPC.
const MODE_FLAGS: ReadonlySet<string> = new Set(["--mcp", "--http"]);

export interface McpMode {
  readonly mcp: boolean;
  readonly http: boolean;
}

export function detectMcpMode(argv: readonly string[]): McpMode {
  const leading: string[] = [];
  for (const arg of argv.slice(2)) {
    if (!MODE_FLAGS.has(arg)) break;
    leading.push(arg);
  }
  const mcp = leading.includes("--mcp");
  return { mcp, http: mcp && leading.includes("--http") };
}
