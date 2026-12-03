// ---------------------------------------------------------------------------
// CDP pipe transport — Chrome's --remote-debugging-pipe
// Chrome reads NUL-terminated JSON commands from fd 3 and writes replies and
// events to fd 4. No TCP listener or DevToolsActivePort file is created, so
// only the process that spawned Chrome can drive it.
// ---------------------------------------------------------------------------

import { connect, type NetConnectOpts } from "node:net";
import { BrowserDataError } from "@core/errors/index.ts";

export interface CdpPipe {
  send(message: string): void;
  onMessage(handler: (message: string) => void): void;
  onClose(handler: () => void): void;
  close(): void;
}

export interface CdpChildProcess {
  kill(signal?: NodeJS.Signals | number): void;
  readonly pipe: CdpPipe;
}

export type SpawnFn = (command: string, args: readonly string[]) => CdpChildProcess;

export class CdpPipeClosedError extends BrowserDataError {}

const NUL = 0;

export function createNulFrameDecoder(onFrame: (frame: string) => void): (chunk: Uint8Array) => void {
  let partial: Buffer[] = [];
  return (chunk) => {
    const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let start = 0;
    let end = buf.indexOf(NUL, start);
    while (end !== -1) {
      partial.push(buf.subarray(start, end));
      const frame = Buffer.concat(partial).toString("utf-8");
      partial = [];
      onFrame(frame);
      start = end + 1;
      end = buf.indexOf(NUL, start);
    }
    if (start < buf.length) partial.push(Buffer.from(buf.subarray(start)));
  };
}

function socketPipe(writeFd: number, readFd: number): CdpPipe {
  // Bun only adopts an inherited fd through net.connect({ fd }); new Socket({ fd })
  // stays closed. @types/node does not model a bare fd here.
  const toBrowser = connect({ fd: writeFd } as NetConnectOpts);
  const fromBrowser = connect({ fd: readFd } as NetConnectOpts);
  const messageHandlers: Array<(message: string) => void> = [];
  const closeHandlers: Array<() => void> = [];
  let closed = false;

  const finish = (): void => {
    if (closed) return;
    closed = true;
    toBrowser.destroy();
    fromBrowser.destroy();
    for (const h of closeHandlers) h();
  };

  const decode = createNulFrameDecoder((frame) => {
    for (const h of messageHandlers) h(frame);
  });
  fromBrowser.on("data", decode);
  fromBrowser.on("close", finish);
  fromBrowser.on("error", finish);
  toBrowser.on("close", finish);
  toBrowser.on("error", finish);

  return {
    send: (message) => {
      if (!closed) toBrowser.write(`${message}\0`);
    },
    onMessage: (handler) => {
      messageHandlers.push(handler);
    },
    onClose: (handler) => {
      closeHandlers.push(handler);
    },
    close: finish,
  };
}

// Extra stdio slots need the caller-owned "socket-fd" mode from Bun 1.4.0.
// Older Bun closes the parent ends of extra "pipe" slots itself, so wrapping
// them in net.connect would double-close them; refuse instead of degrading.
const MIN_BUN_FOR_CDP_PIPE = "1.4.0";

export function supportsCdpPipe(version: string = Bun.version): boolean {
  return Bun.semver.satisfies(version, `>=${MIN_BUN_FOR_CDP_PIPE}`);
}

export const spawnWithCdpPipe: SpawnFn = (command, args) => {
  if (!supportsCdpPipe()) {
    throw new BrowserDataError(
      `CDP login needs Bun >= ${MIN_BUN_FOR_CDP_PIPE} (running ${Bun.version}); upgrade Bun or use \`af auth --manual\``,
    );
  }
  const proc = Bun.spawn([command, ...args], {
    stdio: ["ignore", "ignore", "ignore", "socket-fd", "socket-fd"],
  });
  const toBrowserFd = proc.stdio[3];
  const fromBrowserFd = proc.stdio[4];
  if (typeof toBrowserFd !== "number" || typeof fromBrowserFd !== "number") {
    proc.kill();
    throw new BrowserDataError("could not open the DevTools pipe to the browser");
  }
  return {
    kill: (signal) => proc.kill(signal),
    pipe: socketPipe(toBrowserFd, fromBrowserFd),
  };
};

