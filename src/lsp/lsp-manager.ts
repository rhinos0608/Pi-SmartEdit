/**
 * LSP Manager — Server lifecycle management.
 *
 * Manages LSP server connections per language ID, with lazy startup
 * and graceful fallback when servers are unavailable.
 */

import { constants } from "fs";
import { access } from "fs/promises";
import { delimiter } from "path";
import { resolve } from "path";

import { LSPConnection } from "./lsp-connection";
import { buildSpawnTargets, safeSpawnAsync } from "./spawn-utils.js";

export interface ServerConfig {
  command: string;
  args: string[];
  languageIds: string[];
  /**
   * Optional arguments used to verify the resolved executable actually runs
   * (for example an interpreter/shim with a missing component). When omitted,
   * discovery keeps its historical access(X_OK)-only behavior.
   */
  probeArgs?: string[];
}

export interface ExecutableProbeResult {
  ok: boolean;
  reason?: string;
}

export interface ManagedLSPConnection {
  initialize(rootUri: string): Promise<unknown>;
  shutdown(): Promise<void>;
  request(method: string, params?: unknown, signal?: AbortSignal): Promise<unknown>;
  notify(method: string, params?: unknown): Promise<void>;
  onNotification?(method: string, handler: (params: unknown) => void): () => void;
  isRunning?(): boolean;
  serverCapabilities?: unknown;
}

export interface LSPManagerOptions {
  serverConfigs?: ServerConfig[];
  connectionFactory?: (command: string, args: string[]) => ManagedLSPConnection;
  findExecutable?: (command: string) => Promise<string | null>;
  probeExecutable?: (commandPath: string, args: string[]) => Promise<ExecutableProbeResult>;
  probeTimeoutMs?: number;
  startupFailureCooldownMs?: number;
}

export interface LSPServerHealth {
  languageId: string;
  active: boolean;
  running: boolean;
  command?: string;
  /** Last discovery/probe/startup failure reason, when one is recorded. */
  lastError?: string;
}

export class LSPManager {
  private connections = new Map<string, ManagedLSPConnection>();
  private connectionConfigs = new Map<string, ServerConfig>();
  private rootUri: string;
  private serverConfigs: ServerConfig[];
  private connectionFactory: (command: string, args: string[]) => ManagedLSPConnection;
  private findExecutableOverride?: (command: string) => Promise<string | null>;
  private pendingServers = new Map<string, Promise<ManagedLSPConnection | null>>();
  private probeExecutable: (commandPath: string, args: string[]) => Promise<ExecutableProbeResult>;
  private probeTimeoutMs: number;
  private startupFailureCooldownMs: number;
  private probeCache = new Map<string, { promise: Promise<ExecutableProbeResult>; expiresAt: number }>();
  private startupFailures = new Map<string, { until: number }>();
  private lastFailureReasons = new Map<string, string>();

  private static readonly SERVER_CONFIGS: ServerConfig[] = [
    {
      command: "typescript-language-server",
      args: ["--stdio"],
      languageIds: ["typescript", "typescriptreact", "javascript", "javascriptreact"],
    },
    {
      command: "typescriptlangserver",
      args: ["--stdio"],
      languageIds: ["typescript", "typescriptreact", "javascript", "javascriptreact"],
    },
    {
      command: "pyright",
      args: ["--stdio"],
      languageIds: ["python"],
    },
    {
      command: "pylsp",
      args: ["--stdio"],
      languageIds: ["python"],
    },
    {
      command: "pyls",
      args: ["--stdio"],
      languageIds: ["python"],
    },
    {
      command: "jedi-language-server",
      args: ["--stdio"],
      languageIds: ["python"],
    },
    {
      command: "rust-analyzer",
      // rust-analyzer speaks stdio by default and rejects --stdio (exit 2).
      args: [],
      languageIds: ["rust"],
      probeArgs: ["--version"],
    },
    {
      command: "gopls",
      args: [],
      languageIds: ["go"],
    },
    {
      command: "java",
      args: ["-jar", "${JDT_LS_JAR}", "--stdio"],
      languageIds: ["java"],
    },
    {
      command: "jdtls",
      args: [],
      languageIds: ["java"],
    },
    {
      command: "solargraph",
      args: ["--stdio"],
      languageIds: ["ruby"],
    },
    {
      command: "vscode-json-language-server",
      args: ["--stdio"],
      languageIds: ["json"],
    },
    {
      command: "vscode-html-language-server",
      args: ["--stdio"],
      languageIds: ["html"],
    },
    {
      command: "vscode-css-language-server",
      args: ["--stdio"],
      languageIds: ["css"],
    },
    {
      command: "marksman",
      args: ["--stdio"],
      languageIds: ["markdown"],
    },
    {
      command: "clangd",
      args: [],
      languageIds: ["c", "cpp"],
    },
    {
      command: "omnisharp",
      args: ["--languageserver"],
      languageIds: ["csharp"],
    },
    {
      command: "csharp-ls",
      args: [],
      languageIds: ["csharp"],
    },
    {
      command: "bash-language-server",
      args: ["start"],
      languageIds: ["bash", "shellscript"],
    },
    {
      command: "intelephense",
      args: ["--stdio"],
      languageIds: ["php"],
    },
    {
      command: "phpactor",
      args: ["language-server"],
      languageIds: ["php"],
    },
  ];

