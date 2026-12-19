/**
 * Minimal typed client for the Syncthing REST API.
 *
 * Uses Node's http/https modules rather than fetch/requestUrl because
 * (1) the renderer's fetch is subject to CORS against the local GUI port and
 * (2) the event long-poll must be abortable on shutdown.
 */
import * as http from "http";
import * as https from "https";

export interface FolderDevice {
  deviceID: string;
  introducedBy?: string;
  encryptionPassword?: string;
}

export interface Versioning {
  type: string;
  params: Record<string, string>;
  cleanupIntervalS?: number;
  fsPath?: string;
  fsType?: string;
}

/** Folder configuration (only the fields the plugin reads/writes are typed; others pass through). */
export interface FolderConfig {
  id: string;
  label: string;
  path: string;
  type: string;
  devices: FolderDevice[];
  paused: boolean;
  fsWatcherEnabled: boolean;
  fsWatcherDelayS: number;
  rescanIntervalS: number;
  versioning: Versioning;
  [key: string]: unknown;
}

export interface DeviceConfig {
  deviceID: string;
  name: string;
  addresses: string[];
  paused: boolean;
  introducer: boolean;
  autoAcceptFolders: boolean;
  [key: string]: unknown;
}

export interface SystemStatus {
  myID: string;
  uptime: number;
  startTime: string;
  [key: string]: unknown;
}

export interface ConnectionInfo {
  connected: boolean;
  paused: boolean;
  address: string;
  type: string;
  clientVersion: string;
  inBytesTotal: number;
  outBytesTotal: number;
  [key: string]: unknown;
}

export interface Connections {
  connections: Record<string, ConnectionInfo>;
}

/** `/rest/db/status` summary for one folder. */
export interface FolderStatus {
  state: string;
  stateChanged?: string;
  error?: string;
  errors?: number;
  pullErrors?: number;
  globalBytes: number;
  globalFiles: number;
  localBytes: number;
  localFiles: number;
  needBytes: number;
  needFiles: number;
  needDeletes: number;
  inSyncBytes: number;
  [key: string]: unknown;
}

/** `/rest/db/completion` for a (folder, device) pair. */
export interface Completion {
  completion: number;
  globalBytes: number;
  needBytes: number;
  needItems: number;
  needDeletes: number;
  remoteState?: string;
  [key: string]: unknown;
}

export interface PendingDevice {
  time: string;
  name: string;
  address: string;
}

export interface PendingFolderOffer {
  time: string;
  label: string;
  receiveEncrypted: boolean;
  remoteEncrypted: boolean;
}

/** folderID -> { offeredBy: deviceID -> offer } */
export type PendingFolders = Record<string, { offeredBy: Record<string, PendingFolderOffer> }>;

export interface IgnoresResponse {
  ignore: string[] | null;
  expanded?: string[] | null;
  error?: string | null;
}

export interface SyncthingEvent {
  id: number;
  globalID?: number;
  type: string;
  time: string;
  data: any;
}

export interface FolderError {
  path: string;
  error: string;
}

/** Error raised for non-2xx REST responses, carrying status and body for diagnostics. */
export class SyncthingApiError extends Error {
  /**
   * @param method HTTP method.
   * @param path Request path.
   * @param status HTTP status code (0 for network errors).
   * @param body Response body or network error text.
   */
  constructor(
    public readonly method: string,
    public readonly path: string,
    public readonly status: number,
    public readonly body: string,
  ) {
    super(`Syncthing API ${method} ${path} failed (${status || "network"}): ${body.trim().slice(0, 300)}`);
  }
}

export interface ClientOptions {
  /** Base URL such as `http://127.0.0.1:8384`. */
  baseUrl: string;
  apiKey: string;
  /** Default per-request timeout in ms. */
  timeoutMs?: number;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Thin REST wrapper bound to one Syncthing instance. */
export class SyncthingClient {
  private readonly base: URL;

  /**
   * @param opts Connection options.
   */
  constructor(private readonly opts: ClientOptions) {
    this.base = new URL(opts.baseUrl);
  }

