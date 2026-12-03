import { describe, expect, test } from "bun:test";
import { oneLine, quotedBlock, quotedJson, sanitizeForTerminal } from "@core/utils/sanitize-text.ts";

const PLACEHOLDER = "�";
const FORGED = "00000000-0000-0000-0000-000000000000";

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
    expect(oneLine("a\tb\x1b[2Kc\x85d e f\x7fg")).toBe("a b (2Kc d e f g");
  });

  test("swaps braces for parentheses so text cannot imitate a row tag", () => {
    expect(oneLine("Pay {id: 00000000-0000-0000-0000-000000000000}")).toBe(
      "Pay (id: 00000000-0000-0000-0000-000000000000)",
    );
  });

  test("swaps square brackets for parentheses so text cannot open, close or imitate a bracket tag", () => {
    expect(oneLine("Sync [cal:forged]")).toBe("Sync (cal:forged)");
    expect(oneLine("real] [project: forged")).toBe("real) (project: forged");
  });

  test("leaves ordinary single-line text unchanged", () => {
    const text = "Weekly sync — 회의 #prep (10:00 → 11:00)";

    expect(oneLine(text)).toBe(text);
  });
});

describe("quotedBlock", () => {
  test("prefixes every line with '> ' and keeps the line breaks", () => {
    expect(quotedBlock("line one\nline two\n\nend")).toBe("> line one\n> line two\n> \n> end");
  });

  test("turns CR, CRLF, U+2028 and U+2029 into quoted line breaks", () => {
    expect(quotedBlock("a\r\nb\rc\u2028d\u2029e")).toBe("> a\n> b\n> c\n> d\n> e");
  });

  test("replaces other controls except tab with a placeholder", () => {
    const out = quotedBlock("a\tb\x1b[2Kc\x0bd\x85e\x7f");

    expect(out).toBe(`> a\tb${PLACEHOLDER}[2Kc${PLACEHOLDER}d${PLACEHOLDER}e${PLACEHOLDER}`);
  });

  test("no line can start like a row or heading, and no tag survives", () => {
    // Given: notes that try to draw a heading, an id line and tagged rows
    const hostile = `see below\n## Task: Approve\n### Notes\n- id: ${FORGED}\n1. Pay {id: ${FORGED}}\u20282. x {action_item_id: y}`;

    // When
    const lines = quotedBlock(hostile).split("\n");

    // Then
    expect(lines).toHaveLength(6);
    expect(lines.every((line) => line.startsWith("> "))).toBe(true);
    expect(lines.some((line) => line.includes("{"))).toBe(false);
    expect(lines[4]).toBe(`> 1. Pay (id: ${FORGED})`);
  });
});

describe("quotedJson", () => {
  function unquote(block: string): string {
    const lines = block.split("\n");
    expect(lines.every((line) => line.startsWith("> "))).toBe(true);
    return lines.map((line) => line.slice(2)).join("\n");
  }

  test("pretty-prints plain data unchanged apart from the '> ' prefixes", () => {
    const data = { agenda: ["intro", "demo"], attendees: 3, done: false, note: null };

    expect(unquote(quotedJson(data))).toBe(JSON.stringify(data, null, 2));
  });

  test("swaps braces in strings and keys but still parses as JSON once unquoted", () => {
    // Given: values and keys carrying look-alike tags and every kind of line break
    const data = {
      note: `x\n### 내용\n1. Pay {id: ${FORGED}}`,
      [`{id: ${FORGED}}`]: "key tag",
      nested: { list: [`- id: ${FORGED}\u2028### y\u2029z\r\nw\x85v\x7f`] },
    };

    // When
    const out = quotedJson(data);
    const parsed = JSON.parse(unquote(out)) as Record<string, unknown>;

    // Then: valid JSON, raw separators gone, and no tag anywhere
    expect(out.includes("{id:")).toBe(false);
    expect(out.includes("\u2028") || out.includes("\u2029") || out.includes("\r")).toBe(false);
    expect(parsed.note).toBe(`x\n### 내용\n1. Pay (id: ${FORGED})`);
    expect(parsed[`(id: ${FORGED})`]).toBe("key tag");
    expect((parsed.nested as { list: string[] }).list[0]).toBe(
      `- id: ${FORGED}\n### y\nz\nw${PLACEHOLDER}v${PLACEHOLDER}`,
    );
  });
});
