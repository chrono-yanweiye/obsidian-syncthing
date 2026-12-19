/**
 * Headless runner: the plugin's sync core without the Obsidian GUI, for
 * servers and machines where Obsidian cannot run. It shares settings with the
 * plugin (the vault's `.obsidian/plugins/embedded-syncthing/data.json`) and the
 * same per-vault Syncthing instance directory, so a vault can be served
 * headless on one machine and opened in Obsidian on another without changes.
 *
 *   node headless.cjs serve  --vault ~/Notes        # run in the foreground
 *   node headless.cjs id     --vault ~/Notes
 *   node headless.cjs add    --vault ~/Notes <DEVICE-ID> [--name Laptop] [--address tcp://h:22000]
 *   node headless.cjs status --vault ~/Notes [--json]
 */
import * as fs from "fs";
import * as path from "path";
import { describeSnapshot } from "./cli";
import { DEFAULT_SETTINGS, PluginSettings } from "./settings";
import { BinaryInfo, downloadBinary, Fetcher, resolveBinary } from "./syncthing/binary";
import { SyncthingClient } from "./syncthing/client";
import { instancePaths } from "./syncthing/paths";
import { EmbeddedSyncthing } from "./syncthing/process";
import { parseConflict } from "./sync/conflicts";
import { SyncController } from "./sync/controller";
import { buildManagedPatterns } from "./sync/ignores";

const PLUGIN_ID = "embedded-syncthing";
const CONFIG_DIR = ".obsidian";

interface Args {
  cmd: string;
  positional: string[];
  flags: Record<string, string | true>;
}

/**
 * Parse `cmd pos... --flag value --bool`.
 * @param argv Process arguments after the script.
 * @returns Parsed arguments.
 */
export function parseArgs(argv: string[]): Args {
  const [cmd = "help", ...rest] = argv;
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      if (v !== undefined) flags[k] = v;
      else if (rest[i + 1] !== undefined && !rest[i + 1].startsWith("--")) flags[k] = rest[++i];
      else flags[k] = true;
    } else positional.push(a);
  }
  return { cmd, positional, flags };
}

/** Settings file shared with the Obsidian plugin. */
function settingsFile(vault: string): string {
  return path.join(vault, CONFIG_DIR, "plugins", PLUGIN_ID, "data.json");
}

/** Load plugin settings for a vault (defaults if none). */
function loadSettings(vault: string): PluginSettings {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(settingsFile(vault), "utf8")) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/** Persist plugin settings for a vault. */
function saveSettings(vault: string, s: PluginSettings): void {
  fs.mkdirSync(path.dirname(settingsFile(vault)), { recursive: true });
  fs.writeFileSync(settingsFile(vault), JSON.stringify(s, null, 2));
}

const nodeFetcher: Fetcher = async (url, headers) => {
  const r = await fetch(url, { headers, redirect: "follow" });
  if (!r.ok) throw new Error(`GET ${url} failed with HTTP ${r.status}`);
  return r.arrayBuffer();
};

/** Timestamped log line. */
function log(msg: string): void {
  process.stdout.write(`${new Date().toISOString()} ${msg}\n`);
}

/**
 * Client for a running instance of this vault (started by `serve` or by Obsidian).
 * @param vault Vault path.
 * @returns Client, or throws when nothing is running.
 */
async function runningClient(vault: string, s: PluginSettings): Promise<SyncthingClient> {
  if (s.mode === "external") return new SyncthingClient({ baseUrl: s.externalUrl, apiKey: s.externalApiKey });
  const p = instancePaths(vault);
  let st: { apiKey: string; guiPort: number };
  try {
    st = JSON.parse(fs.readFileSync(p.stateFile, "utf8"));
  } catch {
    throw new Error(`No Syncthing instance for ${vault}; start one with: serve --vault ${vault}`);
  }
  const c = new SyncthingClient({ baseUrl: `http://127.0.0.1:${st.guiPort}`, apiKey: st.apiKey });
  if (!(await c.ping(3000))) throw new Error(`Syncthing for ${vault} is not running; start it with: serve --vault ${vault}`);
  return c;
}

