import { describe, expect, it } from "vitest";
import { findChecksum, releaseAssetName } from "../../src/syncthing/binary";
import { appDataDir, instancePaths, vaultKey } from "../../src/syncthing/paths";
import { buildVersioning } from "../../src/sync/controller";
import { deriveFolderId, validateFolderId } from "../../src/sync/folderId";
import { BEGIN_MARKER, buildManagedPatterns, END_MARKER, isIgnored, mergeIgnoreLines } from "../../src/sync/ignores";
import { computeSnapshot, formatBytes, StatusInput } from "../../src/sync/status";
import { normalizeDeviceId } from "../../src/util/deviceId";

// A real device ID produced by `syncthing serve` during development.
const REAL_ID = "IGBSI6A-7AZ66HN-POHVN7I-6A4LFZL-M7VISIZ-AYQW5O5-4SHEVWP-733N5QW";

describe("device IDs", () => {
  it("accepts a real ID in canonical form", () => {
    expect(normalizeDeviceId(REAL_ID)).toBe(REAL_ID);
  });
  it("normalizes lowercase, spaces and missing dashes", () => {
    const messy = " " + REAL_ID.toLowerCase().replace(/-/g, " ") + " ";
    expect(normalizeDeviceId(messy)).toBe(REAL_ID);
    expect(normalizeDeviceId(REAL_ID.replace(/-/g, ""))).toBe(REAL_ID);
  });
  it("rejects a typo via the Luhn check characters", () => {
    const typo = "J" + REAL_ID.slice(1);
    expect(normalizeDeviceId(typo)).toBeNull();
  });
  it("rejects wrong lengths and garbage", () => {
    expect(normalizeDeviceId("ABC")).toBeNull();
    expect(normalizeDeviceId(REAL_ID + "A")).toBeNull();
    expect(normalizeDeviceId("")).toBeNull();
  });
});

describe("folder IDs", () => {
  it("derives a stable slug", () => {
    expect(deriveFolderId("My Notes")).toBe("obsidian-my-notes");
    expect(deriveFolderId("  Phd-Research-Obsidian ")).toBe("obsidian-phd-research-obsidian");
    expect(deriveFolderId("我的 笔记")).toBe("obsidian-我的-笔记");
    expect(deriveFolderId("!!!")).toBe("obsidian-vault");
  });
  it("validates", () => {
    expect(validateFolderId("")).not.toBeNull();
    expect(validateFolderId(" x")).not.toBeNull();
    expect(validateFolderId("obsidian-x")).toBeNull();
  });
});

describe("ignore management", () => {
  const opts = { configDir: ".obsidian", pluginId: "embedded-syncthing", syncConfigDir: true, extraPatterns: ["*.tmp", "", "// c"] };

  it("excludes workspace layout and this plugin's data.json but syncs config", () => {
    const p = buildManagedPatterns(opts);
    expect(p).toContain("/.obsidian/workspace.json");
    expect(p).toContain("/.obsidian/plugins/embedded-syncthing/data.json");
    expect(p).toContain("*.tmp");
    expect(p).not.toContain("/.obsidian");
    expect(p).not.toContain("// c");
  });
  it("excludes the whole config dir when config sync is off", () => {
    expect(buildManagedPatterns({ ...opts, syncConfigDir: false })).toContain("/.obsidian");
  });
  it("preserves user lines around the managed block and is idempotent", () => {
    const user = ["// mine", "secret/"];
    const first = mergeIgnoreLines(user, ["a", "b"]);
    expect(first).toEqual([BEGIN_MARKER, "a", "b", END_MARKER, "// mine", "secret/"]);
    const second = mergeIgnoreLines(["top", ...first, "bottom"], ["c"]);
    expect(second).toEqual(["top", BEGIN_MARKER, "c", END_MARKER, "// mine", "secret/", "bottom"]);
    expect(mergeIgnoreLines(second, ["c"])).toEqual(second);
  });
});

describe("ignore matching", () => {
  const managed = [BEGIN_MARKER, ...buildManagedPatterns({ configDir: ".obsidian", pluginId: "embedded-syncthing", syncConfigDir: true, extraPatterns: [] }), END_MARKER];
  it("matches the managed patterns like Syncthing does", () => {
    expect(isIgnored(".DS_Store", managed)).toBe(true);
    expect(isIgnored("Projects/Deep/.DS_Store", managed)).toBe(true);
    expect(isIgnored(".obsidian/workspace.json", managed)).toBe(true);
    expect(isIgnored("sub/.obsidian/workspace.json", managed)).toBe(false); // rooted pattern
    expect(isIgnored(".trash/old.md", managed)).toBe(true); // directory covers contents
    expect(isIgnored(".obsidian/plugins/embedded-syncthing/data.json", managed)).toBe(true);
    expect(isIgnored(".obsidian/plugins/embedded-syncthing/main.js", managed)).toBe(false);
    expect(isIgnored("Notes/DS_Store.md", managed)).toBe(false);
  });
  it("supports globs, case-insensitivity and negation (first match wins)", () => {
    const lines = ["!keep.pdf", "*.pdf", "(?i)Private/", "/build/**/*.o", "a?c"];
    expect(isIgnored("x/doc.pdf", lines)).toBe(true);
    expect(isIgnored("keep.pdf", lines)).toBe(false);
    expect(isIgnored("PRIVATE/secret.md", lines)).toBe(true);
    expect(isIgnored("build/x/y/z.o", lines)).toBe(true);
    expect(isIgnored("src/build/z.o", lines)).toBe(false);
    expect(isIgnored("abc", lines)).toBe(true);
    expect(isIgnored("abbc", lines)).toBe(false);
  });
});

