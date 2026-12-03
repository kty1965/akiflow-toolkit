const PLACEHOLDER = "�";
const CONTROL_RE = /\p{Cc}/gu;
const LINE_BREAKING_RE = /[\p{Cc}\p{Zl}\p{Zp}]+/gu;
const ROW_BREAK_RE = /[\r\n\p{Zl}\p{Zp}]+/gu;
const BLOCK_BREAK_RE = /\r\n?|[\p{Zl}\p{Zp}]/gu;

/**
 * Makes text safe to print as one terminal row. Line breaks (CR, LF, U+2028,
 * U+2029) become a space, so a title cannot draw a fake row; other C0 controls
 * except tab, DEL and C1 become U+FFFD. A terminal executes ESC/CSI/OSC
 * sequences, so a raw title could rewrite earlier lines or write the clipboard
 * (OSC 52); C1 is included because some terminals treat U+009B as CSI.
 */
export function sanitizeForTerminal(text: string): string {
  return text.replace(ROW_BREAK_RE, " ").replace(CONTROL_RE, (ch) => (ch === "\t" ? ch : PLACEHOLDER));
}

/**
 * Collapses every control character and Unicode line/paragraph separator to a
 * single space, and swaps `{`/`}` and `[`/`]` for `(`/`)`. MCP rows end in
 * `{id: …}` tags and carry `[project: …]`, `[cal:…]` and `[id]` tags that
 * clients parse, so a field must not be able to start a new row, open or close
 * a tag, or carry a look-alike tag ahead of the real one.
 */
export function oneLine(text: string): string {
  return swapBraces(text.replace(LINE_BREAKING_RE, " ")).replace(/\[/g, "(").replace(/\]/g, ")");
}

/**
 * Renders multi-line text written by someone else (shared-task notes, meeting
 * summaries) as a `> ` quote block. Line breaks survive, so notes stay
 * readable, but every line starts with `> `: no line of it can pass for a
 * result row (`1. …`, `- id: …`) or a `### ` heading. Braces are swapped as in
 * oneLine, and controls other than tab become U+FFFD.
 */
export function quotedBlock(text: string): string {
  return quoteLines(defuseBlockText(text));
}

/**
 * Pretty-prints JSON from a third party as a `> ` quote block. Strings and
 * keys go through the same defusing as quotedBlock before serialisation, so
 * the block still parses as JSON once the `> ` prefixes are removed.
 * JSON.stringify leaves U+2028/U+2029, DEL and C1 unescaped, which is why the
 * defusing happens inside the replacer and not on the serialised text.
 */
export function quotedJson(value: unknown): string {
  return quoteLines(JSON.stringify(value, defuseJsonText, 2) ?? "null");
}

function defuseJsonText(_key: string, value: unknown): unknown {
  if (typeof value === "string") return defuseBlockText(value);
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [defuseBlockText(key), inner]));
  }
  return value;
}

function defuseBlockText(text: string): string {
  const normalised = text
    .replace(BLOCK_BREAK_RE, "\n")
    .replace(CONTROL_RE, (ch) => (ch === "\t" || ch === "\n" ? ch : PLACEHOLDER));
  return swapBraces(normalised);
}

function quoteLines(text: string): string {
  return text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

function swapBraces(text: string): string {
  return text.replace(/\{/g, "(").replace(/\}/g, ")");
}
