/**
 * End-to-end test: real Syncthing processes managed by the plugin's own
 * EmbeddedSyncthing + SyncController, syncing temporary "vaults" over
 * localhost. Discovery and relays are disabled so the test is hermetic.
 */
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, PluginSettings } from "../../src/settings";
import { resolveBinary } from "../../src/syncthing/binary";
import { SyncthingClient } from "../../src/syncthing/client";
import { instancePaths } from "../../src/syncthing/paths";
import { EmbeddedSyncthing } from "../../src/syncthing/process";
import { SyncController } from "../../src/sync/controller";
import { BEGIN_MARKER } from "../../src/sync/ignores";

const PLUGIN_ID = "embedded-syncthing";
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "est-it-"));
const appData = path.join(tmpRoot, "appdata");

interface Node {
  name: string;
  vault: string;
  proc: EmbeddedSyncthing;
  client: SyncthingClient;
  ctl: SyncController;
  settings: PluginSettings;
  pendingDevices: string[];
  pendingFolders: Array<{ folderId: string; deviceId: string }>;
  listenAddr: string;
}

const nodes: Node[] = [];
/** Plain Syncthing instances standing in for the official app (no plugin logic). */
const bare: Array<{ proc: EmbeddedSyncthing; client: SyncthingClient }> = [];
let binary: string | null = null;

/**
 * Start one plugin-managed Syncthing for a fresh vault.
 * @param name Device name.
 * @param vaultName Vault directory name (folder ID is derived from it).
 */
async function startNode(name: string, vaultName: string): Promise<Node> {
  const vault = path.join(tmpRoot, name, vaultName);
  fs.mkdirSync(path.join(vault, ".obsidian"), { recursive: true });
  const settings: PluginSettings = {
    ...DEFAULT_SETTINGS,
    deviceName: name,
    globalDiscovery: false,
    localDiscovery: false,
    relays: false,
    nat: false,
  };
  const proc = new EmbeddedSyncthing(binary!, instancePaths(vault, appData));
  const client = await proc.start();
  const node = { name, vault, proc, client, settings, pendingDevices: [], pendingFolders: [] } as unknown as Node;
  node.ctl = new SyncController({
    client,
    vaultPath: vault,
    vaultName,
    configDir: ".obsidian",
    pluginId: PLUGIN_ID,
    mode: "embedded",
    getSettings: () => node.settings,
  });
  node.ctl.on({
    pendingDevice: (id) => node.pendingDevices.push(id),
    pendingFolder: (folderId, deviceId) => node.pendingFolders.push({ folderId, deviceId }),
    folderIdChanged: (id) => (node.settings.folderId = id),
  });
  await node.ctl.init();
  node.ctl.start();
  const status = await client.systemStatus();
  const tcp = Object.keys((status as any).connectionServiceStatus).find((k) => k.startsWith("tcp://"))!;
  node.listenAddr = `tcp://127.0.0.1:${tcp.split(":").pop()}`;
  nodes.push(node);
  return node;
}