describe("release assets", () => {
  it("maps platforms to Syncthing asset names", () => {
    expect(releaseAssetName("v2.2.0", "darwin", "arm64")).toBe("syncthing-macos-arm64-v2.2.0.zip");
    expect(releaseAssetName("v2.2.0", "win32", "x64")).toBe("syncthing-windows-amd64-v2.2.0.zip");
    expect(releaseAssetName("v2.2.0", "linux", "x64")).toBe("syncthing-linux-amd64-v2.2.0.tar.gz");
    expect(() => releaseAssetName("v2.2.0", "aix" as NodeJS.Platform, "ppc")).toThrow();
  });
  it("finds checksums in the clear-signed sums file", () => {
    const sums = [
      "-----BEGIN PGP SIGNED MESSAGE-----",
      "Hash: SHA256",
      "",
      "03b1a6e64ee32d953d3f4739e6e5134eb8ad6595045a55c1961427e47f3b73c4  syncthing-macos-arm64-v2.2.0.zip",
      "dbeed9ad6030fa4c1fbc8dd4871dd212711846346193e3ba8ff639575f60962f  syncthing-macos-amd64-v2.2.0.zip",
    ].join("\n");
    expect(findChecksum(sums, "syncthing-macos-arm64-v2.2.0.zip")).toBe(
      "03b1a6e64ee32d953d3f4739e6e5134eb8ad6595045a55c1961427e47f3b73c4",
    );
    expect(findChecksum(sums, "nope.zip")).toBeNull();
  });
});

describe("paths", () => {
  it("keeps instance data outside the vault, per OS convention", () => {
    expect(appDataDir("darwin", {}, "/Users/u")).toBe("/Users/u/Library/Application Support/obsidian-embedded-syncthing");
    expect(appDataDir("linux", {}, "/home/u")).toBe("/home/u/.local/share/obsidian-embedded-syncthing");
    expect(appDataDir("linux", { XDG_DATA_HOME: "/x" }, "/home/u")).toBe("/x/obsidian-embedded-syncthing");
    expect(appDataDir("darwin", { EMBEDDED_SYNCTHING_DIR: "/custom" }, "/Users/u")).toBe("/custom");
    const p = instancePaths("/v/Notes", "/base");
    expect(p.home.startsWith("/base/instances/")).toBe(true);
    expect(vaultKey("/v/Notes")).not.toBe(vaultKey("/v/Notes2"));
  });
});

describe("versioning", () => {
  it("builds Syncthing versioning params", () => {
    expect(buildVersioning("staggered", 30).params).toEqual({ maxAge: String(30 * 86400) });
    expect(buildVersioning("trashcan", 7).params).toEqual({ cleanoutDays: "7" });
    expect(buildVersioning("none", 7).type).toBe("");
  });
});

describe("status aggregation", () => {
  const PEER = "PEER";
  const base = (over: Partial<StatusInput> = {}): StatusInput => ({
    myId: "ME",
    folderId: "f",
    folderPaused: false,
    folder: {
      state: "idle",
      globalBytes: 1000,
      globalFiles: 10,
      localBytes: 1000,
      localFiles: 10,
      needBytes: 0,
      needFiles: 0,
      needDeletes: 0,
      inSyncBytes: 1000,
    },
    peerIds: [PEER],
    peerNames: { [PEER]: "Laptop" },
    pausedPeers: new Set(),
    connections: { [PEER]: { connected: true, paused: false, address: "x", type: "tcp", clientVersion: "v2", inBytesTotal: 0, outBytesTotal: 0 } },
    completions: { [PEER]: { completion: 100, globalBytes: 1000, needBytes: 0, needItems: 0, needDeletes: 0, remoteState: "valid" } },
    pullErrors: [],
    ...over,
  });

  it("is synced when idle and peers complete", () => {
    expect(computeSnapshot(base()).phase).toBe("synced");
  });
  it("is unconfigured without peers", () => {
    expect(computeSnapshot(base({ peerIds: [] })).phase).toBe("unconfigured");
  });
  it("is offline when no peer is connected", () => {
    expect(computeSnapshot(base({ connections: {} })).phase).toBe("offline");
  });
  it("is waiting when a connected peer has not accepted the folder", () => {
    const s = computeSnapshot(
      base({ completions: { [PEER]: { completion: 0, globalBytes: 0, needBytes: 0, needItems: 0, needDeletes: 0, remoteState: "notSharing" } } }),
    );
    expect(s.phase).toBe("waiting");
  });
  it("reports download progress", () => {
    const s = computeSnapshot(base({ folder: { ...base().folder!, state: "syncing", needBytes: 250, needFiles: 2 } }));
    expect(s.phase).toBe("syncing");
    expect(s.progress).toBe(75);
    expect(s.direction).toBe("down");
  });
  it("reports upload progress from remote completion", () => {
    const s = computeSnapshot(
      base({ completions: { [PEER]: { completion: 40, globalBytes: 1000, needBytes: 600, needItems: 3, needDeletes: 0, remoteState: "valid" } } }),
    );
    expect(s.phase).toBe("syncing");
    expect(s.progress).toBe(40);
    expect(s.direction).toBe("up");
  });
  it("prioritises error and paused", () => {
    expect(computeSnapshot(base({ folder: { ...base().folder!, state: "error", error: "boom" } })).phase).toBe("error");
    expect(computeSnapshot(base({ folderPaused: true })).phase).toBe("paused");
  });
  it("formats bytes", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(50 * 1024 * 1024)).toBe("50 MB");
  });
});
