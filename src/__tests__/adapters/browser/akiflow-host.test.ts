import { describe, expect, test } from "bun:test";
import { isAkiflowHost } from "@adapters/browser/akiflow-host.ts";

describe("isAkiflowHost", () => {
  test.each([
    "akiflow.com",
    ".akiflow.com",
    "web.akiflow.com",
    ".web.akiflow.com",
    "AUTH.Akiflow.COM",
  ])("accepts %s", (host) => {
    expect(isAkiflowHost(host)).toBe(true);
  });

  test.each([
    "evilakiflow.com",
    ".evilakiflow.com",
    "my-akiflow.com",
    "akiflow.com.evil.net",
    ".akiflow.com.evil.net",
    "akiflow.co",
    "",
  ])("rejects %s", (host) => {
    expect(isAkiflowHost(host)).toBe(false);
  });
});
