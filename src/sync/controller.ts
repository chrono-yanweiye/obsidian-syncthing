/**
 * SyncController: everything that turns "a Syncthing instance + a vault" into
 * an Obsidian-Sync-like experience. It is deliberately free of Obsidian APIs
 * so it can be driven by the plugin UI, the Obsidian CLI handlers and the
 * integration tests alike.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { PluginSettings, RunMode, VersioningType } from "../settings";
import {
  DeviceConfig,
  FolderConfig,
  PendingDevice,
  PendingFolderOffer,
  SyncthingClient,
  SyncthingEvent,
  Versioning,
} from "../syncthing/client";
import { normalizeDeviceId } from "../util/deviceId";
import { deriveFolderId } from "./folderId";
import { buildManagedPatterns, isIgnored, mergeIgnoreLines, sameLines } from "./ignores";
import { computeSnapshot, SyncSnapshot } from "./status";

const EVENT_TYPES = [
  "StateChanged",
  "FolderSummary",
  "FolderCompletion",
  "FolderErrors",
  "FolderPaused",
  "FolderResumed",
  "DeviceConnected",
  "DeviceDisconnected",
  "DevicePaused",
  "DeviceResumed",
  "PendingDevicesChanged",
  "PendingFoldersChanged",
  "ConfigSaved",
];

export interface ControllerOptions {
  client: SyncthingClient;
  vaultPath: string;
  vaultName: string;
  /** Vault config dir name, e.g. `.obsidian`. */
  configDir: string;
  pluginId: string;
  mode: RunMode;
  getSettings: () => PluginSettings;
  log?: (msg: string) => void;
}

export interface ControllerListeners {
  /** Aggregated status changed. */
  status?: (s: SyncSnapshot) => void;
  /** An unknown device tried to connect. */
  pendingDevice?: (deviceId: string, info: PendingDevice) => void;
  /** A peer offers a folder with a different ID than the vault's. */
  pendingFolder?: (folderId: string, deviceId: string, offer: PendingFolderOffer) => void;
  /** The folder ID changed (adopted existing folder or re-keyed). Persist it. */
  folderIdChanged?: (folderId: string) => void;
}

export interface AddDeviceOptions {
  /** Explicit addresses such as `tcp://host:22000`; default `dynamic`. */
  addresses?: string[];
  introducer?: boolean;
}

