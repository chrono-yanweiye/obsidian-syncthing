/**
 * Management of the plugin-owned block inside a folder's `.stignore`.
 *
 * The plugin only rewrites lines between its BEGIN/END markers so that any
 * patterns the user added by hand (or via the official GUI) are preserved.
 */

export const BEGIN_MARKER = "// BEGIN embedded-syncthing (managed - edits inside this block are overwritten)";
export const END_MARKER = "// END embedded-syncthing";

export interface IgnoreOptions {
  /** Vault config directory, usually `.obsidian`. */
  configDir: string;
  /** Plugin id, used to exclude this plugin's device-local data.json. */
  pluginId: string;
  /** Whether the vault config directory (themes, plugins, settings) is synced. */
  syncConfigDir: boolean;
  /** Extra user patterns, one per line. */
  extraPatterns: string[];
}

/**
 * Build the managed ignore patterns for an Obsidian vault.
 * @param opts Ignore options derived from plugin settings.
 * @returns Pattern lines (without markers).
 */
export function buildManagedPatterns(opts: IgnoreOptions): string[] {
  const cfg = opts.configDir.replace(/^\/+|\/+$/g, "");
  const lines: string[] = [
    // `(?d)` lets Syncthing delete these junk files when their parent folder is removed remotely.
    "(?d).DS_Store",
    "(?d)Thumbs.db",
    "(?d)desktop.ini",
    // Obsidian's local trash is per-device, like Obsidian Sync.
    "/.trash",
  ];
  if (opts.syncConfigDir) {
    // Window layout is device-specific; syncing it makes devices fight over open tabs.
    lines.push(
      `/${cfg}/workspace.json`,
      `/${cfg}/workspace-mobile.json`,
      `/${cfg}/workspace`,
      // This plugin's data.json holds device-local settings (mode, API keys, binary path).
      `/${cfg}/plugins/${opts.pluginId}/data.json`,
    );
  } else {
    lines.push(`/${cfg}`);
  }
  for (const raw of opts.extraPatterns) {
    const p = raw.trim();
    if (p && !p.startsWith("//")) lines.push(p);
  }
  return lines;
}

/**
 * Replace (or append) the managed block in an existing ignore file.
 * @param existing Current `.stignore` lines.
 * @param managed Managed pattern lines to install.
 * @returns New lines; user lines outside the block are kept in place.
 */
export function mergeIgnoreLines(existing: string[], managed: string[]): string[] {
  const block = [BEGIN_MARKER, ...managed, END_MARKER];
  const begin = existing.indexOf(BEGIN_MARKER);
  const end = existing.indexOf(END_MARKER);
  if (begin >= 0 && end > begin) {
    return [...existing.slice(0, begin), ...block, ...existing.slice(end + 1)];
  }
  // No (well-formed) block yet: managed rules go first so user rules can still
  // override with explicit `!pattern` lines appended after it.
  const rest = existing.filter((l) => l !== BEGIN_MARKER && l !== END_MARKER);
  return [...block, ...rest];
}

/**
 * Compare two ignore line lists for equality.
 * @param a First list.
 * @param b Second list.
 * @returns True when identical.
 */
export function sameLines(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((l, i) => l === b[i]);
}