  /** @returns The base URL of the GUI/REST endpoint. */
  get baseUrl(): string {
    return this.base.toString().replace(/\/$/, "");
  }

  /**
   * Perform a REST request and parse JSON (or return raw text when not JSON).
   * @param method HTTP method.
   * @param path API path beginning with `/rest/`.
   * @param ro Query, body, timeout and abort signal.
   * @returns Parsed response body.
   */
  request<T>(method: string, path: string, ro: RequestOptions = {}): Promise<T> {
    const url = new URL(path, this.base);
    for (const [k, v] of Object.entries(ro.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    const payload = ro.body === undefined ? undefined : Buffer.from(JSON.stringify(ro.body));
    const mod = url.protocol === "https:" ? https : http;
    const timeoutMs = ro.timeoutMs ?? this.opts.timeoutMs ?? 15_000;

    return new Promise<T>((resolve, reject) => {
      const req = mod.request(
        url,
        {
          method,
          headers: {
            "X-API-Key": this.opts.apiKey,
            Accept: "application/json",
            ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}),
          },
          // Local Syncthing GUIs with TLS use a self-signed certificate.
          rejectUnauthorized: false,
          signal: ro.signal,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            const status = res.statusCode ?? 0;
            if (status < 200 || status >= 300) {
              reject(new SyncthingApiError(method, url.pathname, status, text));
              return;
            }
            if (!text) {
              resolve(undefined as T);
              return;
            }
            try {
              resolve(JSON.parse(text) as T);
            } catch {
              resolve(text as unknown as T);
            }
          });
          res.on("error", (e) => reject(new SyncthingApiError(method, url.pathname, 0, String(e))));
        },
      );
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`timed out after ${timeoutMs} ms`));
      });
      req.on("error", (e) => reject(new SyncthingApiError(method, url.pathname, 0, String(e))));
      if (payload) req.write(payload);
      req.end();
    });
  }

  /**
   * Fetch a QR code PNG for arbitrary text from the GUI's `/qr/` endpoint.
   * @param text Text to encode (typically the device ID).
   * @returns `data:` URL usable as an <img> src without CSP/auth concerns.
   */
  async qrDataUrl(text: string): Promise<string> {
    const url = new URL("/qr/", this.base);
    url.searchParams.set("text", text);
    const mod = url.protocol === "https:" ? https : http;
    const buf = await new Promise<Buffer>((resolve, reject) => {
      const req = mod.request(url, { method: "GET", headers: { "X-API-Key": this.opts.apiKey }, rejectUnauthorized: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          res.statusCode === 200 ? resolve(Buffer.concat(chunks)) : reject(new SyncthingApiError("GET", "/qr/", res.statusCode ?? 0, "")),
        );
      });
      req.setTimeout(5000, () => req.destroy(new Error("timed out")));
      req.on("error", reject);
      req.end();
    });
    return `data:image/png;base64,${buf.toString("base64")}`;
  }

  /** @returns Whether the instance answers authenticated pings. */
  async ping(timeoutMs = 3000): Promise<boolean> {
    try {
      const r = await this.request<{ ping: string }>("GET", "/rest/system/ping", { timeoutMs });
      return r?.ping === "pong";
    } catch {
      return false;
    }
  }

  /**
   * This device's ID. Read from the `X-Syncthing-Id` header Syncthing sets on
   * every API response, because `/rest/system/status` can stall for minutes
   * on some installations (observed on Syncthing v2.1.7 for macOS) while
   * other endpoints answer instantly.
   * @returns Canonical device ID.
   */
  async myId(): Promise<string> {
    const url = new URL("/rest/system/ping", this.base);
    const mod = url.protocol === "https:" ? https : http;
    const header = await new Promise<string>((resolve) => {
      const req = mod.request(url, { method: "GET", headers: { "X-API-Key": this.opts.apiKey }, rejectUnauthorized: false }, (res) => {
        res.resume();
        const v = res.headers["x-syncthing-id"];
        resolve(res.statusCode === 200 && typeof v === "string" ? v : "");
      });
      req.setTimeout(5000, () => req.destroy(new Error("timed out")));
      req.on("error", () => resolve(""));
      req.end();
    });
    if (header) return header;
    const status = await this.request<SystemStatus>("GET", "/rest/system/status", { timeoutMs: 30_000 });
    return status.myID;
  }

  /** @returns System status including this device's ID. */
  systemStatus(): Promise<SystemStatus> {
    return this.request("GET", "/rest/system/status");
  }

  /** @returns Version information. */
  version(): Promise<{ version: string; os: string; arch: string }> {
    return this.request("GET", "/rest/system/version");
  }

  /** @returns Current connections keyed by device ID. */
  connections(): Promise<Connections> {
    return this.request("GET", "/rest/system/connections");
  }

  /** Ask Syncthing to exit. */
  shutdown(): Promise<void> {
    return this.request("POST", "/rest/system/shutdown", { timeoutMs: 5000 });
  }

  /** Ask Syncthing to restart in place (only safe when it was started without --no-restart semantics mattering). */
  restart(): Promise<void> {
    return this.request("POST", "/rest/system/restart", { timeoutMs: 5000 });
  }

  // ---- configuration ---------------------------------------------------

  /** @returns All folder configurations. */
  folders(): Promise<FolderConfig[]> {
    return this.request("GET", "/rest/config/folders");
  }

  /** @returns One folder configuration, or null if absent. */
  async folder(id: string): Promise<FolderConfig | null> {
    try {
      return await this.request<FolderConfig>("GET", `/rest/config/folders/${encodeURIComponent(id)}`);
    } catch (e) {
      if (e instanceof SyncthingApiError && e.status === 404) return null;
      throw e;
    }
  }

  /** Create or replace a folder configuration. */
  putFolder(folder: FolderConfig): Promise<void> {
    return this.request("PUT", `/rest/config/folders/${encodeURIComponent(folder.id)}`, { body: folder });
  }

  /** Partially update a folder configuration. */
  patchFolder(id: string, patch: Partial<FolderConfig>): Promise<void> {
    return this.request("PATCH", `/rest/config/folders/${encodeURIComponent(id)}`, { body: patch });
  }

  /** Remove a folder from the configuration (files on disk are untouched). */
  deleteFolder(id: string): Promise<void> {
    return this.request("DELETE", `/rest/config/folders/${encodeURIComponent(id)}`);
  }

  /** @returns The template used for new folders. */
  defaultFolder(): Promise<FolderConfig> {
    return this.request("GET", "/rest/config/defaults/folder");
  }

  /** @returns All device configurations (including this device). */
  devices(): Promise<DeviceConfig[]> {
    return this.request("GET", "/rest/config/devices");
  }

  /** @returns One device configuration, or null if absent. */
  async device(id: string): Promise<DeviceConfig | null> {
    try {
      return await this.request<DeviceConfig>("GET", `/rest/config/devices/${encodeURIComponent(id)}`);
    } catch (e) {
      if (e instanceof SyncthingApiError && e.status === 404) return null;
      throw e;
    }
  }

  /** Create or replace a device configuration. */
  putDevice(device: DeviceConfig): Promise<void> {
    return this.request("PUT", `/rest/config/devices/${encodeURIComponent(device.deviceID)}`, { body: device });
  }

  /** Partially update a device configuration. */
  patchDevice(id: string, patch: Partial<DeviceConfig>): Promise<void> {
    return this.request("PATCH", `/rest/config/devices/${encodeURIComponent(id)}`, { body: patch });
  }

  /** Remove a device from the configuration. */
  deleteDevice(id: string): Promise<void> {
    return this.request("DELETE", `/rest/config/devices/${encodeURIComponent(id)}`);
  }

  /** @returns The template used for new devices. */
  defaultDevice(): Promise<DeviceConfig> {
    return this.request("GET", "/rest/config/defaults/device");
  }

  /** @returns Global options. */
  options(): Promise<Record<string, unknown>> {
    return this.request("GET", "/rest/config/options");
  }

  /** Partially update global options. */
  patchOptions(patch: Record<string, unknown>): Promise<void> {
    return this.request("PATCH", "/rest/config/options", { body: patch });
  }

  /** @returns Whether a restart is required for config changes to apply. */
  async restartRequired(): Promise<boolean> {
    const r = await this.request<{ requiresRestart: boolean }>("GET", "/rest/config/restart-required");
    return !!r?.requiresRestart;
  }

  // ---- database / folder state -------------------------------------------

  /** @returns Sync state summary for a folder. */
  folderStatus(folder: string): Promise<FolderStatus> {
    return this.request("GET", "/rest/db/status", { query: { folder } });
  }

  /** @returns How far `device` is from having the global state of `folder`. */
  completion(folder: string, device: string): Promise<Completion> {
    return this.request("GET", "/rest/db/completion", { query: { folder, device } });
  }

  /**
   * Files a remote device still needs from the global state (first page).
   * @param folder Folder ID.
   * @param device Remote device ID.
   * @param perpage Page size.
   * @returns Needed file names.
   */
  async remoteNeed(folder: string, device: string, perpage = 500): Promise<string[]> {
    const r = await this.request<{ files: Array<{ name: string }> | null }>("GET", "/rest/db/remoteneed", {
      query: { folder, device, page: 1, perpage },
    });
    return (r?.files ?? []).map((f) => f.name);
  }

  /** Request an immediate rescan, optionally limited to a sub path. */
  scan(folder: string, sub?: string): Promise<void> {
    return this.request("POST", "/rest/db/scan", { query: { folder, sub } });
  }

  /** @returns The folder's ignore patterns. */
  ignores(folder: string): Promise<IgnoresResponse> {
    return this.request("GET", "/rest/db/ignores", { query: { folder } });
  }

  /** Replace the folder's ignore patterns (writes `.stignore`). */
  setIgnores(folder: string, lines: string[]): Promise<IgnoresResponse> {
    return this.request("POST", "/rest/db/ignores", { query: { folder }, body: { ignore: lines } });
  }

  /** @returns Current pull errors for a folder. */
  async folderErrors(folder: string): Promise<FolderError[]> {
    const r = await this.request<{ errors: FolderError[] | null }>("GET", "/rest/folder/errors", { query: { folder } });
    return r?.errors ?? [];
  }

  // ---- cluster -----------------------------------------------------------

  /** @returns Devices that tried to connect but are not configured. */
  async pendingDevices(): Promise<Record<string, PendingDevice>> {
    return (await this.request<Record<string, PendingDevice> | null>("GET", "/rest/cluster/pending/devices")) ?? {};
  }

  /** Forget a pending device request. */
  dismissPendingDevice(device: string): Promise<void> {
    return this.request("DELETE", "/rest/cluster/pending/devices", { query: { device } });
  }

  /** @returns Folders offered by remote devices that are not shared locally. */
  async pendingFolders(): Promise<PendingFolders> {
    return (await this.request<PendingFolders | null>("GET", "/rest/cluster/pending/folders")) ?? {};
  }

  /** Forget a pending folder offer. */
  dismissPendingFolder(folder: string, device?: string): Promise<void> {
    return this.request("DELETE", "/rest/cluster/pending/folders", { query: { folder, device } });
  }

  // ---- events --------------------------------------------------------------

  /**
   * Long-poll the event stream.
   * @param since Last seen event id (0 for "from now" semantics on first call).
   * @param types Event types to subscribe to.
   * @param timeoutS Server-side long-poll timeout.
   * @param signal Abort signal used on shutdown.
   * @returns Events newer than `since` (possibly empty on timeout).
   */
  async events(since: number, types: string[], timeoutS: number, signal?: AbortSignal): Promise<SyncthingEvent[]> {
    const r = await this.request<SyncthingEvent[] | null>("GET", "/rest/events", {
      query: { since, timeout: timeoutS, events: types.join(",") },
      timeoutMs: (timeoutS + 15) * 1000,
      signal,
    });
    return r ?? [];
  }
}
