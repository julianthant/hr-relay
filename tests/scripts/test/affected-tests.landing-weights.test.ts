import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createAffectedTestsPlanner } from "../../../scripts/test/affected-tests.js";
import { fixture } from "../../support/helpers/scripts/affected-plan-world.js";

it("uses matching successful-job weights only to redistribute admitted landing files", () => {
  const known = "tests/known.integration.test.ts";
  const heavy = "tests/a.integration.test.ts";
  const light = "tests/b.integration.test.ts";
  const { root, write, commit, git } = fixture({ [known]: 300 });
  const base = commit();
  for (const file of [known, heavy, light]) write(file, "");
  const head = commit();
  const planner = createAffectedTestsPlanner(root);
  const ordinary = planner(base, head, 6);
  const twoJobs = planner(base, head, 2);
  write("scripts/test/landing-weights.json", JSON.stringify([
    { file: heavy, blob: git("rev-parse", `${head}:${heavy}`), weight: 505,
      source: "https://github.com/julianthant/hr-relay/actions/runs/52378827730/job/162014459515",
      commit: "877dbc1831330914e538239fa904c9c6e34817e3" },
    { file: light, blob: git("rev-parse", `${head}:${light}`), weight: 0.2,
      source: "https://github.com/julianthant/hr-relay/actions/runs/52378827730/job/162014459493",
      commit: "877dbc1831330914e538239fa904c9c6e34817e3" },
  ]));
  const balanced = planner(base, head, 6);
  expect(ordinary.shards).toEqual([[heavy], [light], [known]]);
  expect(balanced.shards).toEqual([[heavy], [known], [light]]);
  expect(balanced.shardCount).toBe(ordinary.shardCount);
  expect(balanced.shards.flat().sort()).toEqual(ordinary.shards.flat().sort());
  expect(balanced.pastCap).toEqual(ordinary.pastCap);
  expect(balanced.core).toBe(ordinary.core);
  expect(planner(base, head, 6)).toEqual(balanced);
  expect(planner(base, head, 2)).toEqual(twoJobs);
});

it("repairs the ordinary unknown cap by moving the lightest file to the lightest eligible job", () => {
  const known = Array.from({ length: 5 }, (_, i) => `tests/known-${i}.integration.test.ts`);
  const unknown = ["a", "b", "c", "d", "e", "z"].map(name => `tests/${name}.integration.test.ts`);
  const weights = [0.2, 900, 700, 600, 500, 800];
  const { root, write, commit, git } = fixture(Object.fromEntries(known.map(file => [file, 400])));
  const base = commit();
  for (const file of [...known, ...unknown]) write(file, "");
  const head = commit();
  const planner = createAffectedTestsPlanner(root);
  const ordinary = planner(base, head, 6);
  write("scripts/test/landing-weights.json", JSON.stringify(unknown.map((file, i) => ({
    file, blob: git("rev-parse", `${head}:${file}`), weight: weights[i],
    source: "https://github.com/julianthant/hr-relay/actions/runs/52378827730/job/162014459515",
    commit: "877dbc1831330914e538239fa904c9c6e34817e3",
  }))));
  const result = planner(base, head, 6);
  expect(result.shards).toHaveLength(6);
  expect(result.shards.flat().sort()).toEqual(ordinary.shards.flat().sort());
  expect(result.shards.map(shard => shard.filter(file => unknown.includes(file)).length)).toEqual([1, 1, 1, 1, 1, 1]);
  expect(result.shards[1]).toEqual([unknown[5]]);
  expect(result.shards[5]).toEqual([known[0], known[1], unknown[0]]);
  expect(result.pastCap).toEqual(ordinary.pastCap);
});

it("ignores changed blobs, measured files, excluded files and unrelated files", () => {
  const known = "tests/known.integration.test.ts";
  const heavy = "tests/a.integration.test.ts";
  const light = "tests/b.integration.test.ts";
  const excluded = "tests/excluded.integration.test.ts";
  const unrelated = "tests/unrelated.integration.test.ts";
  const { root, write, commit, git } = fixture({ [known]: 300 });
  write(unrelated, "");
  const base = commit();
  for (const file of [known, heavy, light, excluded]) write(file, "");
  const head = commit();
  const planner = createAffectedTestsPlanner(root, new Set([excluded]));
  const ordinary = planner(base, head, 6);
  const observation = (file: string, weight: number) => ({
    file, blob: git("rev-parse", `${head}:${file}`), weight,
    source: "https://github.com/julianthant/hr-relay/actions/runs/52378827730/job/162014459515",
    commit: "877dbc1831330914e538239fa904c9c6e34817e3",
  });
  const stale = { ...observation(light, 505), blob: git("rev-parse", `${head}:scripts/test/ci-files.ts`) };
  const ignored = [observation(known, 900), observation(excluded, 900), observation(unrelated, 900)];
  write("scripts/test/landing-weights.json", JSON.stringify([stale, ...ignored]));
  expect(planner(base, head, 6)).toEqual(ordinary);
  write("scripts/test/landing-weights.json", JSON.stringify([observation(heavy, 505), ...ignored]));
  const result = planner(base, head, 6);
  expect(result.shards).toEqual([[heavy], [light], [known]]);
  write("scripts/test/landing-weights.json", JSON.stringify([observation(light, 505), ...ignored]));
  expect(planner(base, head, 6).shards).toEqual([[light], [heavy], [known]]);
  expect(result.excluded).toEqual([excluded]);
  expect(result.pastCap).toEqual(ordinary.pastCap);
});

