/**
 * Locating, downloading and verifying the Syncthing executable.
 */
import { execFile } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { promisify } from "util";
import { managedBinDir } from "./paths";

const execFileP = promisify(execFile);

/** Downloads raw bytes; implemented with Obsidian's requestUrl in the app and fetch in tests. */
export type Fetcher = (url: string, headers?: Record<string, string>) => Promise<ArrayBuffer>;

export interface BinaryInfo {
  path: string;
  version: string;
  source: "custom" | "managed" | "system";
}

/**
 * Executable file name for the platform.
 * @param platform Node platform.
 * @returns `syncthing.exe` on Windows, else `syncthing`.
 */
export function exeName(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "syncthing.exe" : "syncthing";
}

/**
 * Map Node's platform/arch to the Syncthing release asset name.
 * @param version Release tag, e.g. `v2.2.0`.
 * @param platform Node platform.
 * @param arch Node arch.
 * @returns Asset file name, e.g. `syncthing-macos-arm64-v2.2.0.zip`.
 */
export function releaseAssetName(
  version: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  const osName: Record<string, string> = { darwin: "macos", win32: "windows", linux: "linux", freebsd: "freebsd", openbsd: "openbsd" };
  const archName: Record<string, string> = { x64: "amd64", arm64: "arm64", ia32: "386", arm: "arm", riscv64: "riscv64", loong64: "loong64" };
  const o = osName[platform];
  const a = archName[arch];
  if (!o || !a) throw new Error(`No Syncthing release for platform ${platform}/${arch}`);
  const ext = platform === "darwin" || platform === "win32" ? "zip" : "tar.gz";
  return `syncthing-${o}-${a}-${version}.${ext}`;
}

/**
 * Find the expected SHA-256 for an asset in Syncthing's (clear-signed) sha256sum.txt.asc.
 * @param sumsText Content of sha256sum.txt.asc.
 * @param assetName Asset file name.
 * @returns Lowercase hex digest, or null if not listed.
 */
export function findChecksum(sumsText: string, assetName: string): string | null {
  for (const line of sumsText.split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
    if (m && m[2] === assetName) return m[1].toLowerCase();
  }
  return null;
}

/**
 * Well-known install locations of an official Syncthing binary.
 * GUI-launched Obsidian on macOS has a minimal PATH, so Homebrew and the
 * Syncthing macOS app bundle are listed explicitly.
 * @returns Candidate absolute paths (may not exist).
 */
export function systemCandidates(platform: NodeJS.Platform = process.platform): string[] {
  const exe = exeName(platform);
  const fromPath = (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean)
    .map((d) => path.join(d, exe));
  const known =
    platform === "darwin"
      ? [
          "/opt/homebrew/bin/syncthing",
          "/usr/local/bin/syncthing",
          "/Applications/Syncthing.app/Contents/Resources/syncthing/syncthing",
          path.join(os.homedir(), "Applications/Syncthing.app/Contents/Resources/syncthing/syncthing"),
        ]
      : platform === "win32"
        ? [
            path.join(process.env.LOCALAPPDATA ?? "", "Programs", "Syncthing", exe),
            path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Syncthing", exe),
          ]
        : ["/usr/bin/syncthing", "/usr/local/bin/syncthing", "/snap/bin/syncthing", path.join(os.homedir(), ".local/bin/syncthing")];
  return [...new Set([...known, ...fromPath])];
}

/**
 * Read the version string of a Syncthing binary.
 * @param binary Absolute path to the executable.
 * @returns Version such as `v2.1.7`.
 * @throws When the file is not a runnable Syncthing binary.
 */
export async function binaryVersion(binary: string): Promise<string> {
  const { stdout } = await execFileP(binary, ["--version"], { timeout: 15_000 });
  const m = stdout.match(/syncthing\s+(v\d+\.\d+\.\d+\S*)/i);
  if (!m) throw new Error(`Unexpected "--version" output from ${binary}: ${stdout.trim().slice(0, 200)}`);
  return m[1];
}

/**
 * Check that a path is an executable regular file.
 * @param p Candidate path.
 * @returns True if it can be executed.
 */
