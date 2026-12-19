import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Integration tests spawn real Syncthing processes and wait for sync.
    testTimeout: 120_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
