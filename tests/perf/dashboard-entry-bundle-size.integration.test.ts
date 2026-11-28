import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, vi } from "vitest";
import { build } from "vite";
import { dashboardConfig } from "../../vite.dashboard.config.js";

/** Entry JS today is 2,398,923 bytes; the limit is that plus 10%. */
const ENTRY_JS_LIMIT_BYTES = 2_640_000;

type Manifest = Record<string, { file: string; imports?: string[] }>;

describe("dashboard entry bundle", () => {
  it("stays within the entry size limit", { timeout: 120_000 }, async () => {
    const outDir = await mkdtemp(join(tmpdir(), "dashboard-size-"));
    // Vitest sets NODE_ENV=test, which would bundle React's development build.
    vi.stubEnv("NODE_ENV", "production");
    try {
      await build({ ...dashboardConfig(outDir), logLevel: "silent", mode: "production" });
      const manifest = JSON.parse(await readFile(join(outDir, ".vite/manifest.json"), "utf8")) as Manifest;
      const seen = new Set<string>();
      const visit = (key: string): void => {
        if (seen.has(key)) return;
        seen.add(key);
        for (const next of manifest[key]?.imports ?? []) visit(next);
      };
      visit("index.html");
      let bytes = 0;
      for (const key of seen) {
        const entry = manifest[key];
        assert.ok(entry, `manifest has no ${key}`);
        bytes += (await readFile(join(outDir, entry.file))).length;
      }
      assert.ok(bytes <= ENTRY_JS_LIMIT_BYTES, `entry JS is ${bytes} bytes, over ${ENTRY_JS_LIMIT_BYTES}`);
    } finally {
      vi.unstubAllEnvs();
      await rm(outDir, { recursive: true, force: true });
    }
  });
});