  constructor(cwd: string, options: LSPManagerOptions = {}) {
    this.rootUri = `file://${resolve(cwd)}`;
    this.serverConfigs = options.serverConfigs ?? LSPManager.SERVER_CONFIGS;
    this.connectionFactory = options.connectionFactory ?? ((command, args) => new LSPConnection(command, args));
    this.findExecutableOverride = options.findExecutable;
    this.probeExecutable = options.probeExecutable ?? ((commandPath, args) => this.defaultProbe(commandPath, args));
    this.probeTimeoutMs = options.probeTimeoutMs ?? 3000;
    this.startupFailureCooldownMs = Math.max(0, options.startupFailureCooldownMs ?? 30_000);
  }

  async getServer(languageId: string): Promise<ManagedLSPConnection | null> {
    const pending = this.pendingServers.get(languageId);
    if (pending) return pending;
    const promise = this.getServerInner(languageId);
    this.pendingServers.set(languageId, promise);
    try { return await promise; }
    finally { this.pendingServers.delete(languageId); }
  }

  private async getServerInner(languageId: string): Promise<ManagedLSPConnection | null> {
    const existing = this.connections.get(languageId);
    if (existing) {
      if (this.isConnectionRunning(existing)) return existing;
      await this.removeServer(languageId);
    }

    const cachedFailure = this.startupFailures.get(languageId);
    if (cachedFailure) {
      if (cachedFailure.until > Date.now()) return null;
      this.startupFailures.delete(languageId);
    }

    const configs = this.serverConfigs.filter((config) =>
      config.languageIds.includes(languageId),
    );
    if (configs.length === 0) return null;

    let lastReason: string | undefined;
    let attemptedStartup = false;

    for (const config of configs) {
      const commandPath = await this.findExecutable(config.command);
      if (!commandPath) {
        lastReason ??= `executable "${config.command}" not found on PATH`;
        continue;
      }

      const args = this.resolveArgs(config);
      if (!args) {
        lastReason ??= `arguments for "${config.command}" could not be resolved`;
        continue;
      }

      if (config.probeArgs?.length) {
        attemptedStartup = true;
        const probe = await this.probeConfig(config, commandPath);
        if (!probe.ok) {
          lastReason = `"${config.command}" at ${commandPath} failed probe: ${probe.reason ?? "unknown error"}`;
          console.warn(`[smart-edit] Skipping LSP server "${config.command}": ${probe.reason ?? "probe failed"}`);
          continue;
        }
      }

      let conn: ManagedLSPConnection | null = null;
      try {
        attemptedStartup = true;
        conn = this.connectionFactory(commandPath, args);
        await conn.initialize(this.rootUri);
        this.connections.set(languageId, conn);
        this.connectionConfigs.set(languageId, config);
        this.startupFailures.delete(languageId);
        this.lastFailureReasons.delete(languageId);
        return conn;
      } catch (err) {
        lastReason = `failed to start "${config.command}": ${err instanceof Error ? err.message : String(err)}`;
        console.warn(`[smart-edit] Failed to start LSP server "${config.command}":`, err);
        if (conn) {
          await conn.shutdown().catch(() => undefined);
        }
      }
    }

    if (lastReason) {
      this.lastFailureReasons.set(languageId, lastReason);
      if (attemptedStartup && languageId === "rust") {
        this.startupFailures.set(languageId, {
          until: Date.now() + this.startupFailureCooldownMs,
        });
      }
    }

    return null;
  }

  async restartServer(languageId: string): Promise<ManagedLSPConnection | null> {
    await this.removeServer(languageId);
    return this.getServer(languageId);
  }

  async removeServer(languageId: string): Promise<void> {
    const existing = this.connections.get(languageId);
    this.connections.delete(languageId);
    this.connectionConfigs.delete(languageId);
    this.startupFailures.delete(languageId);
    this.lastFailureReasons.delete(languageId);
    // Explicit removal/restart is the recovery boundary: allow discovery and
    // probing to run fresh (for example after a rustup component is installed).
    this.probeCache.clear();
    if (existing) {
      await existing.shutdown().catch(() => undefined);
    }
  }

  getActiveLanguages(): string[] {
    return [...this.connections.entries()]
      .filter(([, connection]) => this.isConnectionRunning(connection))
      .map(([languageId]) => languageId)
      .sort();
  }