/** Poll until a predicate holds. */
async function until(pred: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for: ${what}`);
}

beforeAll(async () => {
  // Fall back to the user-level managed download (e.g. installed by the headless runner on Linux).
  binary = (await resolveBinary("", appData))?.path ?? (await resolveBinary(""))?.path ?? null;
});

afterAll(async () => {
  for (const n of nodes) {
    n.ctl.stop();
    await n.proc.stop(n.client);
  }
  for (const b of bare) await b.proc.stop(b.client);
  // Every Syncthing process (monitor and worker) must be gone once stop() resolves.
  let leftovers = "";
  try {
    leftovers = execFileSync("pgrep", ["-fl", tmpRoot], { encoding: "utf8" });
  } catch {
    // pgrep exits 1 when nothing matches - the expected case.
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  expect(leftovers).toBe("");
});

describe.runIf(() => true)("embedded syncthing end-to-end", () => {
  let a: Node;
  let b: Node;

  it("starts an isolated instance per vault and registers the vault as a folder", async () => {
    if (!binary) return expect.fail("No Syncthing binary found; install Syncthing or run the download test");
    a = await startNode("alpha", "TestVault");
    b = await startNode("beta", "TestVault");
    expect(a.ctl.myId).not.toBe(b.ctl.myId);
    // The header-based ID lookup must agree with /rest/system/status.
    expect(await a.client.myId()).toBe((await a.client.systemStatus()).myID);
    expect(a.ctl.folderId).toBe("obsidian-testvault");
    const folder = await a.client.folder("obsidian-testvault");
    expect(folder?.path).toBe(a.vault);
    expect(folder?.versioning.type).toBe("staggered");
    const ign = await a.client.ignores(a.ctl.folderId);
    expect(ign.ignore).toContain(BEGIN_MARKER);
    expect(fs.readFileSync(path.join(a.vault, ".stignore"), "utf8")).toContain("/.obsidian/workspace.json");
    expect((await a.ctl.refresh()).phase).toBe("unconfigured");
  });

  it("pairs devices: one side adds, the other gets a pending request and accepts", async () => {
    await a.ctl.addDevice(b.ctl.myId.toLowerCase(), "beta", { addresses: [b.listenAddr] });
    await until(() => b.pendingDevices.includes(a.ctl.myId), 60_000, "beta sees alpha as pending device");
    await b.ctl.acceptPendingDevice(a.ctl.myId);
    // beta needs alpha's address because discovery is off in the test.
    await b.ctl.addDevice(a.ctl.myId, "", { addresses: [a.listenAddr] });
    expect((await b.ctl.peers()).map((p) => p.name)).toEqual(["alpha"]);
    await a.ctl.waitFor((s) => s.phase === "synced", 60_000);
    await b.ctl.waitFor((s) => s.phase === "synced", 60_000);
  });

  it("syncs notes and config but not workspace layout or the plugin's data.json", async () => {
    fs.writeFileSync(path.join(a.vault, "Hello.md"), "# Hello from alpha\n");
    fs.mkdirSync(path.join(a.vault, ".obsidian", "plugins", PLUGIN_ID), { recursive: true });
    fs.writeFileSync(path.join(a.vault, ".obsidian", "app.json"), '{"x":1}');
    fs.writeFileSync(path.join(a.vault, ".obsidian", "workspace.json"), '{"alpha":true}');
    fs.writeFileSync(path.join(a.vault, ".obsidian", "plugins", PLUGIN_ID, "data.json"), '{"secret":1}');
    fs.writeFileSync(path.join(a.vault, ".obsidian", "plugins", PLUGIN_ID, "main.js"), "//plugin");
    for (const p of ["Hello.md", ".obsidian"]) a.ctl.requestScan(p);

    await until(() => fs.existsSync(path.join(b.vault, "Hello.md")), 60_000, "Hello.md on beta");
    expect(fs.readFileSync(path.join(b.vault, "Hello.md"), "utf8")).toBe("# Hello from alpha\n");
    await until(() => fs.existsSync(path.join(b.vault, ".obsidian", "plugins", PLUGIN_ID, "main.js")), 30_000, "plugin main.js");
    expect(fs.existsSync(path.join(b.vault, ".obsidian", "app.json"))).toBe(true);
    expect(fs.existsSync(path.join(b.vault, ".obsidian", "workspace.json"))).toBe(false);
    expect(fs.existsSync(path.join(b.vault, ".obsidian", "plugins", PLUGIN_ID, "data.json"))).toBe(false);

    // And back the other way, including deletes.
    fs.writeFileSync(path.join(b.vault, "FromBeta.md"), "beta");
    fs.rmSync(path.join(b.vault, "Hello.md"));
    b.ctl.requestScan("FromBeta.md");
    b.ctl.requestScan("Hello.md");
    await until(() => fs.existsSync(path.join(a.vault, "FromBeta.md")) && !fs.existsSync(path.join(a.vault, "Hello.md")), 60_000, "beta changes on alpha");
    // Staggered versioning keeps the deleted note recoverable.
    await until(() => fs.existsSync(path.join(a.vault, ".stversions")), 10_000, "version kept on alpha");
  });

  it("joins a vault with a different name by adopting the peer's folder ID", async () => {
    const c = await startNode("gamma", "My Other Name");
    expect(c.ctl.folderId).toBe("obsidian-my-other-name");
    await c.ctl.addDevice(a.ctl.myId, "alpha", { addresses: [a.listenAddr] });
    await until(() => a.pendingDevices.includes(c.ctl.myId), 60_000, "alpha sees gamma as pending");
    await a.ctl.acceptPendingDevice(c.ctl.myId);
    await a.ctl.addDevice(c.ctl.myId, "", { addresses: [c.listenAddr] });
    await until(() => c.pendingFolders.some((p) => p.folderId === "obsidian-testvault"), 60_000, "gamma sees the offered vault folder");
    await c.ctl.adoptFolderId("obsidian-testvault");
    expect(c.settings.folderId).toBe("obsidian-testvault");
    await until(() => fs.existsSync(path.join(c.vault, "FromBeta.md")), 60_000, "content on gamma");
    // The original managed ignores came along to the re-keyed folder.
    expect((await c.client.ignores("obsidian-testvault")).ignore).toContain(BEGIN_MARKER);
  });

  it("pauses, resumes and removes devices", async () => {
    await a.ctl.setPaused(true);
    expect((await a.ctl.refresh()).phase).toBe("paused");
    await a.ctl.setPaused(false);
    await a.ctl.removeDevice(b.ctl.myId);
    expect((await a.ctl.peers()).some((p) => p.id === b.ctl.myId)).toBe(false);
    expect(await a.client.device(b.ctl.myId)).toBeNull();
  });

  it("adopts a still-running instance after a simulated crash and stops cleanly", async () => {
    // Simulate Obsidian dying: forget the supervisor but leave the process running.
    const orphanPaths = instancePaths(b.vault, appData);
    b.ctl.stop();
    const again = new EmbeddedSyncthing(binary!, orphanPaths);
    const client = await again.start();
    expect((await client.systemStatus()).myID).toBe(b.ctl.myId);
    await again.stop(client);
    expect(await client.ping(1000)).toBe(false);
    nodes.splice(nodes.indexOf(b), 1);
  });
});

/**
 * Start a plain Syncthing that is configured only through the REST API, the
 * way a user would click through the official GUI.
 * @param name Device name.
 * @returns Client, device ID and listen address.
 */
async function startOfficial(name: string): Promise<{ client: SyncthingClient; id: string; addr: string; home: string }> {
  const home = path.join(tmpRoot, name);
  const proc = new EmbeddedSyncthing(binary!, instancePaths(home, appData));
  const client = await proc.start();
  bare.push({ proc, client });
  await client.patchOptions({ globalAnnounceEnabled: false, localAnnounceEnabled: false, relaysEnabled: false, natEnabled: false });
  const st = await client.systemStatus();
  await client.patchDevice(st.myID, { name });
  const tcp = Object.keys((st as any).connectionServiceStatus).find((k) => k.startsWith("tcp://"))!;
  return { client, id: st.myID, addr: `tcp://127.0.0.1:${tcp.split(":").pop()}`, home };
}

