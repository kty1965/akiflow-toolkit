import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MCP_HTTP_MIN_BUN_VERSION } from "@mcp/http-server.ts";

const ROOT = join(import.meta.dir, "..", "..");

function read(path: string): string {
  return readFileSync(join(ROOT, path), "utf-8");
}

describe("npm package contents", () => {
  test("package.json files ships only the bundled entry and docs", () => {
    // Given: the published file list
    const pkg = JSON.parse(read("package.json")) as { files: string[]; bin: Record<string, string> };

    // Then: no directory glob that would sweep compiled binaries into the tarball
    expect(pkg.files.sort()).toEqual(["LICENSE", "README.en.md", "README.md", "dist/index.js"]);
    expect(Object.values(pkg.bin).map((p) => p.replace(/^\.\//, ""))).toEqual(["dist/index.js"]);
  });

  test("engines.bun admits only the Bun line the HTTP server's security bounds are tested on", () => {
    // Given: the declared runtime range
    const pkg = JSON.parse(read("package.json")) as { engines: { bun: string } };

    // Then: the floor is 1.4.0, the same one af --mcp --http warns below
    expect(pkg.engines.bun).toBe(">=1.4.0");
    expect(pkg.engines.bun).toBe(`>=${MCP_HTTP_MIN_BUN_VERSION}`);
  });

  test("release downloads compiled binaries outside dist/", () => {
    // Given: the release workflow
    const release = read(".github/workflows/release.yaml");
    const download = release.slice(release.indexOf("Download all binary artifacts"));

    // Then: the artifacts land in release-bin/, which npm never packs
    expect(download).toMatch(/path:\s*release-bin\//);
    expect(download.slice(0, download.indexOf("Verify artifacts"))).not.toMatch(/path:\s*dist\//);
  });

  test("GitHub release assets point at release-bin/", () => {
    // Given: the semantic-release config
    const releaserc = read(".releaserc.yaml");
    const assetPaths = [...releaserc.matchAll(/-\s*path:\s*(\S+)/g)].map((m) => m[1]);

    // Then: every binary asset comes from release-bin/
    expect(assetPaths).toHaveLength(4);
    expect(assetPaths.every((p) => p?.startsWith("release-bin/af-"))).toBe(true);
  });
});
