import { ownedOptions, stopOwnedChild } from "../owned-child.js";
/**
 * LSP Connection — Zero-dependency JSON-RPC over stdio.
 *
 * Implements the Language Server Protocol over Node.js child_process stdio.
 * Handles Content-Length header parsing, message serialization, and
 * request/response correlation with timeouts.
 */

import type { ChildProcess, SpawnOptions } from "child_process";
import { spawn } from "child_process";
import { buildPersistentSpawnTarget } from "./spawn-utils";

export interface LSPRequest {
  id: number;
  method: string;
  params?: unknown;
}

export interface LSPResponse {
  id: number;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface LSPNotification {
  method: string;
  params?: unknown;
}

type PendingCallback = {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

/**
 * A single LSP server connection via stdio.
 *
 * Usage:
 *   const conn = new LSPConnection("typescript-language-server", ["--stdio"]);
 *   await conn.initialize("file:///path/to/project");
 *   const result = await conn.request("textDocument/definition", { ... });
 *   await conn.shutdown();
 */
export class LSPConnection {
  private process: ChildProcess;
  private messageId = 0;
  private pending = new Map<number, PendingCallback>();
  private buffer = Buffer.alloc(0);
  private bufferLimit = 50 * 1024 * 1024; // 50MB max buffer before truncation
  private notificationHandlers = new Map<string, Array<(params: unknown) => void>>();
  private closed = false;
  private exitCode: number | null = null;
  private exitSignal: NodeJS.Signals | null = null;
  public serverCapabilities: unknown;
  private cleanupHandlers: Array<() => void> = [];

  /**
   * Create a new LSP connection by spawning a server process.
   * @param command  Absolute path or command name (resolved via PATH)
   * @param args     Arguments passed to the command
   */
  constructor(command: string, args: string[], options?: SpawnOptions) {
    // Route win32 `.cmd`/`.bat` shims through cmd.exe (Node CVE-2024-27980
    // mitigation rejects raw-spawning them with EINVAL). Gate fields stay
    // authoritative: caller options cannot override the pipe triple or the
    // mapped verbatim flag.
    const target = buildPersistentSpawnTarget(command, args);
    const { stdio: _ignoredStdio, windowsVerbatimArguments: _ignoredVerbatim, ...restOptions } = options ?? {};
    this.process = spawn(target.command, target.args, {
      ...restOptions, ...ownedOptions,
      stdio: ["pipe", "pipe", "pipe"],
      ...(target.windowsVerbatimArguments !== undefined
        ? { windowsVerbatimArguments: target.windowsVerbatimArguments }
        : {}),
    });

    // Handle stdout — parse Content-Length headers and dispatch JSON messages
    const onStdout = (chunk: Buffer) => { this.onData(chunk); };
    this.process.stdout?.on("data", onStdout);

    // Handle stderr separately (log but don't process as LSP messages)
    const onStderr = (_chunk: Buffer) => {
      // LSP servers write diagnostics and logs to stderr
      // We only log at debug level to avoid noise
    };
    this.process.stderr?.on("data", onStderr);

    // Suppress EPIPE errors on stdin — may fire if server closes stdin
    // before we finish writing. EPIPE after shutdown is handled separately.
    this.process.stdin?.on("error", () => {});

    // Handle process exit
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      this.closed = true;
      this.exitCode = code;
      this.exitSignal = signal;
      const reason = signal
        ? `LSP server killed by ${signal}`
        : `LSP server exited unexpectedly (code=${code})`;
      const err = new Error(reason);
      for (const [, cb] of this.pending) {
        if (cb.timer) clearTimeout(cb.timer);
        cb.reject(err);
      }
      this.pending.clear();
      this.notificationHandlers.clear();
    };
    this.process.on("exit", onExit);

    const onError = (err: Error) => {
      this.closed = true;
      // Process spawn failed — reject all pending requests.
      for (const [, cb] of this.pending) {
        if (cb.timer) clearTimeout(cb.timer);
        cb.reject(err);
      }
      this.pending.clear();
      this.notificationHandlers.clear();
    };
    this.process.on("error", onError);

    this.cleanupHandlers.push(() => {
      this.process.stdout?.removeListener("data", onStdout);
      this.process.stderr?.removeListener("data", onStderr);
      this.process.removeListener("exit", onExit);
      this.process.removeListener("error", onError);
    });

    // Allow Node event loop to exit even if this child is still running.
    // unref()-ing the ChildProcess alone is not enough: its stdio pipes are
    // separate handles that stay ref'd (actively read stdout/stderr keep
    // their PipeWrap alive) regardless of the child's own unref state, so an
    // abandoned connection nobody called shutdown() on can still block
    // process exit indefinitely. Unref every stdio stream too.
    this.process.unref();
    for (const stream of [this.process.stdin, this.process.stdout, this.process.stderr]) {
      (stream as unknown as { unref?: () => void } | null)?.unref?.();
    }
  }

  isRunning(): boolean {
    return !this.closed;
  }

  getBufferSize(): number {
    return this.buffer.length;
  }

  getExitState(): { code: number | null; signal: NodeJS.Signals | null } | null {
    if (!this.closed) return null;
    return { code: this.exitCode, signal: this.exitSignal };
  }

  /**
   * Initialize the LSP session.
   * Sends initialize request, waits for response, then sends initialized notification.
   */
  async initialize(rootUri: string): Promise<unknown> {
    const result = await this.request("initialize", {
      processId: process.pid,
      rootUri,
      capabilities: {
        textDocument: {
          diagnostic: { dynamicRegistration: true },
          declaration: { dynamicRegistration: true, linkSupport: true },
          definition: { dynamicRegistration: true, linkSupport: true },
          typeDefinition: { dynamicRegistration: true, linkSupport: true },
          implementation: { dynamicRegistration: true, linkSupport: true },
          references: { dynamicRegistration: true },
          hover: { dynamicRegistration: true, contentFormat: ["markdown", "plaintext"] },
          documentSymbol: {
            dynamicRegistration: true,
            hierarchicalDocumentSymbolSupport: true,
          },
          semanticTokens: {
            dynamicRegistration: true,
            requests: { range: true, full: true },
            tokenTypes: [
              "class", "enum", "interface", "namespace", "typeParameter", "type", "parameter", "variable", "property", "function", "method"
            ],
            tokenModifiers: [
              "declaration", "definition", "readonly", "static", "deprecated", "abstract", "async", "modification", "documentation", "defaultLibrary"
            ],
            formats: ["relative"],
          },
        },
      },
    });

    this.serverCapabilities = result;
    await this.notify("initialized", {});
    return result;
  }

  /**
   * Send an LSP request and wait for a response.
   * @param method  LSP method name (e.g., "textDocument/definition")
   * @param params  Request parameters
   * @returns The response result
   * @throws If the request times out (5s) or the server returns an error
   */
  async request(method: string, params?: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error(`LSP request "${method}" failed because the server is not running`));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error(`LSP request "${method}" was aborted`));
    }

    const id = ++this.messageId;
    return new Promise((resolve, reject) => {
      const abortHandler = () => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (!this.closed) {
          this.write({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id } });
        }
        reject(new Error(`LSP request "${method}" was aborted`));
      };

      if (signal) {
        signal.addEventListener("abort", abortHandler, { once: true });
      }

      const timer = setTimeout(() => {
        if (signal) {
          signal.removeEventListener("abort", abortHandler);
        }
        this.pending.delete(id);
        if (!this.closed) {
          this.write({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id } });
        }
        reject(
          new Error(`LSP request "${method}" timed out after 5s`)
        );
      }, 5000);

      this.pending.set(id, {
        resolve: (v) => {
          if (signal) signal.removeEventListener("abort", abortHandler);
          resolve(v);
        },
        reject: (e) => {
          if (signal) signal.removeEventListener("abort", abortHandler);
          reject(e);
        },
        timer
      });
      this.write({ jsonrpc: "2.0", id, method, params });

      // Keep the request timeout ref'd so callers don't get cancelled-by-parent
      // while awaiting server responses in Node's test runner.
    });
  }

  /**
   * Send a one-way LSP notification (no response expected).
   * @param method  LSP method name (e.g., "textDocument/didOpen")
   * @param params  Notification parameters
   */
  async notify(method: string, params?: unknown): Promise<void> {
    if (this.closed) return;
    this.write({ jsonrpc: "2.0", method, params });
  }

  /**
   * Register a handler for LSP notifications (e.g., textDocument/publishDiagnostics).
   * Supports multiple independent listeners per method (EventEmitter-style).
   * Returns an unsubscribe function to remove the listener.
   */
  onNotification(method: string, handler: (params: unknown) => void): () => void {
    const handlers = this.notificationHandlers.get(method) ?? [];
    handlers.push(handler);
    this.notificationHandlers.set(method, handlers);

    // Return an unsubscribe function
    return () => {
      const current = this.notificationHandlers.get(method);
      if (current) {
        const idx = current.indexOf(handler);
        if (idx !== -1) current.splice(idx, 1);
        if (current.length === 0) {
          this.notificationHandlers.delete(method);
        }
      }
    };
  }

  /**
   * Gracefully shut down the LSP server.
   *
   * Per LSP spec: after the shutdown response, send an `exit` notification
   * before closing stdin. This lets the server flush pending diagnostics,
   * indexing state, and other in-flight work before termination.
   */
  async shutdown(): Promise<void> {
    if (this.closed) {
      this.pending.clear();
      this.notificationHandlers.clear();
      return;
    }
    try {
      await this.request("shutdown");
    } catch {
      // Server may not support shutdown — that's ok
    }

    // LSP spec: exit notification after shutdown response.
    // Guard against EPIPE if the server already closed stdin.
    this.process.stdin?.once("error", () => {});
    await this.notify("exit", undefined);
    await new Promise((r) => setTimeout(r, 50)); // brief drain window

    this.process.stdin?.end();
    stopOwnedChild(this.process);
    this.closed = true;
    this.pending.clear();
    this.notificationHandlers.clear();
    for (const cleanup of this.cleanupHandlers) { cleanup(); }
    this.cleanupHandlers = [];
    this.buffer = Buffer.alloc(0);
  }

  private write(msg: object): void {
    if (!this.process.stdin) return;
    const content = JSON.stringify(msg);
    const header = `Content-Length: ${Buffer.byteLength(content, "utf-8")}\r\n\r\n`;
    this.process.stdin.write(header + content);
  }

  /**
   * Parse Content-Length headers and dispatch JSON messages from stdout.
   * Handles concatenated messages in a single chunk.
   */
  private onData(chunk: Buffer): void {
    const appended = Buffer.concat([this.buffer, chunk]);
    if (appended.length > this.bufferLimit) {
      // Content-Length is byte-based, so keep the receive buffer byte-based too.
      // Overflow means framing is no longer trustworthy; fail in-flight work.
      const err = new Error(
        `LSP receive buffer exceeded ${this.bufferLimit} bytes; aborting connection`
      );
      for (const [, cb] of this.pending) {
        if (cb.timer) clearTimeout(cb.timer);
        cb.reject(err);
      }
      this.pending.clear();
      this.notificationHandlers.clear();
      this.buffer = Buffer.alloc(0);
      this.closed = true;
      for (const cleanup of this.cleanupHandlers) { cleanup(); }
      this.cleanupHandlers = [];
      try { stopOwnedChild(this.process); } catch { /* already dead */ }
      return;
    }
    this.buffer = appended;

    while (this.buffer.length > 0) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;

      // LSP headers are ASCII; other headers may precede Content-Length.
      const headerText = this.buffer.subarray(0, headerEnd).toString("ascii");
      const headerMatch = headerText.match(
        /(?:^|\r\n)Content-Length:\s*(\d+)(?:\r\n|$)/i
      );
      if (!headerMatch) break;

      const contentLength = Number.parseInt(headerMatch[1], 10);
      const bodyStart = headerEnd + 4;
      const bodyEnd = bodyStart + contentLength;
      if (this.buffer.length < bodyEnd) break;

      const body = this.buffer.subarray(bodyStart, bodyEnd).toString("utf8");
      this.buffer = this.buffer.subarray(bodyEnd);

      try {
        const message = JSON.parse(body) as { id?: number; error?: unknown; result?: unknown; method?: string; params?: unknown };

        // A JSON-RPC response has an id and no method. Server-initiated
        // requests also carry an id, and may numerically collide with one of
        // our client request ids, so never let id+method settle a pending call.
        if (message.id != null && !message.method && this.pending.has(message.id)) {
          const cb = this.pending.get(message.id);
          if (!cb) break;
          this.pending.delete(message.id);
          if (cb.timer) clearTimeout(cb.timer);

          const errorObj = message.error;
          if (errorObj && typeof errorObj === "object") {
            cb.reject(
              new Error(
                `LSP error: ${(errorObj as { message?: string }).message ?? "Unknown"} (code: ${(errorObj as { code?: number }).code ?? 0})`
              )
            );
          } else {
            cb.resolve(message.result ?? null);
          }
        }

        if (message.method) {
          const handlers = this.notificationHandlers.get(message.method);
          if (handlers) {
            for (const handler of handlers) {
              try {
                handler(message.params);
              } catch (err) {
                console.warn(`[LSP] notification handler for "${message.method}" threw:`, err);
              }
            }
          }
        }
      } catch {
        // Malformed JSON — skip the framed message and continue.
      }
    }
  }
}