describe("supervisor death", () => {
  it("Syncthing survives a kill -9 of its supervisor (no SIGPIPE) and is adopted on next start", async () => {
    if (!binary) return expect.fail("No Syncthing binary found");
    const dataDir = path.join(tmpRoot, "sigpipe-data");
    const vault = path.join(tmpRoot, "sigpipe", "Orphaned");
    fs.mkdirSync(path.join(vault, ".obsidian", "plugins", PLUGIN_ID), { recursive: true });
    fs.writeFileSync(
      path.join(vault, ".obsidian", "plugins", PLUGIN_ID, "data.json"),
      JSON.stringify({ binaryPath: binary, globalDiscovery: false, localDiscovery: false, relays: false, nat: false }),
    );
    const headless = path.resolve("dist/headless.cjs");
    expect(fs.existsSync(headless)).toBe(true);
    const { spawn } = await import("child_process");
    const sup = spawn(process.execPath, [headless, "serve", "--vault", vault, "--data-dir", dataDir], { stdio: "ignore" });
    const paths = instancePaths(vault, dataDir);
    // .stignore is written by the controller once Syncthing is up and the vault folder is configured.
    await until(() => fs.existsSync(path.join(vault, ".stignore")), 60_000, "headless serve ready");
    const pid = JSON.parse(fs.readFileSync(paths.stateFile, "utf8")).pid as number;
    sup.kill("SIGKILL");
    await new Promise((r) => sup.once("exit", r));
    // Make Syncthing write INFO log output after its supervisor is gone (adding
    // a folder logs; a broken stdout pipe would now kill it with SIGPIPE).
    const st = JSON.parse(fs.readFileSync(paths.stateFile, "utf8"));
    const orphan = new SyncthingClient({ baseUrl: `http://127.0.0.1:${st.guiPort}`, apiKey: st.apiKey });
    const defaults = await orphan.defaultFolder();
    for (let i = 0; i < 3; i++) {
      const dir = path.join(tmpRoot, "sigpipe", `trigger${i}`);
      fs.mkdirSync(dir, { recursive: true });
      await orphan.putFolder({ ...defaults, id: `trigger${i}`, label: `trigger${i}`, path: dir }).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 1000));
    }
    await new Promise((r) => setTimeout(r, 3000));
    expect(() => process.kill(pid, 0)).not.toThrow();
    const again = new EmbeddedSyncthing(binary!, paths);
    const client = await again.start();
    expect(again.logTail(5).join("\n")).toContain(`adopted running Syncthing (pid ${pid})`);
    await again.stop(client);
  });
});

