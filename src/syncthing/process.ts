/**
 * Supervisor for the per-vault embedded Syncthing process.
 *
 * Responsibilities: pick a free localhost GUI port, keep a stable random API
 * key, spawn `syncthing serve`, adopt an orphaned instance left by a crashed
 * Obsidian, relaunch on Syncthing's "restart requested" exit, and stop cleanly.
 */
import { ChildProcess, execFileSync, spawn } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as net from "net";
import { SyncthingClient } from "./client";
import type { InstancePaths } from "./paths";

/** Syncthing exits with this code when a restart was requested via the API. */
const EXIT_RESTART = 3;

interface InstanceState {
  apiKey: string;
  guiPort: number;
  pid?: number;
  /** Set once the vault folder has been created by this instance (used for "already synced elsewhere" detection). */
  folderCreated?: boolean;
}

export interface ProcessEvents {
  /** Syncthing output line. */
  log?: (line: string) => void;
  /** Process exited unexpectedly (not via stop()). */
  crashed?: (code: number | null, signal: string | null, tail: string[]) => void;
  /** Process was relaunched after a restart request. */
  restarted?: (client: SyncthingClient) => void;
}

/**
 * Ask the OS for a free TCP port on localhost.
 * @returns Port number.
 */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Check whether a TCP port on localhost is free.
 * @param port Port to probe.
 * @returns True if it can be bound.
 */
function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

/**
 * Whether a PID refers to a live process that is a Syncthing binary.
 * Guards against PID reuse before we kill anything.
 * @param pid Process id.
 * @returns True if alive and named syncthing (non-Windows); alive-only on Windows.
 */
function isLiveSyncthing(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === "win32") return false; // cannot cheaply verify; never kill blindly
  try {
    const comm = execFileSync("ps", ["-p", String(pid), "-o", "comm="], { encoding: "utf8" });
    return /syncthing/i.test(comm);
  } catch {
    return false;
  }
}

/** Sleep helper. */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Runs and supervises one embedded Syncthing instance. */
export class EmbeddedSyncthing {
  private child: ChildProcess | null = null;
  private adoptedPid: number | null = null;
  private stopping = false;
  private state!: InstanceState;
  private readonly tail: string[] = [];
  /** True once the launched process answered the API; exits before that are startup failures, not crashes. */
  private ready = false;

  /**
   * @param binary Absolute path to the Syncthing executable.
   * @param paths Instance directories.
   * @param events Lifecycle callbacks.
   */
  constructor(
    private readonly binary: string,
    private readonly paths: InstancePaths,
    private readonly events: ProcessEvents = {},
  ) {}

  /** @returns Recent Syncthing output plus supervisor lines, read from the instance log file. */
  get recentOutput(): string[] {
    return this.logTail(200);
  }

  /**
   * Last lines of the instance log file.
   * @param n Number of lines.
   * @returns Lines (oldest first).
   */
  logTail(n: number): string[] {
    try {
      const fd = fs.openSync(this.paths.logFile, "r");
      try {
        const size = fs.fstatSync(fd).size;
        const len = Math.min(size, 128 * 1024);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, size - len);
        return buf.toString("utf8").split(/\r?\n/).filter(Boolean).slice(-n);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return [...this.tail].slice(-n);
    }
  }

  /** @returns Whether this instance has created the vault folder before. */
  get folderCreated(): boolean {
    return !!this.state?.folderCreated;
  }

  /** Persist that the vault folder now belongs to this instance. */
  markFolderCreated(): void {
    this.state.folderCreated = true;
    this.saveState();
  }

