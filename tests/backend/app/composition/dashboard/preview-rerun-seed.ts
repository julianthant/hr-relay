import { fileURLToPath } from "node:url";
import { everydayHistory } from "../../../../../scripts/seeds/everyday.js";
import { seedPreview } from "../../../../../scripts/seeds/scenarios.js";
import { isDirectExecution } from "../../../../../scripts/test/scope-files.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { systemClock } from "../../../../../src/rules/time/clock.js";

function historyWithoutRecordedBrowserMode(now: Date, profileId: string): ReturnType<typeof everydayHistory> {
  const seed = everydayHistory(now, profileId);
  const today = searchPartitionDay(now);
  return { fromDay: seed.fromDay, build(existing) {
    const plan = seed.build(existing);
    const runs = plan.runs.map(row => {
      const { run } = row;
      if (run.envelope.workflow !== "person-lookup" || run.lifecycle.state !== "terminal" || run.lifecycle.outcome !== "cancelled"
        || searchPartitionDay(new Date(run.envelope.enqueuedAt)) === today) return row;
      const { browserMode: _recorded, ...envelope } = run.envelope;
      return { ...row, run: { ...run, envelope } };
    });
    return { ...plan, runs };
  } };
}

export const previewRerunSeedPath = fileURLToPath(import.meta.url);

if (isDirectExecution(import.meta.url)) {
  const [scenario, directory] = process.argv.slice(2);
  if (scenario !== "everyday" || directory === undefined) throw new Error("historical rerun fixture requires an everyday preview directory");
  await seedPreview({ scenario, directory, now: systemClock.now() }, { history: historyWithoutRecordedBrowserMode });
}
