import { describe, expect, test } from "bun:test";
import {
  CdpConnection,
  type CdpPipe,
  CdpPipeClosedError,
  createNulFrameDecoder,
  spawnWithCdpPipe,
  supportsCdpPipe,
} from "@adapters/browser/cdp-pipe.ts";
import { BrowserDataError } from "@core/errors/index.ts";

class FakePipe implements CdpPipe {
  readonly sent: Array<Record<string, unknown>> = [];
  closed = false;
  private readonly messageHandlers: Array<(message: string) => void> = [];
  private readonly closeHandlers: Array<() => void> = [];

  send(message: string): void {
    this.sent.push(JSON.parse(message) as Record<string, unknown>);
  }

  onMessage(handler: (message: string) => void): void {
    this.messageHandlers.push(handler);
  }

  onClose(handler: () => void): void {
    this.closeHandlers.push(handler);
  }

  close(): void {
    this.closed = true;
  }

  deliver(payload: unknown): void {
    for (const h of this.messageHandlers) h(JSON.stringify(payload));
  }

  exit(): void {
    this.closed = true;
    for (const h of this.closeHandlers) h();
  }
}

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

// --- createNulFrameDecoder ------------------------------------------------

describe("createNulFrameDecoder", () => {
  test("joins a frame that arrives split across chunks", () => {
    const frames: string[] = [];
    const decode = createNulFrameDecoder((f) => frames.push(f));

    decode(bytes('{"id":1,"res'));
    decode(bytes('ult":{}}\0'));

    expect(frames).toEqual(['{"id":1,"result":{}}']);
  });

  test("splits two frames delivered in one chunk and keeps the trailing partial", () => {
    const frames: string[] = [];
    const decode = createNulFrameDecoder((f) => frames.push(f));

    decode(bytes('{"id":1}\0{"id":2}\0{"id"'));
    decode(bytes(":3}\0"));

    expect(frames).toEqual(['{"id":1}', '{"id":2}', '{"id":3}']);
  });

  test("decodes a multibyte character split at a chunk boundary", () => {
    const frames: string[] = [];
    const decode = createNulFrameDecoder((f) => frames.push(f));
    const encoded = bytes('{"t":"é✓"}\0');
    const splitAt = encoded.indexOf(0xc3) + 1;

    decode(encoded.subarray(0, splitAt));
    decode(encoded.subarray(splitAt));

    expect(frames).toEqual(['{"t":"é✓"}']);
  });
});

// --- CdpConnection --------------------------------------------------------

describe("CdpConnection", () => {
  test("resolves a browser-level call with its result", async () => {
    const pipe = new FakePipe();
    const conn = new CdpConnection(pipe);

    const pending = conn.call("Target.getTargets", {}, 1_000);
    const sent = pipe.sent[0];
    expect(sent.method).toBe("Target.getTargets");
    expect(sent.sessionId).toBeUndefined();
    pipe.deliver({ id: sent.id, result: { targetInfos: [] } });

    expect(await pending).toEqual({ targetInfos: [] });
  });

  test("rejects a call that Chrome answers with an error", async () => {
    const pipe = new FakePipe();
    const conn = new CdpConnection(pipe);

    const pending = conn.call("Target.attachToTarget", { targetId: "nope" }, 1_000);
    pipe.deliver({ id: pipe.sent[0].id, error: { code: -32602, message: "No target with given id found" } });

    await expect(pending).rejects.toThrow(/No target with given id found/);
  });

  test("routes session replies to the session, not to a browser call with the same id", async () => {
    const pipe = new FakePipe();
    const conn = new CdpConnection(pipe);
    const sessionMessages: Array<Record<string, unknown>> = [];
    conn.registerSession("s1", { onMessage: (m) => sessionMessages.push(m), onDetached: () => undefined });

    const pending = conn.call("Browser.getVersion", {}, 1_000);
    const browserId = pipe.sent[0].id;
    pipe.deliver({ id: browserId, sessionId: "s1", result: { fromSession: true } });
    pipe.deliver({ id: browserId, result: { product: "Chrome/158" } });

    expect(await pending).toEqual({ product: "Chrome/158" });
    expect(sessionMessages).toEqual([{ id: browserId, sessionId: "s1", result: { fromSession: true } }]);
  });

  test("tells a session when Chrome detaches it", () => {
    const pipe = new FakePipe();
    const conn = new CdpConnection(pipe);
    const detached: string[] = [];
    conn.registerSession("s1", { onMessage: () => undefined, onDetached: (r) => detached.push(r) });

    pipe.deliver({ method: "Target.detachedFromTarget", params: { sessionId: "s2" } });
    pipe.deliver({ method: "Target.detachedFromTarget", params: { sessionId: "s1" } });

    expect(detached).toHaveLength(1);
  });

  test("rejects pending calls and detaches sessions when the pipe closes", async () => {
    const pipe = new FakePipe();
    const conn = new CdpConnection(pipe);
    const detached: string[] = [];
    conn.registerSession("s1", { onMessage: () => undefined, onDetached: (r) => detached.push(r) });

    const pending = conn.call("Target.getTargets", {}, 5_000);
    pipe.exit();

    await expect(pending).rejects.toBeInstanceOf(CdpPipeClosedError);
    expect(detached).toHaveLength(1);
    expect(conn.closed).toBe(true);
    await expect(conn.call("Target.getTargets", {}, 5_000)).rejects.toBeInstanceOf(CdpPipeClosedError);
  });

  test("rejects a call that gets no reply in time", async () => {
    const conn = new CdpConnection(new FakePipe());

    await expect(conn.call("Browser.getVersion", {}, 30)).rejects.toBeInstanceOf(BrowserDataError);
  });

  test("close() closes the pipe", () => {
    const pipe = new FakePipe();
    const conn = new CdpConnection(pipe);

    conn.close();

    expect(pipe.closed).toBe(true);
    expect(conn.closed).toBe(true);
  });
});

