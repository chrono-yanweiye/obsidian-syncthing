/**
 * Embedded Syncthing for Obsidian.
 *
 * Lifecycle: on layout ready the plugin resolves (or downloads) a Syncthing
 * binary, starts a private instance for this vault, registers the vault as a
 * Syncthing folder and keeps a live status. The user only adds peer devices.
 */
import * as fs from "fs";
import * as path from "path";
import { FileSystemAdapter, Notice, Plugin, requestUrl, TAbstractFile } from "obsidian";
import { registerCli } from "./cli";
import { initI18n, t } from "./i18n";
import { DEFAULT_SETTINGS, PluginSettings } from "./settings";
import { BinaryInfo, downloadBinary, Fetcher, resolveBinary } from "./syncthing/binary";
import { SyncthingClient } from "./syncthing/client";
import { instancePaths } from "./syncthing/paths";
import { EmbeddedSyncthing } from "./syncthing/process";
import { parseConflict, ConflictInfo } from "./sync/conflicts";
import { SyncController } from "./sync/controller";
import { deriveFolderId } from "./sync/folderId";
import { buildManagedPatterns } from "./sync/ignores";
import { SyncPhase, SyncSnapshot } from "./sync/status";
import { AddDeviceModal, ConflictsModal, ForeignFolderModal, PendingDeviceModal, PendingFolderModal, StatusModal } from "./ui/modals";
import { EmbeddedSyncthingSettingTab } from "./ui/settingsTab";
import { StatusBar } from "./ui/statusBar";

/** Fetcher backed by Obsidian's requestUrl (no CORS, follows redirects). */
const obsidianFetcher: Fetcher = async (url, headers) => {
  const r = await requestUrl({ url, headers, throw: false });
  if (r.status < 200 || r.status >= 300) throw new Error(`GET ${url} failed with HTTP ${r.status}`);
  return r.arrayBuffer;
};

/** Snapshot used while no controller is running. */
function idleSnapshot(phase: SyncPhase, error?: string): SyncSnapshot {
  return {
    phase,
    progress: null,
    direction: null,
    myId: "",
    folderId: "",
    folderState: "",
    localNeedBytes: 0,
    localNeedItems: 0,
    globalBytes: 0,
    globalFiles: 0,
    peers: [],
    errors: error ? [error] : [],
    updatedAt: Date.now(),
  };
}

export default class EmbeddedSyncthingPlugin extends Plugin {
  settings: PluginSettings = { ...DEFAULT_SETTINGS };
  proc: EmbeddedSyncthing | null = null;
  ctl: SyncController | null = null;
  binary: BinaryInfo | null = null;
  snapshot: SyncSnapshot = idleSnapshot("stopped");
  /** Plugin + Syncthing log lines for the settings view (external mode has no process log). */
  readonly log: string[] = [];
  private statusBar: StatusBar | null = null;
  private changeListeners = new Set<() => void>();
  private startPromise: Promise<void> | null = null;
  private crashTimes: number[] = [];

  /** Plugin entry point. */
  async onload(): Promise<void> {
    initI18n();
    await this.loadSettings();

    this.statusBar = new StatusBar(this.addStatusBarItem(), () => this.openStatus());
    this.statusBar.setVisible(this.settings.showStatusBar);
    this.statusBar.update(this.snapshot);

    this.addSettingTab(new EmbeddedSyncthingSettingTab(this.app, this));
    this.registerCommands();
    registerCli(this);

    // Obsidian may exit without awaiting onunload; make sure Syncthing gets a SIGTERM.
    this.registerDomEvent(window, "beforeunload", () => this.proc?.killSync());

    this.app.workspace.onLayoutReady(() => {
      // Registered after layout-ready so the initial vault load does not fire a scan per file.
      this.registerVaultEvents();
      if (this.settings.enabled) void this.startSync();
    });
  }

  /** Plugin teardown: stop Syncthing (best effort; Obsidian does not await this). */
  onunload(): void {
    void this.stopSync();
  }

  // ---- settings ----------------------------------------------------------------

  /** Load settings merged with defaults. */
  async loadSettings(): Promise<void> {
    this.settings = { ...DEFAULT_SETTINGS, ...((await this.loadData()) ?? {}) };
  }

