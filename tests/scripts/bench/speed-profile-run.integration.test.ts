import { expect, it } from "vitest";
import { speedOptions } from "../../../scripts/bench/speed-profile-report.js";
import { measureSpeed } from "../../../scripts/bench/speed-profile-run.js";

it("collects selected startup, screen, memory, stall and quit evidence on a disposable seeded store", async () => {
  const options = speedOptions(["--seeded", "--seed-runs", "200", "--seed-paused", "2",
    "--only", "backend-ready", "--only", "first-read", "--only", "rss-ready", "--only", "backend-stall", "--only", "quit", "--only", "upgrade-admission"]);
  const { rows } = await measureSpeed(options, AbortSignal.timeout(180_000), 1);
  expect(rows.filter(row => row.metric === "first-read")).toHaveLength(5);
  expect(rows.filter(row => row.metric !== "upgrade-admission").map(row => row.samples)).toEqual(Array<number>(9).fill(1));
  expect(rows.find(row => row.metric === "upgrade-admission")?.verdict).toBe("unmeasured (no pending upgrade)");
  expect(new Set(rows.map(row => row.metric))).toEqual(new Set(options.metrics));
}, 200_000);
