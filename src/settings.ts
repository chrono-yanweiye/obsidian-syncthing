/**
 * Plugin settings (stored in the plugin's data.json, which is excluded from sync
 * because everything here is device-local).
 *
 * Note: the list of peer devices is NOT stored here - Syncthing's own config
 * is the single source of truth for which devices share the vault.
 */

export type RunMode = "embedded" | "external";
export type VersioningType = "none" | "trashcan" | "simple" | "staggered";

export interface PluginSettings {
  /** Start syncing automatically when Obsidian opens the vault. */
  enabled: boolean;
  /** Run a private Syncthing for this vault, or drive an existing one. */
  mode: RunMode;
  /** Syncthing folder ID for the vault; empty = derive from vault name on first start. */
  folderId: string;
  /** This device's name as shown to peers; empty = hostname. */
  deviceName: string;
  /** Custom Syncthing binary; empty = auto (managed download or system install). */
  binaryPath: string;
  /** Allow downloading the official Syncthing release when none is found. */
  allowDownload: boolean;
  /** External mode: GUI/REST URL of the existing Syncthing. */
  externalUrl: string;
  /** External mode: API key of the existing Syncthing. */
  externalApiKey: string;
  /** Sync the vault configuration directory (themes, plugins, settings). */
  syncConfigDir: boolean;
  /** Additional `.stignore` patterns, one per line. */
  extraIgnores: string;
  /** File versioning strategy for remote changes/deletions. */
  versioning: VersioningType;
  /** How long to keep old versions, in days (0 = forever). */
  versioningDays: number;
  /** Trigger an immediate Syncthing scan when Obsidian changes a file. */
  scanOnChange: boolean;
  /** Embedded mode network toggles. */
  globalDiscovery: boolean;
  localDiscovery: boolean;
  relays: boolean;
  nat: boolean;
  /** Show the status bar indicator. */
  showStatusBar: boolean;
  /** Ask before accepting devices that try to connect. */
  promptForPendingDevices: boolean;
}

export const DEFAULT_SETTINGS: PluginSettings = {
  enabled: true,
  mode: "embedded",
  folderId: "",
  deviceName: "",
  binaryPath: "",
  allowDownload: true,
  externalUrl: "http://127.0.0.1:8384",
  externalApiKey: "",
  syncConfigDir: true,
  extraIgnores: "",
  versioning: "staggered",
  versioningDays: 30,
  scanOnChange: true,
  globalDiscovery: true,
  localDiscovery: true,
  relays: true,
  nat: true,
  showStatusBar: true,
  promptForPendingDevices: true,
};
