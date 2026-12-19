/**
 * Obsidian CLI integration (Obsidian >= 1.12.2):
 *
 *   obsidian embedded-syncthing                  # status summary
 *   obsidian embedded-syncthing:id               # this device's ID
 *   obsidian embedded-syncthing:add id=<ID> name=<name>
 *   obsidian embedded-syncthing:wait timeout=120 # block until synced (scripting)
 *
 * Handlers return plain text (or JSON with format=json) and throw on errors.
 */
import type { CliData, CliFlags } from "obsidian";
import type EmbeddedSyncthingPlugin from "./main";
import { formatBytes, SyncSnapshot } from "./sync/status";

const FORMAT: CliFlags = { format: { value: "text|json", description: "Output format (default: text)" } };

/**
 * Render a snapshot as human-readable text.
 * @param s Snapshot.
 * @returns Multi-line summary.
 */
export function describeSnapshot(s: SyncSnapshot): string {
  const lines = [
    `status: ${s.phase}${s.progress !== null ? ` ${s.progress}%` : ""}`,
    `device: ${s.myId || "-"}`,
    `folder: ${s.folderId || "-"} (${s.folderState || "-"}, ${s.globalFiles} files, ${formatBytes(s.globalBytes)})`,
  ];
  if (s.localNeedItems) lines.push(`to download: ${s.localNeedItems} items / ${formatBytes(s.localNeedBytes)}`);
  for (const p of s.peers) {
    const state = p.connected
      ? `connected${p.remoteState === "notSharing" ? ", has not accepted vault" : ""}${p.completion !== null ? `, ${Math.floor(p.completion)}%` : ""}`
      : "offline";
    lines.push(`peer: ${p.name || "-"} ${p.id} [${state}]`);
  }
  for (const e of s.errors) lines.push(`error: ${e}`);
  return lines.join("\n");
}

/**
 * Register all CLI handlers (no-op on Obsidian versions without CLI support).
 * @param plugin Plugin instance.
 */