/** Build a controller bound to a vault. */
function controllerFor(vault: string, client: SyncthingClient, s: PluginSettings): SyncController {
  return new SyncController({
    client,
    vaultPath: vault,
    vaultName: path.basename(vault),
    configDir: CONFIG_DIR,
    pluginId: PLUGIN_ID,
    mode: s.mode,
    getSettings: () => s,
    log,
  });
}

/**
 * Run sync in the foreground until SIGINT/SIGTERM.
 * @param vault Vault path.
 * @param a Parsed args.
 */
async function serve(vault: string, a: Args): Promise<void> {
  const s = loadSettings(vault);
  fs.mkdirSync(path.join(vault, CONFIG_DIR), { recursive: true });
  let client: SyncthingClient;
  let proc: EmbeddedSyncthing | null = null;
  if (s.mode === "external") {
    client = await runningClient(vault, s);
  } else {
    let bin: BinaryInfo | null = await resolveBinary(String(a.flags.binary ?? s.binaryPath ?? ""));
    if (!bin) {
      if (!s.allowDownload) throw new Error("No Syncthing binary found and downloads are disabled");
      bin = await downloadBinary(nodeFetcher, undefined, log);
    }
    log(`Using Syncthing ${bin.version} (${bin.source}) at ${bin.path}`);
    proc = new EmbeddedSyncthing(bin.path, instancePaths(vault), {
      // Supervisor decisions (adopt/restart/kill); raw Syncthing output stays in the instance log file.
      log: (line) => {
        if (line.startsWith("[plugin]")) log(line);
      },
      crashed: (code, signal) => {
        log(`Syncthing exited unexpectedly (code ${code}, signal ${signal}); exiting so a supervisor can restart us`);
        process.exit(1);
      },
    });
    client = await proc.start();
  }
  const ctl = controllerFor(vault, client, s);
  ctl.on({
    status: (snap) =>
      log(
        `status ${snap.phase}${snap.progress !== null ? ` ${snap.progress}%` : ""} peers=[${snap.peers
          .map((p) => `${p.name || p.id.slice(0, 7)}:${p.connected ? "up" : "down"}${p.completion !== null ? `:${Math.floor(p.completion)}%` : ""}`)
          .join(", ")}]`,
      ),
    pendingDevice: (id, info) => {
      if (a.flags["accept-devices"] === true) {
        void ctl.acceptPendingDevice(id, info.name).then(() => log(`auto-accepted device ${id} (${info.name})`));
      } else log(`pending device ${id} "${info.name}" from ${info.address} -> accept with: accept ${id} --vault ${vault}`);
    },
    pendingFolder: (folderId, deviceId, offer) =>
      log(`device ${deviceId} offers folder "${folderId}" (${offer.label}) -> join with: join ${folderId} --vault ${vault}`),
    folderIdChanged: (id) => {
      s.folderId = id;
      saveSettings(vault, s);
    },
  });
  await ctl.init();
  ctl.start();
  log(`Serving ${vault} as folder "${ctl.folderId}"; this device: ${ctl.myId}`);

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    log("Stopping…");
    ctl.stop();
    await proc?.stop(client);
    process.exit(0);
  };
  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());
  await new Promise(() => undefined);
}

const HELP = `Embedded Syncthing headless runner

Usage: headless.cjs <command> [--vault <path>] [options]

  serve [--accept-devices] [--binary <path>]   run sync in the foreground
  id                                            print this device's ID
  status [--json]                               sync status
  devices [--json]                              devices sharing the vault
  add <device-id> [--name <n>] [--address <a>] [--introducer]
  remove <device-id>
  pending [--json]                              devices/folders awaiting approval
  accept <device-id> [--name <n>]
  join <folder-id>                              adopt a folder ID offered by a peer
  pause | resume | rescan [--path <p>]
  wait [--timeout <s>]                          block until synced
  conflicts                                     list .sync-conflict copies
  ignores                                       ignore patterns for official clients

--vault defaults to the current directory. --data-dir overrides where Syncthing
binaries and per-vault instances are stored (env EMBEDDED_SYNCTHING_DIR).`;

