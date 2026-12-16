import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchBenchBackend } from "../../../../scripts/bench/profile-launch.js";
import { withSeededStore } from "../../../../scripts/bench/seeded-store.js";
import { SeededStoreSizeSchema } from "../../../../scripts/bench/seeded-store-options.js";

it("drains the dashboard log writer on the first shutdown of a fresh 913-run store", async () => {
  const size = SeededStoreSizeSchema.parse({ runs: 913, pausedRuns: 20, mix: "unfinished" });
  await withSeededStore(size, async workspace => {
    const entry = fileURLToPath(new URL("../../../support/fixtures/log-writer-seeded/fresh-store.ts", import.meta.url));
    const { child } = launchBenchBackend({ entry, args: [workspace], workspace, profile: "development", seeded: true });
    const timer = setTimeout(() => child.kill("SIGKILL"), 170_000);
    try {
      expect(await once(child, "close")).toEqual([0, null]);
    } finally {
      clearTimeout(timer);
    }
  });
}, 180_000);
