// Bundles the plugin into a single CommonJS main.js as Obsidian expects.
import esbuild from "esbuild";
import process from "node:process";
import { builtinModules } from "node:module";

const production = process.argv[2] === "production";

const context = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  // Obsidian provides these at runtime; Node builtins come from Electron.
  external: [
    "obsidian",
    "electron",
    "@codemirror/*",
    "@lezer/*",
    ...builtinModules,
    ...builtinModules.map((m) => `node:${m}`),
  ],
  format: "cjs",
  platform: "node",
  target: "es2022",
  logLevel: "info",
  sourcemap: production ? false : "inline",
  treeShaking: true,
  outfile: "main.js",
  minify: production,
});

// Headless runner for servers without the Obsidian GUI (same sync core).
const headless = await esbuild.context({
  entryPoints: ["src/headless.ts"],
  bundle: true,
  external: [...builtinModules, ...builtinModules.map((m) => `node:${m}`)],
  format: "cjs",
  platform: "node",
  target: "node18",
  banner: { js: "#!/usr/bin/env node" },
  logLevel: "info",
  outfile: "dist/headless.cjs",
});

if (production) {
  await Promise.all([context.rebuild(), headless.rebuild()]);
  await Promise.all([context.dispose(), headless.dispose()]);
} else {
  await Promise.all([context.watch(), headless.watch()]);
}