  /** Persist settings. */
  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.statusBar?.setVisible(this.settings.showStatusBar);
  }

  // ---- vault info ----------------------------------------------------------------

  /** @returns Absolute vault path (desktop only). */
  vaultPath(): string {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) throw new Error("Embedded Syncthing requires the desktop app");
    return adapter.getBasePath();
  }

  /** @returns Folder ID currently in use (or the one that will be used). */
  effectiveFolderId(): string {
    return this.ctl?.folderId || this.settings.folderId || deriveFolderId(this.app.vault.getName());
  }

  /** @returns Managed ignore patterns, for copying to official Syncthing clients. */
  managedIgnorePatterns(): string[] {
    return buildManagedPatterns({
      configDir: this.app.vault.configDir,
      pluginId: this.manifest.id,
      syncConfigDir: this.settings.syncConfigDir,
      extraPatterns: this.settings.extraIgnores.split(/\r?\n/),
    });
  }

  // ---- change notification -----------------------------------------------------------

  /**
   * Subscribe to status/config changes (used by open modals and settings).
   * @param fn Callback.
   * @returns Unsubscribe function.
   */
  onChange(fn: () => void): () => void {
    this.changeListeners.add(fn);
    return () => this.changeListeners.delete(fn);
  }

  /** Notify subscribers and refresh the status bar. */
  private emitChange(): void {
    this.statusBar?.update(this.snapshot);
    for (const fn of this.changeListeners) {
      try {
        fn();
      } catch (e) {
        console.error("[embedded-syncthing] change listener failed", e);
      }
    }
  }

  /**
   * Plugin log plus the tail of the Syncthing instance log.
   * @param n Lines from each source.
   * @returns Printable text.
   */
  logText(n = 80): string {
    const parts = [...this.log.slice(-n)];
    const st = this.proc?.logTail(n) ?? [];
    if (st.length) parts.push("--- syncthing.log ---", ...st);
    return parts.join("\n") || "(empty)";
  }

  /**
   * Record a log line.
   * @param line Message.
   */
  addLog(line: string): void {
    this.log.push(`${new Date().toISOString().slice(11, 19)} ${line}`);
    if (this.log.length > 300) this.log.shift();
  }

  // ---- lifecycle ----------------------------------------------------------------

  /** @returns Whether sync is running. */
  get running(): boolean {
    return !!this.ctl;
  }

  /**
   * Start syncing (idempotent; concurrent calls share one start).
   * @returns Resolves when started or failed (errors are reported, not thrown).
   */
  startSync(): Promise<void> {
    if (this.ctl) return Promise.resolve();
    if (!this.startPromise) {
      this.startPromise = this.doStart().finally(() => (this.startPromise = null));
    }
    return this.startPromise;
  }

  /** Implementation of {@link startSync}. */
  private async doStart(): Promise<void> {
    this.snapshot = idleSnapshot("starting");
    this.emitChange();
    try {
      const vaultPath = this.vaultPath();
      let client: SyncthingClient;

      if (this.settings.mode === "external") {
        if (!this.settings.externalApiKey) throw new Error("External mode needs the Syncthing API key (plugin settings → Advanced)");
        client = new SyncthingClient({ baseUrl: this.settings.externalUrl, apiKey: this.settings.externalApiKey });
        if (!(await client.ping(5000))) throw new Error(`Cannot reach Syncthing at ${this.settings.externalUrl} with the configured API key`);
        this.addLog(`Connected to external Syncthing at ${this.settings.externalUrl}`);
      } else {
        this.binary = await this.ensureBinary();
        const paths = instancePaths(vaultPath);
        this.proc = new EmbeddedSyncthing(this.binary.path, paths, {
          log: (l) => this.addLog(l),
          crashed: (code, signal) => this.onCrash(code, signal),
          restarted: () => this.addLog("Syncthing restarted"),
        });
        client = await this.proc.start();

        // Guard against two Syncthing instances managing the same directory.
        if (!this.proc.folderCreated && fs.existsSync(path.join(vaultPath, ".stfolder"))) {
          const known = (await client.folders()).some((f) => path.resolve(f.path) === path.resolve(vaultPath));
          if (!known) {
            const choice = await new ForeignFolderModal(this.app).choose();
            if (choice === "external") {
              await this.proc.stop(client);
              this.proc = null;
              this.settings.mode = "external";
              await this.saveSettings();
              this.snapshot = idleSnapshot("stopped");
              this.emitChange();
              // Let the user confirm/enter the existing Syncthing's connection details.
              (this.app as any).setting?.open?.();
              (this.app as any).setting?.openTabById?.(this.manifest.id);
              return;
            }
            if (choice === "cancel") {
              await this.proc.stop(client);
              this.proc = null;
              this.snapshot = idleSnapshot("stopped");
              this.emitChange();
              return;
            }
          }
        }
      }

      const ctl = new SyncController({
        client,
        vaultPath,
        vaultName: this.app.vault.getName(),
        configDir: this.app.vault.configDir,
        pluginId: this.manifest.id,
        mode: this.settings.mode,
        getSettings: () => this.settings,
        log: (m) => this.addLog(m),
      });
      ctl.on({
        status: (s) => {
          this.snapshot = s;
          this.emitChange();
        },
        pendingDevice: (id, info) => {
          if (this.settings.promptForPendingDevices) new PendingDeviceModal(this, id, info).open();
          this.emitChange();
        },
        pendingFolder: (folderId, deviceId, offer) => {
          new PendingFolderModal(this, folderId, deviceId, offer).open();
        },
        folderIdChanged: (id) => {
          this.settings.folderId = id;
          void this.saveSettings();
        },
      });
      const { created } = await ctl.init();
      if (created) this.proc?.markFolderCreated();
      this.ctl = ctl;
      ctl.start();
      this.snapshot = await ctl.refresh();
      this.emitChange();
      this.warnIfObsidianSyncEnabled();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.addLog(`Start failed: ${msg}`);
      console.error("[embedded-syncthing] start failed", e);
      new Notice(t("notice.startFailed", { error: msg.split("\n")[0] }), 10_000);
      if (this.proc) {
        await this.proc.stop().catch(() => undefined);
        this.proc = null;
      }
      this.snapshot = idleSnapshot("error", msg);
      this.emitChange();
    }
  }

  /**
   * Find a Syncthing binary or download the official release.
   * @returns Binary info.
   */
  private async ensureBinary(): Promise<BinaryInfo> {
    const found = await resolveBinary(this.settings.binaryPath);
    if (found) {
      this.addLog(`Using Syncthing ${found.version} (${found.source}) at ${found.path}`);
      return found;
    }
    if (!this.settings.allowDownload) throw new Error(t("notice.noBinary"));
    return this.downloadSyncthing();
  }

  /**
   * Download (or update) the managed Syncthing binary with progress notices.
   * @returns Installed binary info.
   */
  async downloadSyncthing(): Promise<BinaryInfo> {
    const notice = new Notice(t("notice.downloading", { msg: "" }), 0);
    try {
      const info = await downloadBinary(obsidianFetcher, undefined, (msg) => {
        notice.setMessage(t("notice.downloading", { msg }));
        this.addLog(msg);
      });
      return info;
    } finally {
      notice.hide();
    }
  }

  /**
   * Stop syncing and the embedded process.
   */
  async stopSync(): Promise<void> {
    if (this.startPromise) await this.startPromise.catch(() => undefined);
    const ctl = this.ctl;
    const proc = this.proc;
    this.ctl = null;
    this.proc = null;
    ctl?.stop();
    if (proc) await proc.stop(ctl?.client).catch((e) => this.addLog(`Stop failed: ${String(e)}`));
    this.snapshot = idleSnapshot("stopped");
    this.emitChange();
  }

  /** Restart sync (applies settings that need a fresh start). */
  async restartSync(): Promise<void> {
    await this.stopSync();
    await this.startSync();
  }

  /**
   * Handle an unexpected Syncthing exit: restart up to 3 times in 5 minutes.
   * @param code Exit code.
   * @param signal Signal.
   */
  private onCrash(code: number | null, signal: string | null): void {
    this.addLog(`Syncthing crashed (code ${code}, signal ${signal})`);
    const now = Date.now();
    this.crashTimes = [...this.crashTimes.filter((x) => now - x < 5 * 60_000), now];
    this.ctl?.stop();
    this.ctl = null;
    this.proc = null;
    if (this.crashTimes.length > 3) {
      new Notice(t("notice.crashedGiveUp"), 10_000);
      this.snapshot = idleSnapshot("error", `Syncthing exited (code ${code}, signal ${signal})`);
      this.emitChange();
      return;
    }
    new Notice(t("notice.crashed"));
    void this.startSync();
  }

  /** Warn when Obsidian's own Sync is active on this vault too. */
  private warnIfObsidianSyncEnabled(): void {
    try {
      const sync = (this.app as any).internalPlugins?.getPluginById?.("sync");
      // The core plugin is enabled by default in new vaults; only a connected remote vault (vaultId) actually syncs.
      if (sync?.enabled && sync.instance?.vaultId) new Notice(t("notice.obsidianSyncOn"), 15_000);
    } catch {
      // Internal API unavailable; nothing to warn about.
    }
  }

  // ---- actions shared by UI, commands and CLI -----------------------------------------------

  /** @returns The running controller, or throws a user-facing error. */
  requireCtl(): SyncController {
    if (!this.ctl) throw new Error(t("notice.notRunning"));
    return this.ctl;
  }

  /** Copy this device's ID to the clipboard. */
  async copyDeviceId(): Promise<void> {
    const id = this.requireCtl().myId;
    await navigator.clipboard.writeText(id);
    new Notice(t("notice.copied"));
  }

  /** Toggle pause state of the vault folder. */
  async togglePause(): Promise<void> {
    const ctl = this.requireCtl();
    const paused = await ctl.isPaused();
    await ctl.setPaused(!paused);
    new Notice(t(paused ? "notice.resumed" : "notice.paused"));
  }

  /** @returns Conflict copies present in the vault. */
  conflicts(): ConflictInfo[] {
    return this.app.vault
      .getFiles()
      .map((f) => parseConflict(f.path))
      .filter((c): c is ConflictInfo => !!c)
      .sort((a, b) => b.date.getTime() - a.date.getTime());
  }

  /** Open the status modal. */
  openStatus(): void {
    new StatusModal(this).open();
  }

  /** Open the add-device modal. */
  openAddDevice(): void {
    new AddDeviceModal(this).open();
  }

  /** Open the Syncthing web GUI in the browser. */
  openWebGui(): void {
    const url = this.ctl?.client.baseUrl;
    if (!url) {
      new Notice(t("notice.notRunning"));
      return;
    }
    window.open(url);
  }

  // ---- registration ----------------------------------------------------------------

  /** Register command palette commands. */
  private registerCommands(): void {
    const guard = (fn: () => unknown) => async () => {
      try {
        await fn();
      } catch (e) {
        new Notice(e instanceof Error ? e.message : String(e));
      }
    };
    this.addCommand({ id: "show-status", name: t("cmd.status"), callback: () => this.openStatus() });
    this.addCommand({ id: "copy-device-id", name: t("cmd.copyId"), callback: guard(() => this.copyDeviceId()) });
    this.addCommand({ id: "add-device", name: t("cmd.addDevice"), callback: guard(() => (this.requireCtl(), this.openAddDevice())) });
    this.addCommand({ id: "toggle-pause", name: t("cmd.togglePause"), callback: guard(() => this.togglePause()) });
    this.addCommand({
      id: "rescan",
      name: t("cmd.rescan"),
      callback: guard(async () => {
        await this.requireCtl().scan();
        new Notice(t("notice.rescan"));
      }),
    });
    this.addCommand({ id: "restart", name: t("cmd.restart"), callback: guard(() => this.restartSync()) });
    this.addCommand({ id: "open-web-gui", name: t("cmd.openGui"), callback: () => this.openWebGui() });
    this.addCommand({ id: "show-conflicts", name: t("cmd.conflicts"), callback: () => new ConflictsModal(this).open() });
  }

  /** Forward Obsidian file changes to Syncthing for near-instant propagation. */
  private registerVaultEvents(): void {
    const hint = (file: TAbstractFile | string) => {
      if (!this.settings.scanOnChange || !this.ctl) return;
      this.ctl.requestScan(typeof file === "string" ? file : file.path);
    };
    this.registerEvent(this.app.vault.on("modify", hint));
    this.registerEvent(this.app.vault.on("create", hint));
    this.registerEvent(this.app.vault.on("delete", hint));
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        hint(file);
        hint(oldPath);
      }),
    );
  }
}
