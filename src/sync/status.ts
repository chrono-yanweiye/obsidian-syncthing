/**
 * Aggregation of raw Syncthing state into one Obsidian-Sync-like status.
 */
import type { Completion, ConnectionInfo, FolderStatus } from "../syncthing/client";

export type SyncPhase =
  | "stopped" // Syncthing not running (disabled or not started yet)
  | "starting"
  | "error" // process failed or folder in error state
  | "unconfigured" // no peer devices yet
  | "paused"
  | "offline" // peers configured, none connected
  | "waiting" // connected peers have not accepted the vault folder yet
  | "scanning"
  | "syncing"
  | "synced";

export interface PeerStatus {
  id: string;
  name: string;
  connected: boolean;
  paused: boolean;
  address: string;
  clientVersion: string;
  /** Remote completion percentage for the vault folder (connected peers only). */
  completion: number | null;
  needBytes: number;
  /** `valid`, `notSharing`, `paused` or `unknown` (Syncthing >= 1.20). */
  remoteState: string;
}

export interface SyncSnapshot {
  phase: SyncPhase;
  /** 0..100 when phase is syncing, otherwise null. */
  progress: number | null;
  /** Direction hint while syncing. */
  direction: "down" | "up" | "both" | null;
  myId: string;
  folderId: string;
  folderState: string;
  localNeedBytes: number;
  localNeedItems: number;
  globalBytes: number;
  globalFiles: number;
  peers: PeerStatus[];
  /** Human-readable error messages (process, folder, pull errors). */
  errors: string[];
  updatedAt: number;
}

export interface StatusInput {
  myId: string;
  folderId: string;
  folderPaused: boolean;
  folder: FolderStatus | null;
  peerIds: string[];
  peerNames: Record<string, string>;
  pausedPeers: Set<string>;
  connections: Record<string, ConnectionInfo>;
  completions: Record<string, Completion | undefined>;
  pullErrors: string[];
}

const SCANNING = new Set(["scanning", "scan-waiting"]);
const SYNCING = new Set(["syncing", "sync-preparing", "sync-waiting", "cleaning", "clean-waiting"]);

/**
 * Compute the user-facing snapshot from raw REST data.
 * @param inp Raw inputs gathered by the controller.
 * @returns Aggregated snapshot.
 */
export function computeSnapshot(inp: StatusInput): SyncSnapshot {
  const peers: PeerStatus[] = inp.peerIds.map((id) => {
    const c = inp.connections[id];
    const comp = c?.connected ? inp.completions[id] : undefined;
    return {
      id,
      name: inp.peerNames[id] || id.slice(0, 7),
      connected: !!c?.connected,
      paused: inp.pausedPeers.has(id) || !!c?.paused,
      address: c?.address ?? "",
      clientVersion: c?.clientVersion ?? "",
      completion: comp ? comp.completion : null,
      needBytes: comp?.needBytes ?? 0,
      remoteState: comp?.remoteState ?? "unknown",
    };
  });

  const f = inp.folder;
  const state = f?.state ?? "unknown";
  const localNeedBytes = f?.needBytes ?? 0;
  const localNeedItems = (f?.needFiles ?? 0) + (f?.needDeletes ?? 0);
  const globalBytes = f?.globalBytes ?? 0;
  const errors = [...inp.pullErrors];
  if (f?.error) errors.unshift(f.error);

  const base = {
    myId: inp.myId,
    folderId: inp.folderId,
    folderState: state,
    localNeedBytes,
    localNeedItems,
    globalBytes,
    globalFiles: f?.globalFiles ?? 0,
    peers,
    errors,
    updatedAt: Date.now(),
  };
  const mk = (phase: SyncPhase, progress: number | null = null, direction: SyncSnapshot["direction"] = null): SyncSnapshot => ({
    ...base,
    phase,
    progress,
    direction,
  });

  if (state === "error") return mk("error");
  if (inp.folderPaused) return mk("paused");
  if (peers.length === 0) return mk("unconfigured");
  if (SCANNING.has(state)) return mk("scanning");

  const connected = peers.filter((p) => p.connected && !p.paused);
  const downloading = SYNCING.has(state) || (connected.length > 0 && localNeedItems > 0);
  // Only peers that actually share the folder back can be uploaded to.
  const sharing = connected.filter((p) => p.remoteState !== "notSharing" && p.remoteState !== "paused");
  const uploading = sharing.filter((p) => p.completion !== null && p.completion < 100);

  if (downloading || uploading.length > 0) {
    const downPct = globalBytes > 0 ? Math.max(0, Math.min(100, ((globalBytes - localNeedBytes) / globalBytes) * 100)) : 100;
    const upPct = uploading.length ? Math.min(...uploading.map((p) => p.completion ?? 100)) : 100;
    const direction = downloading && uploading.length ? "both" : downloading ? "down" : "up";
    return mk("syncing", Math.floor(Math.min(downPct, upPct)), direction);
  }
  if (connected.length === 0) return mk("offline");
  if (sharing.length === 0) return mk("waiting");
  return mk("synced");
}

/**
 * Format a byte count for display.
 * @param n Bytes.
 * @returns e.g. `1.2 MB`.
 */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n;
  let i = -1;
  do {
    v /= 1024;
    i++;
  } while (v >= 1024 && i < units.length - 1);
  return `${v.toFixed(v >= 10 ? 0 : 1)} ${units[i]}`;
}