function isExecutable(p: string): boolean {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve which Syncthing binary to run: custom path, then the plugin-managed
 * download, then an official installation found on the system.
 * @param customPath User-configured path (empty for auto).
 * @param baseDir Application data dir.
 * @returns Binary info, or null if none is available (caller may download).
 */
export async function resolveBinary(customPath: string, baseDir?: string): Promise<BinaryInfo | null> {
  if (customPath.trim()) {
    const p = customPath.trim();
    if (!isExecutable(p)) throw new Error(`Configured Syncthing binary is not executable: ${p}`);
    return { path: p, version: await binaryVersion(p), source: "custom" };
  }
  const managed = path.join(managedBinDir(baseDir), exeName());
  if (isExecutable(managed)) {
    try {
      return { path: managed, version: await binaryVersion(managed), source: "managed" };
    } catch {
      // A corrupt managed binary falls through to system candidates / re-download.
    }
  }
  for (const c of systemCandidates()) {
    if (!isExecutable(c)) continue;
    try {
      return { path: c, version: await binaryVersion(c), source: "system" };
    } catch {
      // Not a working syncthing binary (e.g. a same-named script); try the next one.
    }
  }
  return null;
}

/**
 * Download the latest official Syncthing release for this platform into the
 * managed bin directory, verifying its SHA-256 against the published sums.
 * @param fetcher Byte fetcher.
 * @param baseDir Application data dir.
 * @param onProgress Progress message callback.
 * @param version Specific tag to download (defaults to latest).
 * @returns Info about the installed binary.
 */
export async function downloadBinary(
  fetcher: Fetcher,
  baseDir?: string,
  onProgress: (msg: string) => void = () => {},
  version?: string,
): Promise<BinaryInfo> {
  const ua = { "User-Agent": "obsidian-embedded-syncthing", Accept: "application/vnd.github+json" };
  let tag = version;
  if (!tag) {
    onProgress("Looking up latest Syncthing release…");
    const raw = await fetcher("https://api.github.com/repos/syncthing/syncthing/releases/latest", ua);
    tag = JSON.parse(new TextDecoder().decode(raw)).tag_name as string;
    if (!tag) throw new Error("GitHub release lookup returned no tag_name");
  }
  const asset = releaseAssetName(tag);
  const baseUrl = `https://github.com/syncthing/syncthing/releases/download/${tag}`;

  onProgress(`Downloading ${asset}…`);
  const sums = new TextDecoder().decode(await fetcher(`${baseUrl}/sha256sum.txt.asc`, ua));
  const expected = findChecksum(sums, asset);
  if (!expected) throw new Error(`Checksum for ${asset} not found in sha256sum.txt.asc`);
  const archive = Buffer.from(await fetcher(`${baseUrl}/${asset}`, ua));
  const actual = crypto.createHash("sha256").update(archive).digest("hex");
  if (actual !== expected) throw new Error(`Checksum mismatch for ${asset}: expected ${expected}, got ${actual}`);

  onProgress("Extracting…");
  const binDir = managedBinDir(baseDir);
  fs.mkdirSync(binDir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(binDir, ".extract-"));
  try {
    const archivePath = path.join(tmp, asset);
    fs.writeFileSync(archivePath, archive);
    // bsdtar (macOS, Windows 10+) extracts zip; GNU tar handles the Linux tar.gz.
    await execFileP("tar", ["-xf", archivePath, "-C", tmp], { timeout: 120_000 });
    const extracted = path.join(tmp, asset.replace(/\.(zip|tar\.gz)$/, ""), exeName());
    if (!fs.existsSync(extracted)) throw new Error(`Archive ${asset} did not contain ${exeName()}`);
    const target = path.join(binDir, exeName());
    fs.rmSync(target, { force: true });
    fs.renameSync(extracted, target);
    fs.chmodSync(target, 0o755);
    const info: BinaryInfo = { path: target, version: await binaryVersion(target), source: "managed" };
    onProgress(`Installed Syncthing ${info.version}`);
    return info;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