it.each(["json", "negative", "blob", "source", "duplicate", "extra", "path", "bound"])(
  "refuses malformed supplemental evidence without fallback: %s", kind => {
    const file = "tests/a.integration.test.ts";
    const { root, write, commit, git } = fixture();
    const base = commit();
    write(file, "");
    const head = commit();
    const row = {
      file, blob: git("rev-parse", `${head}:${file}`), weight: 0,
      source: "https://github.com/julianthant/hr-relay/actions/runs/52378827730/job/162014459515",
      commit: "877dbc1831330914e538239fa904c9c6e34817e3",
    };
    const payloads: Record<string, unknown> = {
      negative: [{ ...row, weight: -1 }], blob: [{ ...row, blob: "invalid" }],
      source: [{ ...row, source: "https://example.com/job/1" }], duplicate: [row, row],
      extra: [{ ...row, trusted: true }], path: [{ ...row, file: "tests/../a.integration.test.ts" }],
      bound: Array.from({ length: 34 }, (_, i) => ({ ...row, file: `tests/${i}.integration.test.ts` })),
    };
    write("scripts/test/landing-weights.json", kind === "json" ? "{" : JSON.stringify(payloads[kind]));
    const planner = createAffectedTestsPlanner(root);
    expect(() => planner(base, head, 6)).toThrow();
    expect(planner(base, head, 2).shards).toEqual([[file]]);
  },
);

it("keeps admission and pastCap fixed when hints would change the packing budget", () => {
  const { root, write, commit, git } = fixture({ "tests/seed.integration.test.ts": 900 });
  const files = Array.from({ length: 13 }, (_, i) => `tests/file-${String(i).padStart(2, "0")}.integration.test.ts`);
  write("src/source.ts", "export const value = 1;");
  for (const file of files) write(file, 'import "../src/source.js";');
  const base = commit();
  write("src/source.ts", "export const value = 2;");
  const head = commit();
  const planner = createAffectedTestsPlanner(root);
  const ordinary = planner(base, head, 6);
  write("scripts/test/landing-weights.json", JSON.stringify([files[0], files[12]].map(file => ({
    file, blob: git("rev-parse", `${head}:${file}`), weight: 0,
    source: "https://github.com/julianthant/hr-relay/actions/runs/52378827730/job/162014459515",
    commit: "877dbc1831330914e538239fa904c9c6e34817e3",
  }))));
  const result = planner(base, head, 6);
  expect(result.shards).not.toEqual(ordinary.shards);
  expect(result.shards.flat().sort()).toEqual(files.slice(0, 12));
  expect(result.pastCap).toEqual([files[12]]);
  expect(result.shardCount).toBe(6);
  expect(result.core).toBe(ordinary.core);
  expect(result.shards.map(shard => shard.length)).toEqual([2, 2, 2, 2, 2, 2]);
});

