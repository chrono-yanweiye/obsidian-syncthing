#!/usr/bin/env node
/**
 * Copy the built plugin into a vault: `npm run install-plugin -- /path/to/vault`.
 * Builds first if main.js is missing. Does not enable the plugin; enable it in
 * Settings → Community plugins (or `obsidian plugin:enable id=embedded-syncthing`).
 */
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const vault = process.argv[2];
if (!vault) {
  console.error("Usage: npm run install-plugin -- <vault-path>");
  process.exit(1);
}
const configDir = path.join(vault, ".obsidian");
if (!fs.existsSync(configDir)) {
  console.error(`${vault} does not look like an Obsidian vault (no .obsidian folder)`);
  process.exit(1);
}
if (!fs.existsSync(path.join(root, "main.js"))) execSync("npm run build", { cwd: root, stdio: "inherit" });

const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
const dest = path.join(configDir, "plugins", manifest.id);
fs.mkdirSync(dest, { recursive: true });
for (const f of ["main.js", "manifest.json", "styles.css"]) {
  fs.copyFileSync(path.join(root, f), path.join(dest, f));
}
console.log(`Installed ${manifest.name} ${manifest.version} into ${dest}`);