// --- Connection -------------------------------------------------------------

export interface CdpSessionHandlers {
  onMessage(message: Record<string, unknown>): void;
  onDetached(reason: string): void;
}

interface PendingCall {
  method: string;
  resolve(result: Record<string, unknown>): void;
  reject(err: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * One browser-level CDP connection over a pipe. Page targets are reached as
 * flattened sessions on the same pipe: their traffic carries a `sessionId`
 * and is routed to the handlers registered for it.
 */
export class CdpConnection {
  private nextId = 0;
  private isClosed = false;
  private readonly pending = new Map<number, PendingCall>();
  private readonly sessions = new Map<string, CdpSessionHandlers>();
  // A detach can arrive in the same read as the attach reply, before the
  // caller has registered the new session.
  private readonly detachedSessions = new Set<string>();

  constructor(private readonly pipe: CdpPipe) {
    pipe.onMessage((frame) => this.dispatch(frame));
    pipe.onClose(() => this.shutdown("Chrome closed the DevTools pipe"));
  }

  get closed(): boolean {
    return this.isClosed;
  }

  post(method: string, params: Record<string, unknown> = {}, sessionId?: string): number {
    const id = this.allocateId();
    this.write(id, method, params, sessionId);
    return id;
  }

  call(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    if (this.isClosed) return Promise.reject(new CdpPipeClosedError(`Chrome closed the DevTools pipe (${method})`));
    return new Promise((resolve, reject) => {
      const id = this.allocateId();
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BrowserDataError(`CDP ${method} got no reply within ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.write(id, method, params);
    });
  }

  registerSession(sessionId: string, handlers: CdpSessionHandlers): void {
    if (this.isClosed || this.detachedSessions.has(sessionId)) {
      queueMicrotask(() => handlers.onDetached("target detached"));
      return;
    }
    this.sessions.set(sessionId, handlers);
  }

  unregisterSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  close(): void {
    this.shutdown("DevTools pipe closed");
    this.pipe.close();
  }

  private allocateId(): number {
    this.nextId += 1;
    return this.nextId;
  }

  private write(id: number, method: string, params: Record<string, unknown>, sessionId?: string): void {
    if (this.isClosed) return;
    this.pipe.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
  }

  private shutdown(reason: string): void {
    if (this.isClosed) return;
    this.isClosed = true;
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(new CdpPipeClosedError(`${reason} (${call.method})`));
    }
    this.pending.clear();
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    for (const s of sessions) s.onDetached(reason);
  }

  private dispatch(frame: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(frame);
    } catch {
      return;
    }
    if (typeof msg !== "object" || msg === null || Array.isArray(msg)) return;
    const message = msg as Record<string, unknown>;

    if (typeof message.sessionId === "string") {
      this.sessions.get(message.sessionId)?.onMessage(message);
      return;
    }

    if (typeof message.id === "number") {
      const call = this.pending.get(message.id);
      if (!call) return;
      this.pending.delete(message.id);
      clearTimeout(call.timer);
      const error = message.error as { message?: unknown } | undefined;
      if (error) {
        call.reject(new BrowserDataError(`CDP ${call.method} failed: ${String(error.message ?? "unknown error")}`));
      } else {
        const result = message.result;
        call.resolve(typeof result === "object" && result !== null ? (result as Record<string, unknown>) : {});
      }
      return;
    }

    if (message.method === "Target.detachedFromTarget") {
      const params = message.params as { sessionId?: unknown } | undefined;
      if (typeof params?.sessionId !== "string") return;
      const handlers = this.sessions.get(params.sessionId);
      this.sessions.delete(params.sessionId);
      if (handlers) handlers.onDetached("target detached");
      else this.detachedSessions.add(params.sessionId);
    }
  }
}