it("separates verified serialized sessions before competing large ordinary files", () => {
  const counts = [54, 42, 26, 25, 20, 18, 17, 13, 11];
  const journeys = counts.map(count => `tests/journey-${count}.integration.test.ts`);
  const others = Array.from({ length: 6 }, (_, i) => `tests/large-${i}.integration.test.ts`);
  const durations = [505, 438.6, 180.6, 191.8, 250, 191.1, 281.1, 100, 94.6, 1300, 1200, 1000, 900, 800, 700];
  const files = [...journeys, ...others];
  const { root, write, commit, git } = fixture(Object.fromEntries(files.map((file, i) => [file, durations[i]])));
  const base = commit();
  for (const file of files) write(file, "");
  const head = commit();
  const planner = createAffectedTestsPlanner(root);
  const ordinary = planner(base, head, 6);
  const twoJobs = planner(base, head, 2);
  write("scripts/test/landing-sessions.json", JSON.stringify(journeys.map((file, i) => ({
    file, sessions: counts[i], blob: git("rev-parse", `${head}:${file}`),
    source: "https://github.com/julianthant/hr-relay/actions/runs/52395768054/job/162072126158",
    commit: "ac39666668f06d10eb7fe471f053a554262d875f",
  }))));
  const result = planner(base, head, 6);
  const sessionGroups = result.shards.map(shard => shard.filter(file => journeys.includes(file)));
  expect(sessionGroups).toEqual([
    [journeys[0]], [journeys[1]], [journeys[6]],
    [journeys[8], journeys[4]], [journeys[7], journeys[3]], [journeys[5], journeys[2]],
  ]);
  expect(result.shards.flat().sort()).toEqual(ordinary.shards.flat().sort());
  expect(new Set(result.shards.flat()).size).toBe(files.length);
  expect(result.shardCount).toBe(6);
  expect(result.pastCap).toEqual(ordinary.pastCap);
  expect(result.core).toBe(ordinary.core);
  expect(planner(base, head, 6)).toEqual(result);
  expect(planner(base, head, 2)).toEqual(twoJobs);
});

it("keeps parked-write and identity apart when session counts would pair them in six jobs", () => {
  const parked = "tests/parked-write.integration.test.ts";
  const identity = "tests/identity.integration.test.ts";
  const hints = [
    ["library", 54, 505], ["title", 42, 438.6], ["direct", 26, 180.6], ["queue", 25, 191.8],
    ["identity", 20, 157.9], ["catalog", 18, 191.1], ["open", 17, 281.1],
  ] as const;
  const { root, write, commit, git } = fixture({ [parked]: 433.4 });
  const base = commit();
  const files = hints.map(([name]) => `tests/${name}.integration.test.ts`);
  for (const file of [...files, parked]) write(file, "");
  const head = commit();
  const evidence = (file: string) => ({
    file, blob: git("rev-parse", `${head}:${file}`),
    source: "https://github.com/julianthant/hr-relay/actions/runs/52395768054/job/162072126158",
    commit: "ac39666668f06d10eb7fe471f053a554262d875f",
  });
  write("scripts/test/landing-weights.json", JSON.stringify(files.map((file, i) => ({
    ...evidence(file), weight: hints[i][2],
  }))));
  write("scripts/test/landing-sessions.json", JSON.stringify([
    ...files.map((file, i) => ({ ...evidence(file), sessions: hints[i][1] })),
    { ...evidence(parked), sessions: 13 },
  ]));
  const result = createAffectedTestsPlanner(root)(base, head, 6);
  expect(result.shards).toEqual([
    [files[0]], [files[1]], [parked], [files[6]], [identity, files[3]], [files[5], files[2]],
  ]);
});

it("places session-backups by eligible peak, load and shard order before resuming least load", () => {
  const parked = "tests/parked-write.integration.test.ts";
  const backups = "tests/session-backups.integration.test.ts";
  const next = "tests/next.integration.test.ts";
  const capped = "tests/capped.integration.test.ts";
  const weights = [505, 300, 300, 300, 270, 250, 200, 200];
  const files = weights.map((_, i) => `tests/counted-${i}.integration.test.ts`);
  const { root, write, commit, git } = fixture({
    ...Object.fromEntries(files.map((file, i) => [file, weights[i]])),
    [parked]: 433.4, [next]: 400,
  });
  const base = commit();
  for (const file of [...files, parked, capped, backups, next]) write(file, "");
  const head = commit();
  const evidence = (file: string) => ({
    file, blob: git("rev-parse", `${head}:${file}`),
    source: "https://github.com/julianthant/hr-relay/actions/runs/52395768054/job/162072126158",
    commit: head,
  });
  write("scripts/test/landing-weights.json", JSON.stringify([
    { ...evidence(capped), weight: 280 }, { ...evidence(backups), weight: 633.1 },
  ]));
  write("scripts/test/landing-sessions.json", JSON.stringify(
    [...files, parked, capped].map(file => ({ ...evidence(file), sessions: 13 })),
  ));
  const result = createAffectedTestsPlanner(root)(base, head, 6);
  expect(result.shards).toEqual([
    [files[0]], [next, parked], [files[1], files[5]],
    [files[2], files[6], backups], [files[3], files[7]], [capped, files[4]],
  ]);
  expect(result.pastCap).toEqual([]);
});

