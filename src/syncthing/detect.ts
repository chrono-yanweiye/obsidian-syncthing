/**
 * Detect an official Syncthing installation's GUI address and API key by
 * reading its config.xml from the standard locations, for external mode.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export interface DetectedSyncthing {
  url: string;
  apiKey: string;
  configPath: string;
}

/**
 * Standard config.xml locations of the official Syncthing per platform.
 * @param platform Node platform.
 * @param env Environment.
 * @param home Home directory.
 * @returns Candidate paths in priority order.
 */
export function configCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string[] {
  if (platform === "darwin") return [path.join(home, "Library", "Application Support", "Syncthing", "config.xml")];
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return [path.win32.join(local, "Syncthing", "config.xml")];
  }
  const state = env.XDG_STATE_HOME || path.join(home, ".local", "state");
  const config = env.XDG_CONFIG_HOME || path.join(home, ".config");
  return [path.join(state, "syncthing", "config.xml"), path.join(config, "syncthing", "config.xml")];
}

/**
 * Extract GUI address/TLS/API key from a Syncthing config.xml.
 * @param xml File content.
 * @returns URL and API key, or null when the GUI section is missing.
 */
export function parseGuiConfig(xml: string): { url: string; apiKey: string } | null {
  const gui = xml.match(/<gui\b([^>]*)>([\s\S]*?)<\/gui>/);
  if (!gui) return null;
  const tls = /\btls="true"/.test(gui[1]);
  const address = gui[2].match(/<address>([^<]+)<\/address>/)?.[1]?.trim();
  const apiKey = gui[2].match(/<apikey>([^<]+)<\/apikey>/)?.[1]?.trim();
  if (!address || !apiKey) return null;
  // Listening on all interfaces still answers on loopback.
  const host = address.replace(/^0\.0\.0\.0(?=:)/, "127.0.0.1").replace(/^\[::\](?=:)/, "127.0.0.1");
  return { url: `${tls ? "https" : "http"}://${host}`, apiKey };
}

/**
 * Find the local official Syncthing configuration, if any.
 * @returns Detected connection info, or null.
 */
export function detectLocalSyncthing(): DetectedSyncthing | null {
  for (const p of configCandidates()) {
    try {
      const parsed = parseGuiConfig(fs.readFileSync(p, "utf8"));
      if (parsed) return { ...parsed, configPath: p };
    } catch {
      // Not installed at this location.
    }
  }
  return null;
}
