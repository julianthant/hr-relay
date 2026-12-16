import { expect, it } from "vitest";
import { speedOptions } from "../../../scripts/bench/speed-profile-report.js";
import { measureSpeed } from "../../../scripts/bench/speed-profile-run.js";

it("collects selected startup, screen, memory, stall and quit evidence on a disposable seeded store", async () => {
  const options = speedOptions(["--seeded", "--seed-runs", "200", "--seed-paused", "2",
    "--only", "backend-ready", "--only", "first-read", "--only", "rss-ready", "--only", "backend-stall", "--only", "quit",
    "--only", "restart", "--only", "day-snapshot", "--only", "entry-evaluation", "--only", "log-delivery",
    "--only", "settings-build", "--only", "upgrade-admission"]);
  const { rows } = await measureSpeed(options, AbortSignal.timeout(180_000), 1).catch((error: unknown) => {
    if (error instanceof Error && error.message.includes("bench-browser-closure-unproved")) {
      process.stderr.write("Error: seeded speed profile bench-browser-closure-unproved\n");
    }
    throw error;
  });
  for (const metric of ["quit", "restart"]) expect(rows.find(row => row.metric === metric)?.observed).toBeGreaterThanOrEqual(0);
  expect(rows.filter(row => row.metric === "first-read")).toHaveLength(5);
  expect(rows.filter(row => !["upgrade-admission", "settings-build"].includes(row.metric)).map(row => row.samples)).toEqual(Array<number>(13).fill(1));
  expect(rows.find(row => row.metric === "settings-build")?.samples).toBe(20);
  expect(rows.find(row => row.metric === "upgrade-admission")?.verdict).toBe("unmeasured (no pending upgrade)");
  expect(new Set(rows.map(row => row.metric))).toEqual(new Set(options.metrics));
}, 200_000);