it("accepts the approved 33 duration observations", () => {
  const known = "tests/known.integration.test.ts";
  const { root, write, commit, git } = fixture({ [known]: 300 });
  const base = commit();
  const files = Array.from({ length: 33 }, (_, i) => `tests/file-${i}.integration.test.ts`);
  for (const file of [...files, known]) write(file, "");
  const head = commit();
  const planner = createAffectedTestsPlanner(root);
  const ordinary = planner(base, head, 6);
  write("scripts/test/landing-weights.json", JSON.stringify(files.map(file => ({
    file, blob: git("rev-parse", `${head}:${file}`), weight: 191.8,
    source: "https://github.com/julianthant/hr-relay/actions/runs/52395768054/job/162072125814",
    commit: "ac39666668f06d10eb7fe471f053a554262d875f",
  }))));
  const result = planner(base, head, 6);
  expect(result.shards.flat().sort()).toEqual([...files, known].sort());
  expect(ordinary.shards[0]).not.toContain(known);
  expect(result.shards[0]).toContain(known);
});

it("keeps session observations blob-bound and selected under the ordinary unknown cap and fallback", () => {
  const { root, write, commit, git } = fixture({ "tests/seed.integration.test.ts": 900 });
  const files = Array.from({ length: 13 }, (_, i) => `tests/file-${String(i).padStart(2, "0")}.integration.test.ts`);
  const excluded = "tests/excluded.integration.test.ts";
  const unrelated = "tests/unrelated.integration.test.ts";
  write(unrelated, "");
  write("src/source.ts", "export const value = 1;");
  for (const file of [...files, excluded]) write(file, 'import "../src/source.js";');
  const base = commit();
  write("src/source.ts", "export const value = 2;");
  const head = commit();
  const planner = createAffectedTestsPlanner(root, new Set([excluded]));
  const ordinary = planner(base, head, 6);
  const row = (file: string, sessions: number) => ({
    file, sessions, blob: git("rev-parse", `${head}:${file}`),
    source: "https://github.com/julianthant/hr-relay/actions/runs/52395768054/job/162072126158",
    commit: "ac39666668f06d10eb7fe471f053a554262d875f",
  });
  const ignored = [row(files[12], 54), row(excluded, 54), row(unrelated, 54)];
  write("scripts/test/landing-sessions.json", JSON.stringify([
    { ...row(files[11], 54), blob: git("rev-parse", `${head}:scripts/test/ci-files.ts`) }, ...ignored,
  ]));
  expect(planner(base, head, 6)).toEqual(ordinary);
  write("scripts/test/landing-sessions.json", JSON.stringify([row(files[11], 54), row(files[10], 42), ...ignored]));
  const result = planner(base, head, 6);
  expect(result.shards).not.toEqual(ordinary.shards);
  expect(result.shards[0]).toContain(files[11]);
  expect(result.shards[1]).toContain(files[10]);
  expect(result.shards.flat().sort()).toEqual(files.slice(0, 12));
  expect(new Set(result.shards.flat()).size).toBe(12);
  expect(result.shards.map(shard => shard.length)).toEqual([2, 2, 2, 2, 2, 2]);
  expect(result.pastCap).toEqual([files[12]]);
  expect(result.excluded).toEqual([excluded]);
  expect(result.core).toBe(ordinary.core);
  expect(result.shardCount).toBe(ordinary.shardCount);
});

it.each(["missing", "json", "zero", "negative", "fraction", "blob", "source", "commit", "duplicate", "extra", "path", "bound"])(
  "refuses invalid session observations without fallback: %s", kind => {
    const file = "tests/a.integration.test.ts";
    const { root, write, commit, git } = fixture();
    const base = commit();
    write(file, "");
    const head = commit();
    const row = {
      file, blob: git("rev-parse", `${head}:${file}`), sessions: 1,
      source: "https://github.com/julianthant/hr-relay/actions/runs/52395768054/job/162072126158",
      commit: "ac39666668f06d10eb7fe471f053a554262d875f",
    };
    const payloads: Record<string, unknown> = {
      zero: [{ ...row, sessions: 0 }], negative: [{ ...row, sessions: -1 }], fraction: [{ ...row, sessions: 1.5 }],
      blob: [{ ...row, blob: "invalid" }], source: [{ ...row, source: "https://example.com/job/1" }],
      commit: [{ ...row, commit: "invalid" }], duplicate: [row, row], extra: [{ ...row, weight: 505 }],
      path: [{ ...row, file: "tests/../a.integration.test.ts" }],
      bound: Array.from({ length: 32 }, (_, i) => ({ ...row, file: `tests/${i}.integration.test.ts` })),
    };
    if (kind === "missing") unlinkSync(join(root, "scripts/test/landing-sessions.json"));
    else write("scripts/test/landing-sessions.json", kind === "json" ? "{" : JSON.stringify(payloads[kind]));
    const planner = createAffectedTestsPlanner(root);
    expect(() => planner(base, head, 6)).toThrow();
    expect(planner(base, head, 2).shards).toEqual([[file]]);
  },
);