describe("interoperability with the official Syncthing app", () => {
  let plugin: Node;

  it("an official client accepts the offered vault folder and syncs both ways", async () => {
    if (!binary) return expect.fail("No Syncthing binary found");
    plugin = await startNode("desk", "Shared Notes");
    const off = await startOfficial("nas");

    // Official side: "Add Remote Device" with the plugin's ID.
    const devDefaults = await off.client.defaultDevice();
    await off.client.putDevice({ ...devDefaults, deviceID: plugin.ctl.myId, name: "desk", addresses: [plugin.listenAddr] });
    // Plugin side: add the official device (as the user would in the plugin UI / CLI).
    await plugin.ctl.addDevice(off.id, "nas", { addresses: [off.addr] });

    // Official side sees "desk wants to share folder Shared Notes" and accepts it at a path of its choosing.
    await until(async () => !!(await off.client.pendingFolders())["obsidian-shared-notes"], 60_000, "official sees offered folder");
    const offer = (await off.client.pendingFolders())["obsidian-shared-notes"].offeredBy[plugin.ctl.myId];
    expect(offer.label).toBe("Shared Notes");
    const target = path.join(off.home, "Backups", "notes");
    const fDefaults = await off.client.defaultFolder();
    await off.client.putFolder({
      ...fDefaults,
      id: "obsidian-shared-notes",
      label: offer.label,
      path: target,
      devices: [...fDefaults.devices, { deviceID: plugin.ctl.myId }],
    });

    fs.writeFileSync(path.join(plugin.vault, "Plan.md"), "from obsidian");
    plugin.ctl.requestScan("Plan.md");
    await until(() => fs.existsSync(path.join(target, "Plan.md")), 60_000, "note on official client");

    fs.writeFileSync(path.join(target, "FromNas.md"), "from nas");
    await off.client.scan("obsidian-shared-notes", "FromNas.md");
    await until(() => fs.existsSync(path.join(plugin.vault, "FromNas.md")), 60_000, "note from official client");
    await plugin.ctl.waitFor((s) => s.phase === "synced", 60_000);
  });

  it("peers that only lack files ignored by design are reported as synced, not 99%", async () => {
    // Replays the real history seen on a user's vault: an existing device (p1)
    // synced .DS_Store/workspace.json with an official peer that has no ignore
    // rules, then installed the plugin (managed ignores), then a new plugin
    // device (p2) joined that never receives those files.
    const p1 = await startNode("mesh-1", "Mesh");
    const off = await startOfficial("mesh-official");
    await p1.client.setIgnores(p1.ctl.folderId, []); // "before the plugin": no ignores
    await p1.ctl.addDevice(off.id, "official", { addresses: [off.addr] });
    const dd = await off.client.defaultDevice();
    await off.client.putDevice({ ...dd, deviceID: p1.ctl.myId, name: "mesh-1", addresses: [p1.listenAddr] });
    const target = path.join(off.home, "Mesh");
    fs.mkdirSync(path.join(target, ".obsidian"), { recursive: true });
    fs.writeFileSync(path.join(target, ".DS_Store"), "finder");
    fs.writeFileSync(path.join(target, ".obsidian", "workspace.json"), "{}");
    fs.writeFileSync(path.join(target, "Real.md"), "real note");
    const fd = await off.client.defaultFolder();
    await off.client.putFolder({ ...fd, id: "obsidian-mesh", label: "Mesh", path: target, devices: [...fd.devices, { deviceID: p1.ctl.myId }] });
    await until(() => fs.existsSync(path.join(p1.vault, ".DS_Store")) && fs.existsSync(path.join(p1.vault, "Real.md")), 60_000, "p1 has everything");

    await p1.ctl.ensureIgnores(); // plugin installed: managed ignores now apply on p1
    const p2 = await startNode("mesh-2", "Mesh");
    await p1.ctl.addDevice(p2.ctl.myId, "mesh-2", { addresses: [p2.listenAddr] });
    await p2.ctl.addDevice(p1.ctl.myId, "mesh-1", { addresses: [p1.listenAddr] });
    await until(() => fs.existsSync(path.join(p2.vault, "Real.md")), 60_000, "note on p2");
    expect(fs.existsSync(path.join(p2.vault, ".DS_Store"))).toBe(false);

    // Raw Syncthing keeps saying p2 "needs" the ignored files forever...
    await until(async () => ((await p1.client.completion("obsidian-mesh", p2.ctl.myId)).needItems ?? 0) > 0, 30_000, "raw remote need");
    // ...but the plugin reports the vault as synced.
    const snap = await p1.ctl.waitFor((s) => s.phase === "synced", 60_000);
    expect(snap.peers.find((p) => p.id === p2.ctl.myId)?.completion).toBe(100);
  });

  it("external mode adopts a folder the official app already syncs for this vault", async () => {
    const off = await startOfficial("existing");
    const vault = path.join(tmpRoot, "existing-vault", "Journal");
    fs.mkdirSync(vault, { recursive: true });
    const before = await off.client.options();
    const fDefaults = await off.client.defaultFolder();
    await off.client.putFolder({ ...fDefaults, id: "abcd-1234", label: "Journal", path: vault });

    const settings: PluginSettings = { ...DEFAULT_SETTINGS };
    const ctl = new SyncController({
      client: off.client,
      vaultPath: vault,
      vaultName: "Journal",
      configDir: ".obsidian",
      pluginId: PLUGIN_ID,
      mode: "external",
      getSettings: () => settings,
    });
    ctl.on({ folderIdChanged: (id) => (settings.folderId = id) });
    const { created } = await ctl.init();
    expect(created).toBe(false);
    expect(ctl.folderId).toBe("abcd-1234");
    expect(settings.folderId).toBe("abcd-1234");
    expect((await off.client.folders()).length).toBe(1);
    // External mode must not touch the user's global Syncthing options.
    expect(await off.client.options()).toEqual(before);
    expect((await off.client.ignores("abcd-1234")).ignore).toContain(BEGIN_MARKER);
  });
});