  /**
   * Start (or adopt) the instance and wait until the REST API is ready.
   * @param readyTimeoutMs How long to wait for the API.
   * @returns A client bound to the running instance.
   */
  async start(readyTimeoutMs = 60_000): Promise<SyncthingClient> {
    this.stopping = false;
    fs.mkdirSync(this.paths.home, { recursive: true });
    this.state = this.loadState();

    // Reuse an instance orphaned by a previous Obsidian session (crash/force quit).
    if (this.state.pid && this.state.guiPort) {
      const client = this.clientFor(this.state.guiPort);
      if (await client.ping(2000)) {
        this.adoptedPid = this.state.pid;
        this.log(`[plugin] adopted running Syncthing (pid ${this.state.pid})`);
        return client;
      }
      if (isLiveSyncthing(this.state.pid)) {
        // Either a hung orphan or a predecessor that is still shutting down
        // (Syncthing v2 can take ~10s, e.g. right after the plugin was
        // disabled and re-enabled). SIGTERM is a graceful stop either way.
        const pid = this.state.pid;
        this.log(`[plugin] waiting for previous Syncthing (pid ${pid}) to exit`);
        this.signal(pid, "SIGTERM");
        for (let i = 0; i < 200 && this.alive(pid); i++) await sleep(100);
        if (this.alive(pid)) {
          this.log(`[plugin] previous Syncthing did not exit; sending SIGKILL`);
          this.signal(pid, "SIGKILL");
          for (let i = 0; i < 20 && this.alive(pid); i++) await sleep(100);
        }
      }
    }

    if (!this.state.guiPort || !(await portIsFree(this.state.guiPort))) {
      this.state.guiPort = await freePort();
    }
    this.saveState();

    // The database lock can still be held briefly by an exiting predecessor
    // that we could not see (e.g. state file from another plugin instance).
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.launch(readyTimeoutMs);
      } catch (e) {
        const locked = this.logTail(10).some((l) => /acquire lock/i.test(l));
        if (!locked || attempt >= 5 || this.stopping) throw e;
        this.log(`[plugin] database locked by another Syncthing; retrying (${attempt}/4)`);
        await sleep(3000);
      }
    }
  }

  /**
   * Spawn the process and wait for readiness.
   * @param readyTimeoutMs API readiness timeout.
   * @returns Ready client.
   */
  private async launch(readyTimeoutMs: number): Promise<SyncthingClient> {
    const port = this.state.guiPort;
    this.rotateLog();
    const args = [
      "serve",
      `--home=${this.paths.home}`,
      `--gui-address=http://127.0.0.1:${port}`,
      `--gui-apikey=${this.state.apiKey}`,
      "--no-browser",
      "--no-restart",
      "--no-upgrade",
    ];
    this.log(`[plugin] starting ${this.binary} ${args.join(" ").replace(this.state.apiKey, "***")}`);
    // Syncthing writes straight to the log file rather than a pipe: if Obsidian
    // (or the headless runner) dies, a pipe would break and Go processes exit
    // with SIGPIPE on their next log line, killing an instance we want to adopt.
    const logFd = fs.openSync(this.paths.logFile, "a");
    const child = spawn(this.binary, args, {
      // STNODEFAULTFOLDER keeps v1.x from creating ~/Sync; harmless on v2.
      env: { ...process.env, STNODEFAULTFOLDER: "1", STNOUPGRADE: "1" },
      stdio: ["ignore", logFd, logFd],
      windowsHide: true,
      // Syncthing runs a monitor process plus a worker child. A dedicated
      // process group lets us signal both at once (POSIX only).
      detached: process.platform !== "win32",
    });
    fs.closeSync(logFd); // the child holds its own copy
    this.child = child;
    this.adoptedPid = null;
    this.ready = false;

    let exited = false;
    let exitInfo = "";
    child.on("error", (e) => {
      exited = true;
      exitInfo = String(e);
      this.log(`[plugin] spawn error: ${String(e)}`);
    });
    child.on("exit", (code, signal) => {
      exited = true;
      exitInfo = `code ${code}, signal ${signal}`;
      this.onExit(child, code, signal);
    });

    if (child.pid) {
      this.state.pid = child.pid;
      this.saveState();
    }

    const client = this.clientFor(port);
    const deadline = Date.now() + readyTimeoutMs;
    while (Date.now() < deadline) {
      if (exited) {
        throw new Error(`Syncthing exited during startup (${exitInfo}).\n${this.logTail(15).join("\n")}`);
      }
      if (await client.ping(1500)) {
        this.ready = true;
        return client;
      }
      await sleep(300);
    }
    this.killChild();
    throw new Error(`Syncthing did not become ready within ${readyTimeoutMs / 1000}s.\n${this.logTail(15).join("\n")}`);
  }

  /**
   * Handle process exit: relaunch on restart requests, report crashes.
   * @param child The process that exited.
   * @param code Exit code.
   * @param signal Terminating signal.
   */
  private onExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child !== child) return;
    this.child = null;
    this.log(`[plugin] Syncthing exited (code ${code}, signal ${signal})`);
    // Startup failures are reported by launch(); only running instances "crash".
    if (this.stopping || !this.ready) return;
    if (code === EXIT_RESTART) {
      this.launch(60_000).then(
        (c) => this.events.restarted?.(c),
        (e) => this.events.crashed?.(code, signal, [String(e)]),
      );
      return;
    }
    this.events.crashed?.(code, signal, this.logTail(20));
  }

  /**
   * Stop the instance gracefully (REST shutdown, then signals).
   * @param client Client for the REST shutdown call (optional).
   */
  async stop(client?: SyncthingClient): Promise<void> {
    this.stopping = true;
    const pid = this.child?.pid ?? this.adoptedPid ?? undefined;
    if (client) {
      try {
        await client.shutdown();
      } catch (e) {
        this.log(`[plugin] REST shutdown failed, falling back to signals: ${String(e)}`);
      }
    }
    if (pid) {
      // A busy instance can take several seconds to close connections and the database.
      for (let i = 0; i < 150 && this.alive(pid); i++) await sleep(100);
      if (this.alive(pid)) {
        this.log(`[plugin] Syncthing still running after shutdown request; sending SIGTERM`);
        this.signal(pid, "SIGTERM");
        for (let i = 0; i < 50 && this.alive(pid); i++) await sleep(100);
        if (this.alive(pid)) {
          this.log(`[plugin] Syncthing ignored SIGTERM; sending SIGKILL`);
          this.signal(pid, "SIGKILL");
        }
      }
    }
    this.child = null;
    this.adoptedPid = null;
    if (this.state && pid) {
      // Another plugin instance (e.g. after disable/enable) may already have
      // started a new process and recorded its pid; never clobber that.
      const onDisk = this.loadState();
      if (onDisk.pid === pid) {
        delete onDisk.pid;
        this.state = onDisk;
        this.saveState();
      }
    }
  }

  /**
   * Synchronous best-effort termination for window unload, where async work
   * will not complete. Syncthing handles SIGTERM as a clean shutdown.
   */
  killSync(): void {
    this.stopping = true;
    this.killChild();
    if (this.adoptedPid) this.signal(this.adoptedPid, "SIGTERM");
  }

  /** Send SIGTERM to the spawned child (and its worker), if any. */
  private killChild(): void {
    if (this.child?.pid && this.child.exitCode === null) this.signal(this.child.pid, "SIGTERM");
  }

  /**
   * Signal Syncthing's whole process group (monitor + worker) on POSIX, or
   * just the pid on Windows.
   * @param pid Monitor pid (also the process group id, since we spawn detached).
   * @param sig Signal to send.
   */
  private signal(pid: number, sig: NodeJS.Signals): void {
    try {
      process.kill(process.platform === "win32" ? pid : -pid, sig);
    } catch {
      try {
        process.kill(pid, sig);
      } catch {
        // already gone
      }
    }
  }

  /**
   * Whether any process of the instance is still alive.
   * @param pid Monitor pid / process group id.
   * @returns True if the group (or pid) still exists.
   */
  private alive(pid: number): boolean {
    try {
      process.kill(process.platform === "win32" ? pid : -pid, 0);
      return true;
    } catch {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }
  }

  /** @returns Client for a GUI port using this instance's API key. */
  private clientFor(port: number): SyncthingClient {
    return new SyncthingClient({ baseUrl: `http://127.0.0.1:${port}`, apiKey: this.state.apiKey });
  }

  /** Load or initialise the persisted instance state. */
  private loadState(): InstanceState {
    try {
      const s = JSON.parse(fs.readFileSync(this.paths.stateFile, "utf8")) as InstanceState;
      if (s.apiKey) return s;
    } catch {
      // First run (or unreadable state): generate a fresh key below.
    }
    return { apiKey: crypto.randomBytes(24).toString("base64url"), guiPort: 0 };
  }

  /** Persist instance state with owner-only permissions (it holds the API key). */
  private saveState(): void {
    fs.mkdirSync(this.paths.root, { recursive: true });
    fs.writeFileSync(this.paths.stateFile, JSON.stringify(this.state, null, 2), { mode: 0o600 });
  }

  /** Keep one previous log generation once the file exceeds 5 MB. */
  private rotateLog(): void {
    try {
      if (fs.statSync(this.paths.logFile).size > 5 * 1024 * 1024) fs.renameSync(this.paths.logFile, this.paths.logFile + ".old");
    } catch {
      // No log yet.
    }
  }

  /** Record a supervisor line to the ring buffer, the shared log file and the listener. */
  private log(line: string): void {
    this.tail.push(line);
    if (this.tail.length > 200) this.tail.shift();
    try {
      fs.mkdirSync(this.paths.root, { recursive: true });
      fs.appendFileSync(this.paths.logFile, `${new Date().toISOString()} ${line}\n`);
    } catch {
      // Logging must never break supervision.
    }
    this.events.log?.(line);
  }
}
