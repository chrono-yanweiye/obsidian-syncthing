/**
 * Filesystem locations used by the embedded Syncthing.
 *
 * Everything lives OUTSIDE the vault so the Syncthing database, keys and
 * binary are never synced themselves and no per-device path setup is needed.
 */
import * as crypto from "crypto";
import * as os from "os";
import * as path from "path";

export const APP_DIR_NAME = "obsidian-embedded-syncthing";

/**
 * Per-user application data directory for this plugin.
 * @param platform Node platform (injectable for tests).
 * @param env Environment variables (injectable for tests).
 * @param home Home directory (injectable for tests).
 * @returns Absolute directory path.
 */
export function appDataDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  // Explicit override (headless --data-dir, tests, portable setups).
  if (env.EMBEDDED_SYNCTHING_DIR) return path.resolve(env.EMBEDDED_SYNCTHING_DIR);
  if (platform === "darwin") return path.join(home, "Library", "Application Support", APP_DIR_NAME);
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return path.win32.join(base, APP_DIR_NAME);
  }
  const base = env.XDG_DATA_HOME || path.join(home, ".local", "share");
  return path.join(base, APP_DIR_NAME);
}

/**
 * Stable per-vault key so that each vault on this machine gets its own
 * Syncthing identity and database, and copies of a vault never share one.
 * @param vaultPath Absolute vault path.
 * @returns 16 hex chars.
 */
export function vaultKey(vaultPath: string): string {
  return crypto.createHash("sha256").update(path.resolve(vaultPath)).digest("hex").slice(0, 16);
}

/** Paths for one vault's embedded instance. */
export interface InstancePaths {
  /** Root of this vault's instance data. */
  root: string;
  /** Syncthing --home (config, keys, database). */
  home: string;
  /** Plugin-owned runtime state (API key, port, pid). */
  stateFile: string;
  /** Captured Syncthing output. */
  logFile: string;
}

/**
 * Resolve the instance directories for a vault.
 * @param vaultPath Absolute vault path.
 * @param base Application data dir (defaults to {@link appDataDir}).
 * @returns Instance paths.
 */
export function instancePaths(vaultPath: string, base: string = appDataDir()): InstancePaths {
  const root = path.join(base, "instances", vaultKey(vaultPath));
  return {
    root,
    home: path.join(root, "home"),
    stateFile: path.join(root, "instance.json"),
    logFile: path.join(root, "syncthing.log"),
  };
}

/**
 * Directory that holds the plugin-managed (downloaded) Syncthing binary.
 * @param base Application data dir.
 * @returns Absolute directory path.
 */
export function managedBinDir(base: string = appDataDir()): string {
  return path.join(base, "bin");
}
