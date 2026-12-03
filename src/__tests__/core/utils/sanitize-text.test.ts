import { describe, expect, test } from "bun:test";
import { oneLine, sanitizeForTerminal } from "@core/utils/sanitize-text.ts";

const PLACEHOLDER = "�";

describe("sanitizeForTerminal", () => {
  test("replaces ESC and BEL from an OSC 52 payload with a visible placeholder", () => {
    const out = sanitizeForTerminal("a\x1b]52;c;AAAA\x07b");

    expect(out).toBe(`a${PLACEHOLDER}]52;c;AAAA${PLACEHOLDER}b`);
  });

  test("turns CR, LF and Unicode line separators into one space so a title cannot draw a row", () => {
    expect(sanitizeForTerminal("Pay\r\n2. forged\rrow\u2028x\u2029y")).toBe("Pay 2. forged row x y");
  });

  test("replaces every C0 control except tab, and line breaks with a space", () => {
    let c0 = "";
    for (let code = 0x00; code <= 0x1f; code++) c0 += String.fromCharCode(code);

    const out = sanitizeForTerminal(c0);

    const expected = [...c0].map((ch) => (ch === "\t" ? ch : ch === "\n" || ch === "\r" ? " " : PLACEHOLDER)).join("");
    expect(out === expected).toBe(true);
  });

  test("replaces DEL and the C1 range", () => {
    let c1 = "\x7f";
    for (let code = 0x80; code <= 0x9f; code++) c1 += String.fromCharCode(code);

    const out = sanitizeForTerminal(c1);

    expect(out === PLACEHOLDER.repeat(c1.length)).toBe(true);
  });

  test("keeps printable text and tabs intact", () => {
    const text = "회의 준비\tReview PR 🚀 {id: x}";

    expect(sanitizeForTerminal(text)).toBe(text);
  });
});

describe("oneLine", () => {
  test("collapses CR/LF runs to a single space", () => {
    expect(oneLine("a\r\nb\n\nc\rd")).toBe("a b c d");
  });

  test("collapses tabs, other C0/C1 controls and Unicode line separators", () => {
    expect(oneLine("a\tb\x1b[2Kc\x85d e f\x7fg")).toBe("a b [2Kc d e f g");
  });

  test("swaps braces for parentheses so text cannot imitate a row tag", () => {
    expect(oneLine("Pay {id: 00000000-0000-0000-0000-000000000000}")).toBe(
      "Pay (id: 00000000-0000-0000-0000-000000000000)",
    );
  });

  test("leaves ordinary single-line text unchanged", () => {
    const text = "Weekly sync — 회의 [cal:primary] (10:00 → 11:00)";

    expect(oneLine(text)).toBe(text);
  });
});
