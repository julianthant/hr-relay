import { describe, expect, it } from "vitest";
import { fileBugs, retryDelaySeconds } from "../../../scripts/test/ci-plan.js";

describe("filing past-cap Bugs", () => {
  const bugs = ["a", "b", "c", "d"].map(letter => ({ title: `ci / past-cap: tests/${letter}.integration.test.ts`, body: letter }));
  const summary = { title: "ci / past-cap: summary", intro: "Bug creation was rejected." };
  const run = async (statuses: Record<string, number[]>) => {
    const calls: string[] = [];
    const sleeps: number[] = [];
    const created: { title: string; body: string }[] = [];
    const outcome = await fileBugs({
      bugs, summary,
      create: async bug => {
        calls.push(bug.body);
        const status = statuses[bug.title === summary.title ? "summary" : bug.body]?.shift() ?? 201;
        if (status === 201) created.push(bug);
        return { status, retryAfterSeconds: status === 403 ? 2 : undefined };
      },
      sleep: async ms => { sleeps.push(ms); },
    });
    return { calls, sleeps, created, outcome };
  };

  it("waits out a rate-limited request, retries it and files the rest", async () => {
    const { calls, sleeps, outcome } = await run({ b: [403] });
    expect(calls).toEqual(["a", "b", "b", "c", "d"]);
    expect(sleeps).toEqual([1000, 2000, 1000, 1000]);
    expect(outcome).toEqual({ filed: bugs.map(bug => bug.title), summarized: [], unfiled: [] });
  });

  it("files one summary naming the rejected file and every file still waiting", async () => {
    const { created, outcome } = await run({ b: [403, 429, 403, 403] });
    expect(outcome.filed).toEqual([bugs[0]?.title]);
    expect(outcome.summarized).toEqual(bugs.slice(1).map(bug => bug.title));
    expect(created.map(bug => bug.title)).toEqual([bugs[0]?.title, summary.title]);
    expect(created[1]?.body).toBe(["Bug creation was rejected.", "", "- tests/b.integration.test.ts", "- tests/c.integration.test.ts", "- tests/d.integration.test.ts"].join("\n"));
  });

  it("reports the outstanding files as unfiled when the summary is rejected too", async () => {
    const { outcome } = await run({ a: [422], summary: [422] });
    expect(outcome).toEqual({ filed: [], summarized: [], unfiled: bugs.map(bug => bug.title) });
  });

  it.each<{ headers: Record<string, string>; delay: number | undefined }>([
    { headers: { "retry-after": "7", "x-ratelimit-remaining": "9", "x-ratelimit-reset": "2800" }, delay: 7 },
    { headers: { "x-ratelimit-remaining": "5", "x-ratelimit-reset": "2800" }, delay: undefined },
    { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1030" }, delay: 30 },
    { headers: {}, delay: undefined },
  ])("reads the wait from $headers", ({ headers, delay }) => {
    expect(retryDelaySeconds(headers, 1000)).toBe(delay);
  });

  it("reports every outstanding file without a summary request while a cooldown outlasts the job budget", async () => {
    const sleeps: number[] = [];
    const calls: string[] = [];
    const outcome = await fileBugs({
      bugs, summary,
      create: async bug => {
        calls.push(bug.title);
        return bug.body === "a" ? { status: 201 } : { status: 403, retryAfterSeconds: 1800 };
      },
      sleep: async ms => { sleeps.push(ms); },
    });
    expect(Math.max(...sleeps)).toBe(1000);
    expect(calls).toEqual([bugs[0]?.title, bugs[1]?.title]);
    expect(outcome).toEqual({ filed: [bugs[0]?.title], summarized: [], unfiled: bugs.slice(1).map(bug => bug.title) });
  });

  it("waits out the cooldown that stopped the individual Bugs before it files the summary", async () => {
    const sleeps: number[] = [];
    const created: { title: string; body: string }[] = [];
    let rejected = 0;
    const outcome = await fileBugs({
      bugs, summary,
      create: async bug => {
        if (bug.body === "b" && rejected < 4) {
          rejected++;
          return { status: 403, retryAfterSeconds: 100 };
        }
        created.push(bug);
        return { status: 201 };
      },
      sleep: async ms => { sleeps.push(ms); },
    });
    expect(sleeps.filter(ms => ms === 100_000)).toHaveLength(4);
    expect(created.map(bug => bug.title)).toEqual([bugs[0]?.title, summary.title]);
    expect(created[1]?.body).toContain("- tests/b.integration.test.ts\n- tests/c.integration.test.ts\n- tests/d.integration.test.ts");
    expect(outcome).toEqual({ filed: [bugs[0]?.title], summarized: bugs.slice(1).map(bug => bug.title), unfiled: [] });
  });
});