  async hasSuitableServer(languageId: string): Promise<boolean> {
    const cachedFailure = this.startupFailures.get(languageId);
    if (cachedFailure) {
      if (cachedFailure.until > Date.now()) return false;
      this.startupFailures.delete(languageId);
    }

    const configs = this.serverConfigs.filter((config) =>
      config.languageIds.includes(languageId),
    );

    let lastReason: string | undefined;
    for (const config of configs) {
      if (!this.resolveArgs(config)) continue;
      const commandPath = await this.findExecutable(config.command);
      if (!commandPath) {
        lastReason ??= `executable "${config.command}" not found on PATH`;
        continue;
      }
      if (config.probeArgs?.length) {
        const probe = await this.probeConfig(config, commandPath);
        if (!probe.ok) {
          lastReason = `"${config.command}" at ${commandPath} failed probe: ${probe.reason ?? "unknown error"}`;
          continue;
        }
      }
      this.lastFailureReasons.delete(languageId);
      return true;
    }
    if (lastReason) this.lastFailureReasons.set(languageId, lastReason);
    return false;
  }

  getServerHealth(languageId: string): LSPServerHealth {
    const connection = this.connections.get(languageId);
    const config = this.connectionConfigs.get(languageId);
    const lastError = this.lastFailureReasons.get(languageId);
    return {
      languageId,
      active: Boolean(connection),
      running: connection ? this.isConnectionRunning(connection) : false,
      command: config?.command,
      ...(lastError !== undefined ? { lastError } : {}),
    };
  }

  async shutdown(): Promise<void> {
    const shutdowns: Promise<void>[] = [];
    for (const languageId of this.connections.keys()) {
      shutdowns.push(this.removeServer(languageId));
    }
    await Promise.all(shutdowns);
    this.probeCache.clear();
    this.startupFailures.clear();
    this.lastFailureReasons.clear();
  }

  private resolveArgs(config: ServerConfig): string[] | null {
    return this.resolveArgList(config, config.args);
  }

  private resolveArgList(config: ServerConfig, rawArgs: string[]): string[] | null {
    if (!config.languageIds.includes("java")) return [...rawArgs];
    const jdtLsJar = process.env.JDT_LS_JAR;
    if (!jdtLsJar && rawArgs.includes("${JDT_LS_JAR}")) {
      console.warn("[smart-edit] JDT_LS_JAR environment variable is not set for Java LSP");
      return null;
    }
    return rawArgs.map((arg) => arg === "${JDT_LS_JAR}" ? jdtLsJar ?? arg : arg);
  }

  private async probeConfig(config: ServerConfig, commandPath: string): Promise<ExecutableProbeResult> {
    const rawProbeArgs = config.probeArgs;
    if (!rawProbeArgs || rawProbeArgs.length === 0) return { ok: true };
    const probeArgs = this.resolveArgList(config, rawProbeArgs);
    if (!probeArgs) return { ok: false, reason: "probe arguments could not be resolved" };

    const key = `${commandPath}\0${probeArgs.join("\0")}`;
    const now = Date.now();
    const cached = this.probeCache.get(key);
    if (cached && cached.expiresAt > now) return cached.promise;

    const promise = Promise.resolve()
      .then(() => this.probeExecutable(commandPath, probeArgs))
      .catch((err: unknown) => ({
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
      }));
    this.probeCache.set(key, {
      promise,
      expiresAt: now + this.startupFailureCooldownMs,
    });
    return promise;
  }

  private async defaultProbe(commandPath: string, args: string[]): Promise<ExecutableProbeResult> {
    const result = await safeSpawnAsync(commandPath, args, { timeout: this.probeTimeoutMs });
    if (result.status === 0) return { ok: true };
    const output = `${result.stderr}\n${result.stdout}`
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 3)
      .join(" ");
    const reason = output
      ? `probe failed (exit status ${result.status}): ${output}`
      : `probe failed (exit status ${result.status})`;
    return { ok: false, reason };
  }

  private isConnectionRunning(connection: ManagedLSPConnection): boolean {
    return connection.isRunning ? connection.isRunning() : true;
  }

  private async findExecutable(command: string): Promise<string | null> {
    if (this.findExecutableOverride) {
      return this.findExecutableOverride(command);
    }
    return this.findInPath(command);
  }

  private async findInPath(command: string): Promise<string | null> {
    const paths = (process.env.PATH || "").split(delimiter);
    for (const dir of paths) {
      const fullPath = resolve(dir, command);
      try {
        await access(fullPath, constants.X_OK);
        return fullPath;
      } catch {
        // Try next PATH entry.
      }
    }
    // On win32, npm/RubyGems shims live on PATH as `.cmd`/`.bat` files, so a
    // bare command name never matches the extensionless probe above. Reuse
    // buildSpawnTargets as the single source of truth for which suffixed
    // shims to try (suffix list + trailing dot/space trimming live there).
    // POSIX returns exactly one target with no batchFile, so this is a no-op
    // off win32: zero behavior change.
    if (process.platform === "win32") {
      const shims = buildSpawnTargets(command, [], "win32")
        .map((target) => target.batchFile)
        .filter((batchFile): batchFile is string => batchFile !== undefined);
      for (const shim of shims) {
        for (const dir of paths) {
          const fullPath = resolve(dir, shim);
          try {
            await access(fullPath, constants.F_OK);
            return fullPath;
          } catch {
            // Try next PATH entry.
          }
        }
      }
    }
    return null;
  }
}