/** Peer device of the vault folder. */
export interface Peer {
  id: string;
  name: string;
  introducer: boolean;
  paused: boolean;
  addresses: string[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Build Syncthing's versioning object from plugin settings.
 * @param type Versioning strategy.
 * @param days Retention in days (0 = forever).
 * @returns Versioning config.
 */
export function buildVersioning(type: VersioningType, days: number): Versioning {
  const d = Math.max(0, Math.floor(days));
  switch (type) {
    case "trashcan":
      return { type: "trashcan", params: { cleanoutDays: String(d) }, cleanupIntervalS: 3600 };
    case "simple":
      return { type: "simple", params: { keep: "10", cleanoutDays: String(d) }, cleanupIntervalS: 3600 };
    case "staggered":
      return { type: "staggered", params: { maxAge: String(d * 86400) }, cleanupIntervalS: 3600 };
    default:
      return { type: "", params: {}, cleanupIntervalS: 3600 };
  }
}

/** Compare two filesystem paths after resolving symlinks where possible. */
function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    let r = path.resolve(p.replace(/^~(?=$|[\\/])/, process.env.HOME ?? "~"));
    try {
      r = fs.realpathSync(r);
    } catch {
      // Path may not exist (yet); compare the resolved form.
    }
    r = r.replace(/[\\/]+$/, "");
    return process.platform === "darwin" || process.platform === "win32" ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

/** Orchestrates one vault folder on one Syncthing instance. */
export class SyncController {
  myId = "";
  folderId = "";
  private listeners: ControllerListeners = {};
  private abort: AbortController | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private periodicTimer: ReturnType<typeof setInterval> | null = null;
  private scanTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingScans = new Set<string>();
  private lastSnapshotKey = "";
  private snapshot: SyncSnapshot | null = null;
  private promptedDevices = new Set<string>();
  private promptedFolders = new Set<string>();
  private refreshing: Promise<void> | null = null;
  /** Cache of "remote only lacks ignored files" verdicts, keyed by device + need counters. */
  private ignoredOnlyCache = new Map<string, boolean>();

  /**
   * @param opts Controller options.
   */
  constructor(private readonly opts: ControllerOptions) {}

  /** @returns The Syncthing client in use. */
  get client(): SyncthingClient {
    return this.opts.client;
  }

  /** @returns Latest aggregated status, if computed. */
  get lastSnapshot(): SyncSnapshot | null {
    return this.snapshot;
  }

  /**
   * Register listeners (replaces previous ones).
   * @param l Listener callbacks.
   */
  on(l: ControllerListeners): void {
    this.listeners = l;
  }

  /** Log helper. */
  private log(msg: string): void {
    this.opts.log?.(msg);
  }

  /**
   * Bring the instance into the desired state: device name, global options
   * (embedded only), vault folder and managed ignores.
   * @returns Whether the vault folder was newly created.
   */
  async init(): Promise<{ created: boolean }> {
    this.myId = await this.client.myId();
    const s = this.opts.getSettings();

    if (this.opts.mode === "embedded") {
      await this.applyOptions();
      const name = s.deviceName.trim() || os.hostname().replace(/\.local$/, "");
      const me = await this.client.device(this.myId);
      if (me && me.name !== name) await this.client.patchDevice(this.myId, { name });
    }
    const created = await this.ensureFolder();
    await this.ensureIgnores();
    return { created };
  }

  /**
   * Bind to an already-initialised instance without changing its config
   * (used by one-shot headless commands).
   * @throws When the vault folder is not configured yet.
   */
  async attach(): Promise<void> {
    this.myId = await this.client.myId();
    const s = this.opts.getSettings();
    const wanted = s.folderId.trim() || deriveFolderId(this.opts.vaultName);
    if (await this.client.folder(wanted)) {
      this.folderId = wanted;
      return;
    }
    const byPath = (await this.client.folders()).find((f) => samePath(f.path, this.opts.vaultPath));
    if (!byPath) throw new Error(`Vault ${this.opts.vaultPath} is not configured in Syncthing yet; run "serve" first`);
    this.folderId = byPath.id;
  }

  /** Apply embedded-instance global options derived from settings. */
  async applyOptions(): Promise<void> {
    if (this.opts.mode !== "embedded") return;
    const s = this.opts.getSettings();
    await this.client.patchOptions({
      // A private, plugin-managed instance: no browser, no self-upgrade, no
      // usage-reporting prompt the user would never see.
      startBrowser: false,
      autoUpgradeIntervalH: 0,
      urAccepted: -1,
      crashReportingEnabled: false,
      globalAnnounceEnabled: s.globalDiscovery,
      localAnnounceEnabled: s.localDiscovery,
      relaysEnabled: s.relays,
      natEnabled: s.nat,
    });
  }

  /**
   * Make sure the vault is configured as a Syncthing folder.
   * @returns True if the folder was created by this call.
   */
  async ensureFolder(): Promise<boolean> {
    const s = this.opts.getSettings();
    this.folderId = s.folderId.trim() || deriveFolderId(this.opts.vaultName);

    const existing = await this.client.folder(this.folderId);
    if (existing) {
      if (!samePath(existing.path, this.opts.vaultPath)) {
        throw new Error(
          `Syncthing folder "${this.folderId}" already exists for a different path (${existing.path}). ` +
            `Choose another folder ID in the plugin settings.`,
        );
      }
      if (!s.folderId) this.listeners.folderIdChanged?.(this.folderId);
      return false;
    }

    // The vault may already be shared (e.g. external mode with an official
    // Syncthing that syncs this vault): adopt that folder instead of duplicating it.
    const byPath = (await this.client.folders()).find((f) => samePath(f.path, this.opts.vaultPath));
    if (byPath) {
      this.log(`Adopting existing Syncthing folder "${byPath.id}" for this vault`);
      this.folderId = byPath.id;
      this.listeners.folderIdChanged?.(this.folderId);
      return false;
    }

    const defaults = await this.client.defaultFolder();
    const folder: FolderConfig = {
      ...defaults,
      id: this.folderId,
      label: this.opts.vaultName,
      path: this.opts.vaultPath,
      type: "sendreceive",
      devices: defaults.devices?.length ? defaults.devices : [{ deviceID: this.myId }],
      paused: false,
      fsWatcherEnabled: true,
      // Obsidian edits trigger explicit scans; the watcher is the fallback for external edits.
      fsWatcherDelayS: 3,
      rescanIntervalS: 3600,
      versioning: buildVersioning(s.versioning, s.versioningDays),
    };
    await this.client.putFolder(folder);
    this.log(`Created Syncthing folder "${this.folderId}" for ${this.opts.vaultPath}`);
    if (!s.folderId) this.listeners.folderIdChanged?.(this.folderId);
    return true;
  }

  /** Install/refresh the managed `.stignore` block. */
  async ensureIgnores(): Promise<void> {
    const s = this.opts.getSettings();
    const managed = buildManagedPatterns({
      configDir: this.opts.configDir,
      pluginId: this.opts.pluginId,
      syncConfigDir: s.syncConfigDir,
      extraPatterns: s.extraIgnores.split(/\r?\n/),
    });
    const current = (await this.client.ignores(this.folderId)).ignore ?? [];
    const next = mergeIgnoreLines(current, managed);
    if (!sameLines(current, next)) {
      const r = await this.client.setIgnores(this.folderId, next);
      if (r?.error) throw new Error(`Syncthing rejected ignore patterns: ${r.error}`);
      this.log("Updated .stignore managed block");
    }
  }

  /** Apply the versioning settings to the folder. */
  async applyVersioning(): Promise<void> {
    const s = this.opts.getSettings();
    await this.client.patchFolder(this.folderId, { versioning: buildVersioning(s.versioning, s.versioningDays) });
  }

  // ---- devices -------------------------------------------------------------

  /**
   * List devices sharing the vault folder (excluding this device).
   * @returns Peers with their configured names.
   */
  async peers(): Promise<Peer[]> {
    const folder = await this.client.folder(this.folderId);
    if (!folder) return [];
    const devices = new Map((await this.client.devices()).map((d) => [d.deviceID, d]));
    return folder.devices
      .map((d) => d.deviceID)
      .filter((id) => id !== this.myId)
      .map((id) => {
        const d = devices.get(id);
        return {
          id,
          name: d?.name ?? "",
          introducer: !!d?.introducer,
          paused: !!d?.paused,
          addresses: d?.addresses ?? ["dynamic"],
        };
      });
  }

  /**
   * Add a peer device and share the vault folder with it.
   * @param rawId Device ID as typed by the user.
   * @param name Optional display name.
   * @param o Addresses / introducer flag.
   * @returns The canonical device ID.
   */
  async addDevice(rawId: string, name = "", o: AddDeviceOptions = {}): Promise<string> {
    const id = normalizeDeviceId(rawId);
    if (!id) throw new Error(`"${rawId}" is not a valid Syncthing device ID`);
    if (id === this.myId) throw new Error("That is this device's own ID - enter the ID of the other device");

    const existing = await this.client.device(id);
    if (!existing) {
      const defaults = await this.client.defaultDevice();
      const dev: DeviceConfig = {
        ...defaults,
        deviceID: id,
        name: name.trim(),
        addresses: o.addresses?.length ? o.addresses : ["dynamic"],
        introducer: !!o.introducer,
        autoAcceptFolders: false,
        paused: false,
      };
      await this.client.putDevice(dev);
    } else {
      const patch: Partial<DeviceConfig> = {};
      if (name.trim() && existing.name !== name.trim()) patch.name = name.trim();
      if (o.addresses?.length) patch.addresses = o.addresses;
      if (o.introducer !== undefined && existing.introducer !== o.introducer) patch.introducer = o.introducer;
      if (Object.keys(patch).length) await this.client.patchDevice(id, patch);
    }
    await this.shareFolderWith([id]);
    this.log(`Added device ${id}${name ? ` (${name})` : ""}`);
    this.scheduleRefresh();
    return id;
  }

  /**
   * Ensure the vault folder is shared with the given devices.
   * @param ids Canonical device IDs (must already be configured).
   */
  private async shareFolderWith(ids: string[]): Promise<void> {
    const folder = await this.client.folder(this.folderId);
    if (!folder) throw new Error(`Vault folder "${this.folderId}" is missing from Syncthing`);
    const have = new Set(folder.devices.map((d) => d.deviceID));
    const add = ids.filter((id) => !have.has(id));
    if (!add.length) return;
    await this.client.patchFolder(this.folderId, {
      devices: [...folder.devices, ...add.map((deviceID) => ({ deviceID, introducedBy: "", encryptionPassword: "" }))],
    });
  }

  /**
   * Stop syncing the vault with a device. In embedded mode the device is
   * removed entirely; in external mode only when it shares nothing else.
   * @param rawId Device ID.
   */
  async removeDevice(rawId: string): Promise<void> {
    const id = normalizeDeviceId(rawId) ?? rawId;
    const folder = await this.client.folder(this.folderId);
    if (folder) {
      await this.client.patchFolder(this.folderId, { devices: folder.devices.filter((d) => d.deviceID !== id) });
    }
    let removeEntirely = this.opts.mode === "embedded";
    if (!removeEntirely) {
      const others = (await this.client.folders()).filter((f) => f.id !== this.folderId && f.devices.some((d) => d.deviceID === id));
      removeEntirely = others.length === 0;
    }
    if (removeEntirely && (await this.client.device(id))) await this.client.deleteDevice(id);
    this.log(`Removed device ${id}`);
    this.scheduleRefresh();
  }

  /**
   * Rename a peer device.
   * @param id Device ID.
   * @param name New name.
   */
  async renameDevice(id: string, name: string): Promise<void> {
    await this.client.patchDevice(id, { name: name.trim() });
    this.scheduleRefresh();
  }

  // ---- folder control -----------------------------------------------------

  /**
   * Pause or resume syncing of the vault folder.
   * @param paused Desired state.
   */
  async setPaused(paused: boolean): Promise<void> {
    await this.client.patchFolder(this.folderId, { paused });
    this.scheduleRefresh();
  }

  /** @returns Whether the vault folder is paused. */
  async isPaused(): Promise<boolean> {
    return !!(await this.client.folder(this.folderId))?.paused;
  }

  /**
   * Rescan the vault (or a sub path) now.
   * @param sub Vault-relative path, or undefined for a full scan.
   */
  async scan(sub?: string): Promise<void> {
    await this.client.scan(this.folderId, sub);
    this.scheduleRefresh();
  }

  /**
   * Queue a debounced scan of a changed vault path so edits propagate within
   * ~1-2 seconds instead of waiting for the filesystem watcher delay.
   * @param vaultRelPath Changed path relative to the vault root.
   */
  requestScan(vaultRelPath: string): void {
    this.pendingScans.add(vaultRelPath.replace(/\\/g, "/"));
    if (this.scanTimer) clearTimeout(this.scanTimer);
    this.scanTimer = setTimeout(() => {
      this.scanTimer = null;
      const subs = [...this.pendingScans];
      this.pendingScans.clear();
      // Many paths at once (bulk operations) is cheaper as one full scan.
      const run = subs.length > 25 ? this.client.scan(this.folderId) : Promise.all(subs.map((s) => this.client.scan(this.folderId, s)));
      run.catch((e) => this.log(`Scan request failed: ${String(e)}`));
    }, 1000);
  }

  // ---- pending requests ----------------------------------------------------

  /** @returns Devices that tried to connect but are not configured. */
  pendingDevices(): Promise<Record<string, PendingDevice>> {
    return this.client.pendingDevices();
  }

  /**
   * Accept a pending device: add it and share the vault with it.
   * @param id Device ID.
   * @param name Name to use (defaults to the name it announced).
   * @returns Canonical device ID.
   */
  async acceptPendingDevice(id: string, name?: string): Promise<string> {
    const pending = await this.client.pendingDevices();
    return this.addDevice(id, name ?? pending[id]?.name ?? "");
  }

  /**
   * Dismiss a pending device request (it will reappear if it reconnects later).
   * @param id Device ID.
   */
  async dismissPendingDevice(id: string): Promise<void> {
    await this.client.dismissPendingDevice(id);
  }

  /** @returns Folder offers from peers whose ID differs from the vault's. */
  async foreignFolderOffers(): Promise<Array<{ folderId: string; deviceId: string; offer: PendingFolderOffer }>> {
    const pf = await this.client.pendingFolders();
    const out: Array<{ folderId: string; deviceId: string; offer: PendingFolderOffer }> = [];
    for (const [folderId, { offeredBy }] of Object.entries(pf)) {
      if (folderId === this.folderId) continue;
      for (const [deviceId, offer] of Object.entries(offeredBy ?? {})) out.push({ folderId, deviceId, offer });
    }
    return out;
  }

  /**
   * Handle pending folder offers: a configured peer offering the vault's own
   * folder ID is shared back automatically (the user already trusts it and the
   * IDs match); offers with other IDs are surfaced to the UI.
   */
  async processPendingFolders(): Promise<void> {
    const pf = await this.client.pendingFolders();
    const own = pf[this.folderId];
    if (own?.offeredBy) {
      const ids = Object.keys(own.offeredBy);
      const known = (await Promise.all(ids.map(async (id) => ((await this.client.device(id)) ? id : null)))).filter(
        (x): x is string => !!x,
      );
      if (known.length) {
        await this.shareFolderWith(known);
        this.log(`Shared vault back with ${known.join(", ")}`);
      }
    }
    for (const { folderId, deviceId, offer } of await this.foreignFolderOffers()) {
      const key = `${folderId}\u0000${deviceId}`;
      if (this.promptedFolders.has(key)) continue;
      this.promptedFolders.add(key);
      this.listeners.pendingFolder?.(folderId, deviceId, offer);
    }
  }

  /** Surface newly pending devices to the UI (once per session each). */
  async processPendingDevices(): Promise<void> {
    const pd = await this.client.pendingDevices();
    for (const [id, info] of Object.entries(pd)) {
      if (this.promptedDevices.has(id)) continue;
      this.promptedDevices.add(id);
      this.listeners.pendingDevice?.(id, info);
    }
  }

  /**
   * Re-key the vault folder to a folder ID offered by a peer, so that a vault
   * created independently on two devices (different names) can be joined.
   * @param newId Folder ID offered by the peer.
   */
  async adoptFolderId(newId: string): Promise<void> {
    if (newId === this.folderId) return;
    if (await this.client.folder(newId)) throw new Error(`Folder "${newId}" already exists in this Syncthing`);
    const pf = await this.client.pendingFolders();
    const offeredBy = Object.keys(pf[newId]?.offeredBy ?? {});
    const old = await this.client.folder(this.folderId);
    if (!old) throw new Error(`Vault folder "${this.folderId}" is missing from Syncthing`);
    const have = new Set(old.devices.map((d) => d.deviceID));
    const devices = [...old.devices, ...offeredBy.filter((id) => !have.has(id)).map((deviceID) => ({ deviceID }))];
    const ignores = (await this.client.ignores(this.folderId)).ignore ?? [];
    await this.client.deleteFolder(this.folderId);
    await this.client.putFolder({ ...old, id: newId, devices });
    this.folderId = newId;
    this.listeners.folderIdChanged?.(newId);
    if (ignores.length) await this.client.setIgnores(newId, ignores);
    await this.ensureIgnores();
    this.log(`Vault folder re-keyed to "${newId}"`);
    this.scheduleRefresh();
  }

  // ---- status & events --------------------------------------------------------

  /** Start the event loop and periodic refresh. */
  start(): void {
    if (this.abort) return;
    this.abort = new AbortController();
    void this.eventLoop(this.abort.signal);
    this.periodicTimer = setInterval(() => this.scheduleRefresh(), 10_000);
    this.scheduleRefresh(0);
    void this.processPendingDevices().catch((e) => this.log(`Pending devices check failed: ${String(e)}`));
    void this.processPendingFolders().catch((e) => this.log(`Pending folders check failed: ${String(e)}`));
  }

  /** Stop the event loop and timers. */
  stop(): void {
    this.abort?.abort();
    this.abort = null;
    if (this.periodicTimer) clearInterval(this.periodicTimer);
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    if (this.scanTimer) clearTimeout(this.scanTimer);
    this.periodicTimer = this.refreshTimer = this.scanTimer = null;
  }

  /**
   * Long-poll Syncthing events and react to them.
   * @param signal Abort signal.
   */
  private async eventLoop(signal: AbortSignal): Promise<void> {
    let since = 0;
    let backoff = 1000;
    while (!signal.aborted) {
      try {
        const events = await this.client.events(since, EVENT_TYPES, 60, signal);
        backoff = 1000;
        for (const e of events) {
          // Event IDs restart at 1 when Syncthing restarts.
          since = e.id < since ? e.id : Math.max(since, e.id);
          this.handleEvent(e);
        }
      } catch (e) {
        if (signal.aborted) return;
        this.log(`Event stream error (retrying in ${backoff / 1000}s): ${String(e)}`);
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 30_000);
        // After errors (e.g. Syncthing restart) resubscribe from scratch.
        since = 0;
      }
    }
  }

  /**
   * React to one event.
   * @param e Syncthing event.
   */
  private handleEvent(e: SyncthingEvent): void {
    switch (e.type) {
      case "PendingDevicesChanged":
        void this.processPendingDevices().catch((err) => this.log(`Pending devices check failed: ${String(err)}`));
        break;
      case "PendingFoldersChanged":
        void this.processPendingFolders().catch((err) => this.log(`Pending folders check failed: ${String(err)}`));
        break;
    }
    this.scheduleRefresh();
  }

  /**
   * Debounced status refresh.
   * @param delay Milliseconds to wait.
   */
  scheduleRefresh(delay = 250): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refresh().catch((e) => this.log(`Status refresh failed: ${String(e)}`));
    }, delay);
  }

  /**
   * Gather raw state and recompute the snapshot.
   * @returns The new snapshot.
   */
  async refresh(): Promise<SyncSnapshot> {
    if (!this.refreshing) {
      this.refreshing = this.doRefresh().finally(() => (this.refreshing = null));
    }
    await this.refreshing;
    return this.snapshot!;
  }

  /** Implementation of {@link refresh}. */
  private async doRefresh(): Promise<void> {
    const [folder, devices, conns] = await Promise.all([
      this.client.folder(this.folderId),
      this.client.devices(),
      this.client.connections(),
    ]);
    const folderStatus = folder ? await this.client.folderStatus(this.folderId) : null;
    const peerIds = (folder?.devices ?? []).map((d) => d.deviceID).filter((id) => id !== this.myId);
    const names: Record<string, string> = {};
    const paused = new Set<string>();
    for (const d of devices) {
      names[d.deviceID] = d.name;
      if (d.paused) paused.add(d.deviceID);
    }
    const completions: Record<string, Awaited<ReturnType<SyncthingClient["completion"]>> | undefined> = {};
    await Promise.all(
      peerIds
        .filter((id) => conns.connections[id]?.connected)
        .map(async (id) => {
          try {
            completions[id] = await this.client.completion(this.folderId, id);
          } catch {
            completions[id] = undefined;
          }
        }),
    );
    await this.discountIgnoredNeeds(peerIds, completions);
    const pullErrors =
      folderStatus && (folderStatus.pullErrors ?? folderStatus.errors ?? 0) > 0
        ? (await this.client.folderErrors(this.folderId)).slice(0, 10).map((e) => `${e.path}: ${e.error}`)
        : [];
    const snap = computeSnapshot({
      myId: this.myId,
      folderId: this.folderId,
      folderPaused: !!folder?.paused,
      folder: folderStatus,
      peerIds,
      peerNames: names,
      pausedPeers: paused,
      connections: conns.connections,
      completions,
      pullErrors,
    });
    if (!folder) {
      snap.phase = "error";
      snap.errors.unshift(`Vault folder "${this.folderId}" is not configured in Syncthing`);
    }
    this.snapshot = snap;
    const { updatedAt: _ignored, ...rest } = snap;
    const key = JSON.stringify(rest);
    if (key !== this.lastSnapshotKey) {
      this.lastSnapshotKey = key;
      this.listeners.status?.(snap);
    }
  }

  /**
   * A peer that ignores files other devices still share (e.g. `.DS_Store`,
   * `workspace.json` from devices without these ignore rules) never reaches
   * 100% completion. When everything such a peer "needs" is covered by this
   * vault's ignore patterns, which plugin peers share, report it as complete.
   * @param peerIds Peers of the vault folder.
   * @param completions Completion per connected peer (mutated in place).
   */
  private async discountIgnoredNeeds(
    peerIds: string[],
    completions: Record<string, Awaited<ReturnType<SyncthingClient["completion"]>> | undefined>,
  ): Promise<void> {
    const behind = peerIds.filter((id) => {
      const c = completions[id];
      return c && c.completion < 100 && c.needItems > 0 && c.needItems <= 500 && c.needDeletes === 0;
    });
    if (!behind.length) return;
    let lines: string[] | null = null;
    for (const id of behind) {
      const c = completions[id]!;
      const key = `${id}:${c.needItems}:${c.needBytes}`;
      let onlyIgnored = this.ignoredOnlyCache.get(key);
      if (onlyIgnored === undefined) {
        try {
          lines ??= (await this.client.ignores(this.folderId)).ignore ?? [];
          const names = await this.client.remoteNeed(this.folderId, id, c.needItems);
          onlyIgnored = names.length > 0 && names.length >= c.needItems && names.every((n) => isIgnored(n, lines!));
        } catch {
          onlyIgnored = false;
        }
        if (this.ignoredOnlyCache.size > 200) this.ignoredOnlyCache.clear();
        this.ignoredOnlyCache.set(key, onlyIgnored);
      }
      if (onlyIgnored) completions[id] = { ...c, completion: 100, needBytes: 0, needItems: 0 };
    }
  }

  /**
   * Wait until the snapshot satisfies a predicate (used by tests and the CLI).
   * @param pred Condition on the snapshot.
   * @param timeoutMs Max wait.
   * @returns The matching snapshot.
   */
  async waitFor(pred: (s: SyncSnapshot) => boolean, timeoutMs: number): Promise<SyncSnapshot> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const s = await this.refresh();
      if (pred(s)) return s;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for sync state; last phase: ${s.phase}`);
      await sleep(500);
    }
  }
}
