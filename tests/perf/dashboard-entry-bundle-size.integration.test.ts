import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, vi } from "vitest";
import { build } from "vite";
import { dashboardConfig } from "../../vite.dashboard.config.js";

const ENTRY_JS_LIMIT_BYTES = 2_710_000;

type Manifest = Record<string, { file: string; imports?: string[] }>;

describe("dashboard entry bundle", () => {
  it("stays within the entry size limit", { timeout: 120_000 }, async () => {
    const outDir = await mkdtemp(join(tmpdir(), "dashboard-size-"));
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
      const assets = join(outDir, "assets");
      let leafConsumers = 0;
      for (const file of await readdir(assets)) {
        if (!file.endsWith(".js") || file.includes("worker")) continue;
        const script = await readFile(join(assets, file), "utf8");
        leafConsumers += script.split("leaf composition").length - 1;
      }
      assert.ok(leafConsumers <= 1, `dashboard scripts repeat the settings leaf consumer ${leafConsumers} times`);
    } finally {
      vi.unstubAllEnvs();
      await rm(outDir, { recursive: true, force: true });
    }
  });
});
