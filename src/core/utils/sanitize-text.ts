const PLACEHOLDER = "�";
const CONTROL_RE = /\p{Cc}/gu;
const LINE_BREAKING_RE = /[\p{Cc}\p{Zl}\p{Zp}]+/gu;
const ROW_BREAK_RE = /[\r\n\p{Zl}\p{Zp}]+/gu;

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
 * single space, and swaps `{`/`}` for `(`/`)`. MCP rows end in `{id: …}` tags
 * that clients parse, so a field must not be able to start a new row or carry
 * a look-alike tag ahead of the real one.
 */
export function oneLine(text: string): string {
  return text.replace(LINE_BREAKING_RE, " ").replace(/\{/g, "(").replace(/\}/g, ")");
}
