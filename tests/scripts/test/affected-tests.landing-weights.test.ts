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