// --- spawnWithCdpPipe (real child process) --------------------------------

// Stands in for Chrome's side of --remote-debugging-pipe: reads NUL-framed
// commands on fd 3 and answers on fd 4.
const ECHO_CHILD = `
const fs = require("node:fs");
const chunk = Buffer.alloc(65536);
let pending = Buffer.alloc(0);
for (;;) {
  let n = 0;
  try { n = fs.readSync(3, chunk, 0, chunk.length, null); } catch (e) { if (e.code === "EAGAIN") continue; throw e; }
  if (n === 0) break;
  pending = Buffer.concat([pending, chunk.subarray(0, n)]);
  let nul = pending.indexOf(0);
  while (nul !== -1) {
    const msg = JSON.parse(pending.subarray(0, nul).toString("utf8"));
    pending = pending.subarray(nul + 1);
    const out = Buffer.from(JSON.stringify({ id: msg.id, result: { echo: msg.params } }) + "\\0");
    let off = 0;
    while (off < out.length) {
      try { off += fs.writeSync(4, out, off); } catch (e) { if (e.code !== "EAGAIN") throw e; }
    }
    nul = pending.indexOf(0);
  }
}
`;

describe("supportsCdpPipe", () => {
  test("requires the caller-owned socket-fd stdio slots added in Bun 1.4.0", () => {
    expect(supportsCdpPipe("1.3.11")).toBe(false);
    expect(supportsCdpPipe("1.4.0")).toBe(true);
    expect(supportsCdpPipe("1.4.5")).toBe(true);
  });
});

describe("spawnWithCdpPipe", () => {
  test.skipIf(supportsCdpPipe())("refuses to start a browser on a Bun without socket-fd slots", () => {
    expect(() => spawnWithCdpPipe(process.execPath, ["-e", ""])).toThrow(/Bun >= 1\.4\.0/);
  });

  test.skipIf(!supportsCdpPipe())(
    "talks NUL-framed JSON to the child over fds 3 and 4",
    async () => {
      const child = spawnWithCdpPipe(process.execPath, ["-e", ECHO_CHILD]);
      const conn = new CdpConnection(child.pipe);
      try {
        const small = await conn.call("Echo", { text: "héllo ✓" }, 5_000);
        expect(small).toEqual({ echo: { text: "héllo ✓" } });

        const big = "é✓-".repeat(100_000);
        const large = await conn.call("Echo", { text: big }, 5_000);
        expect(large).toEqual({ echo: { text: big } });
      } finally {
        conn.close();
        child.kill("SIGTERM");
      }
    },
    15_000,
  );

  test.skipIf(!supportsCdpPipe())(
    "reports the pipe closed when the child exits",
    async () => {
      const child = spawnWithCdpPipe(process.execPath, ["-e", "process.exit(0)"]);
      const conn = new CdpConnection(child.pipe);
      try {
        await expect(conn.call("Browser.getVersion", {}, 5_000)).rejects.toBeInstanceOf(CdpPipeClosedError);
        expect(conn.closed).toBe(true);
      } finally {
        conn.close();
        child.kill("SIGTERM");
      }
    },
    15_000,
  );
});
