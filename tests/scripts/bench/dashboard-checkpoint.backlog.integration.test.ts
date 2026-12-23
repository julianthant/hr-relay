import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { z } from "zod";
import { SEEDED_STORE_PREFIX } from "../../../scripts/bench/seeded-store-binding.js";
import { nativeStatePath } from "../../../scripts/bench/seeded-store.js";
import { checkpoint, withOwnedTemp } from "../../support/helpers/scripts/dashboard-checkpoint.js";

const BacklogSchema = z.strictObject({ unfinished: z.number(), notices: z.number() });

function copiedBacklog(root: string) {
  const [store, ...others] = readdirSync(root).filter(name => name.startsWith(SEEDED_STORE_PREFIX));
  if (store === undefined || others.length > 0) throw new Error("checkpoint-test-store-not-unique");
  const source = nativeStatePath(join(root, store)), copy = join(root, "stopped-state.db");
  for (const suffix of ["", "-wal"]) if (existsSync(`${source}${suffix}`)) copyFileSync(`${source}${suffix}`, `${copy}${suffix}`);
  const database = new DatabaseSync(copy);
  try {
    return BacklogSchema.parse({ ...database.prepare(`SELECT count(*) AS unfinished,
      (SELECT count(DISTINCT run_id) FROM notifications WHERE run_id IN (SELECT id FROM runs WHERE state IS NOT 'terminal')) AS notices
      FROM runs WHERE state IS NOT 'terminal'`).get() });
  } finally { database.close(); }
}

it("quits every launch of the seeded bundle with a full backlog of unfinished runs", () => withOwnedTemp(async root => {
  const output = mkdtempSync(join(realpathSync(tmpdir()), "relay-checkpoint-test-"));
  let stderr = "", backlog: z.infer<typeof BacklogSchema> | undefined;
  const readBacklog = (chunk: unknown) => {
    stderr += String(chunk);
    if (stderr.includes("Checkpoint launch finished: relaunch,")) backlog ??= copiedBacklog(root);
  };
  try {
    const { stdout } = await checkpoint(root, ["--runs", "1", "--seed-runs", "200", "--seed-paused", "2", "--seed-mix", "unfinished", "--output", output], undefined, readBacklog);
    expect(stdout).toMatch(/^Dashboard checkpoint on [0-9a-f]{40}, seeded store, 200 runs, 2 paused, unfinished mix, backend bundle,/mu);
    const report = z.object({ dataMode: z.string(), launches: z.array(z.object({ kind: z.string() })) })
      .parse(JSON.parse(readFileSync(join(output, "report.json"), "utf8")));
    expect(report.dataMode).toBe("seeded store, 200 runs, 2 paused, unfinished mix");
    expect(report.launches.map(launch => launch.kind)).toEqual(["first-use", "timed", "relaunch", "profiled"]);
    const { unfinished, notices } = BacklogSchema.parse(backlog);
    expect(unfinished).toBeGreaterThanOrEqual(198);
    expect(notices).toBeGreaterThanOrEqual(198);
  } finally { rmSync(output, { recursive: true, force: true }); }
}), 480_000);