/**
 * Entry point.
 * @param argv Arguments after the script name.
 * @returns Process exit code.
 */
export async function main(argv: string[]): Promise<number> {
  const a = parseArgs(argv);
  if (typeof a.flags["data-dir"] === "string") process.env.EMBEDDED_SYNCTHING_DIR = a.flags["data-dir"];
  const vault = path.resolve(String(a.flags.vault ?? process.cwd()));
  const json = a.flags.json === true;
  const out = (x: string) => process.stdout.write(x.endsWith("\n") ? x : x + "\n");

  if (a.cmd === "help" || a.flags.help) {
    out(HELP);
    return 0;
  }
  if (a.cmd === "serve") {
    await serve(vault, a);
    return 0;
  }
  if (a.cmd === "ignores") {
    const s = loadSettings(vault);
    out(
      buildManagedPatterns({ configDir: CONFIG_DIR, pluginId: PLUGIN_ID, syncConfigDir: s.syncConfigDir, extraPatterns: s.extraIgnores.split(/\r?\n/) }).join(
        "\n",
      ),
    );
    return 0;
  }
  if (a.cmd === "conflicts") {
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === ".stversions" || e.name === ".stfolder") continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (parseConflict(e.name)) found.push(path.relative(vault, full));
      }
    };
    walk(vault);
    out(found.length ? found.join("\n") : "(no conflicts)");
    return 0;
  }

  const s = loadSettings(vault);
  const ctl = controllerFor(vault, await runningClient(vault, s), s);
  await ctl.attach();
  const arg0 = a.positional[0];
  const need = (what: string) => {
    if (!arg0) throw new Error(`Missing ${what}`);
    return arg0;
  };
  switch (a.cmd) {
    case "id":
      out(ctl.myId);
      break;
    case "status": {
      const snap = await ctl.refresh();
      out(json ? JSON.stringify(snap, null, 2) : describeSnapshot(snap));
      break;
    }
    case "devices": {
      const snap = await ctl.refresh();
      out(json ? JSON.stringify(snap.peers, null, 2) : snap.peers.map((p) => `${p.id}\t${p.name}\t${p.connected ? "connected" : "offline"}`).join("\n") || "(no devices)");
      break;
    }
    case "add": {
      const id = await ctl.addDevice(need("device ID"), String(a.flags.name ?? ""), {
        addresses: typeof a.flags.address === "string" ? [a.flags.address] : undefined,
        introducer: a.flags.introducer === true,
      });
      out(`Added ${id}`);
      break;
    }
    case "remove":
      await ctl.removeDevice(need("device ID"));
      out("Removed");
      break;
    case "pending": {
      const devices = await ctl.pendingDevices();
      const folders = await ctl.foreignFolderOffers();
      out(
        json
          ? JSON.stringify({ devices, folders }, null, 2)
          : [
              ...Object.entries(devices).map(([d, i]) => `device ${d} "${i.name}" from ${i.address}`),
              ...folders.map((f) => `folder ${f.folderId} "${f.offer.label}" from ${f.deviceId}`),
            ].join("\n") || "(nothing pending)",
      );
      break;
    }
    case "accept":
      out(`Accepted ${await ctl.acceptPendingDevice(need("device ID"), typeof a.flags.name === "string" ? a.flags.name : undefined)}`);
      break;
    case "join":
      await ctl.adoptFolderId(need("folder ID"));
      s.folderId = ctl.folderId;
      saveSettings(vault, s);
      out(`Joined folder ${ctl.folderId}`);
      break;
    case "pause":
    case "resume":
      await ctl.setPaused(a.cmd === "pause");
      out(a.cmd === "pause" ? "Paused" : "Resumed");
      break;
    case "rescan":
      await ctl.scan(typeof a.flags.path === "string" ? a.flags.path : undefined);
      out("Rescan requested");
      break;
    case "wait": {
      const snap = await ctl.waitFor((x) => x.phase === "synced", Number(a.flags.timeout ?? 120) * 1000);
      out(describeSnapshot(snap));
      break;
    }
    default:
      out(HELP);
      return 2;
  }
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`Error: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    },
  );
}
