/**
 * Opt-in network test: RUN_DOWNLOAD_TEST=1 npm run test:integration
 * Downloads the latest official release, verifies its SHA-256 and runs it.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { downloadBinary, Fetcher, resolveBinary } from "../../src/syncthing/binary";

const fetcher: Fetcher = async (url, headers) => {
  const r = await fetch(url, { headers, redirect: "follow" });
  if (!r.ok) throw new Error(`GET ${url} -> ${r.status}`);
  return r.arrayBuffer();
};

describe.runIf(process.env.RUN_DOWNLOAD_TEST === "1")("binary download", () => {
  it("downloads, verifies and installs the official release", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "est-dl-"));
    try {
      const progress: string[] = [];
      const info = await downloadBinary(fetcher, base, (m) => progress.push(m));
      expect(info.source).toBe("managed");
      expect(info.version).toMatch(/^v\d+\.\d+\.\d+/);
      expect(progress.some((p) => p.startsWith("Installed"))).toBe(true);
      // The managed binary is now preferred by the resolver.
      const resolved = await resolveBinary("", base);
      expect(resolved?.path).toBe(info.path);
      expect(resolved?.source).toBe("managed");
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("rejects a tampered download", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "est-dl-"));
    try {
      const tampering: Fetcher = async (url, h) => {
        const buf = await fetcher(url, h);
        if (/\.(zip|tar\.gz)$/.test(url)) new Uint8Array(buf)[100] ^= 0xff;
        return buf;
      };
      await expect(downloadBinary(tampering, base)).rejects.toThrow(/Checksum mismatch/);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