export function registerCli(plugin: EmbeddedSyncthingPlugin): void {
  const reg = (plugin as unknown as { registerCliHandler?: EmbeddedSyncthingPlugin["registerCliHandler"] }).registerCliHandler;
  if (typeof reg !== "function") return;
  const id = plugin.manifest.id;
  const add = (cmd: string, desc: string, flags: CliFlags | null, fn: (p: CliData) => Promise<string> | string) =>
    plugin.registerCliHandler(cmd ? `${id}:${cmd}` : id, desc, flags, async (p) => {
      try {
        return await fn(p);
      } catch (e) {
        return `Error: ${e instanceof Error ? e.message : String(e)}`;
      }
    });
  const json = (p: CliData) => p.format === "json";
  const fresh = async () => (plugin.ctl ? plugin.ctl.refresh() : plugin.snapshot);

  add("", "Show Syncthing sync status for this vault", FORMAT, async (p) => {
    const s = await fresh();
    return json(p) ? JSON.stringify(s, null, 2) : describeSnapshot(s);
  });

  add("id", "Print this device's Syncthing device ID", null, () => plugin.requireCtl().myId);

  add("devices", "List devices that sync this vault", FORMAT, async (p) => {
    const s = await fresh();
    if (json(p)) return JSON.stringify(s.peers, null, 2);
    return s.peers.length
      ? s.peers.map((d) => `${d.id}\t${d.name}\t${d.connected ? "connected" : "offline"}\t${d.completion ?? ""}`).join("\n")
      : "(no devices)";
  });

  add(
    "add",
    "Add a device and share this vault with it",
    {
      id: { value: "<device-id>", description: "Device ID of the other device", required: true },
      name: { value: "<name>", description: "Display name" },
      address: { value: "<addr>", description: "Optional address, e.g. tcp://192.168.1.5:22000 (default: dynamic)" },
      introducer: { description: "Also add devices this device shares the vault with" },
    },
    async (p) => {
      const added = await plugin.requireCtl().addDevice(p.id, p.name ?? "", {
        addresses: p.address ? [p.address] : undefined,
        introducer: p.introducer === "true",
      });
      return `Added ${added}. Syncing starts once the other device accepts this device (${plugin.requireCtl().myId}).`;
    },
  );

  add("remove", "Stop syncing this vault with a device", { id: { value: "<device-id>", description: "Device ID", required: true } }, async (p) => {
    await plugin.requireCtl().removeDevice(p.id);
    return `Removed ${p.id}`;
  });

  add("pending", "List devices and folders waiting for approval", FORMAT, async (p) => {
    const ctl = plugin.requireCtl();
    const devices = await ctl.pendingDevices();
    const folders = await ctl.foreignFolderOffers();
    if (json(p)) return JSON.stringify({ devices, folders }, null, 2);
    const lines = [
      ...Object.entries(devices).map(([d, i]) => `device: ${d} "${i.name}" from ${i.address}  -> accept with: ${id}:accept id=${d}`),
      ...folders.map((f) => `folder: ${f.folderId} "${f.offer.label}" offered by ${f.deviceId}  -> join with: ${id}:join folder=${f.folderId}`),
    ];
    return lines.length ? lines.join("\n") : "(nothing pending)";
  });

  add(
    "accept",
    "Accept a pending device and share this vault with it",
    { id: { value: "<device-id>", description: "Pending device ID", required: true }, name: { value: "<name>", description: "Display name" } },
    async (p) => `Accepted ${await plugin.requireCtl().acceptPendingDevice(p.id, p.name)}`,
  );

  add(
    "join",
    "Sync this vault under a folder ID offered by another device",
    { folder: { value: "<folder-id>", description: "Offered folder ID", required: true } },
    async (p) => {
      await plugin.requireCtl().adoptFolderId(p.folder);
      return `This vault now syncs as folder "${p.folder}"`;
    },
  );

  add("pause", "Pause syncing this vault", null, async () => {
    await plugin.requireCtl().setPaused(true);
    return "Paused";
  });
  add("resume", "Resume syncing this vault", null, async () => {
    await plugin.requireCtl().setPaused(false);
    return "Resumed";
  });
  add("rescan", "Rescan the vault now", { path: { value: "<path>", description: "Only rescan this vault-relative path" } }, async (p) => {
    await plugin.requireCtl().scan(p.path);
    return "Rescan requested";
  });

  add("start", "Start sync", null, async () => {
    await plugin.startSync();
    return describeSnapshot(plugin.snapshot);
  });
  add("stop", "Stop sync (until next start or Obsidian restart)", null, async () => {
    await plugin.stopSync();
    return "Stopped";
  });
  add("restart", "Restart sync", null, async () => {
    await plugin.restartSync();
    return describeSnapshot(plugin.snapshot);
  });

  add(
    "wait",
    "Wait until the vault is fully synced with connected devices",
    { timeout: { value: "<seconds>", description: "Give up after this many seconds (default 120)" } },
    async (p) => {
      const timeout = Number(p.timeout ?? 120) * 1000;
      const s = await plugin.requireCtl().waitFor((x) => x.phase === "synced", timeout);
      return describeSnapshot(s);
    },
  );

  add("conflicts", "List sync conflict copies in the vault", FORMAT, (p) => {
    const list = plugin.conflicts();
    if (json(p)) return JSON.stringify(list, null, 2);
    return list.length ? list.map((c) => `${c.path}\t(conflicts with ${c.original}, device ${c.device})`).join("\n") : "(no conflicts)";
  });

  add("ignores", "Print the ignore patterns to use on official Syncthing clients", null, () => plugin.managedIgnorePatterns().join("\n"));

  add("log", "Print recent Syncthing/plugin log lines", { lines: { value: "<n>", description: "Number of lines (default 50)" } }, (p) =>
    plugin.logText(Number(p.lines ?? 50)),
  );
}
