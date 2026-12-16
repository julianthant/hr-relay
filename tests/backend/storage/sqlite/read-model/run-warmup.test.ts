import { expect, it, vi } from "vitest";
import type { ModelFrame, NotificationKey } from "../../../../../src/backend/storage/sqlite/read-model/model-protocol.js";
import { createModelReplica } from "../../../../../src/backend/storage/sqlite/read-model/model-replica.js";
import { createReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { scheduleWarmup, WARMUP_QUIET_MS, type WarmupStage } from "../../../../../src/backend/storage/sqlite/read-model/run-warmup.js";
import { runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { runViewSource } from "../../../../support/helpers/backend/run-view-source.js";

const endedAt = "2026-12-07T10:13:37.000Z";
const ended = (seed: number) => runRecordOf({ seed, lifecycle: { state: "terminal", outcome: "cancelled", endedAt } });

function modelWorld(runs: ReturnType<typeof runRecordOf>[], options: { large?: readonly string[]; empty?: readonly string[]; fails?: boolean } = {}) {
  const { database, entries, readTable } = runViewSource(runs);
  const work: string[] = [], frames: ModelFrame[] = [], inspected: string[] = [];
  const host = createReadModel(message => replica.request(message));
  const replica = createModelReplica({ database, history: database, emit: frame => {
    frames.push(frame);
    host.publish(frame);
  }, notifications: { update: () => true, render(_entities, _native, _history, { key }) {
    work.push(key);
    return [];
  } }, runView: {
    highWaterMark: () => 0,
    warm: { suits({ run }) {
      inspected.push(run.envelope.runId);
      return run.lifecycle.state === "terminal";
    }, log(id) {
      work.push(`log:${id}`);
      if (options.empty?.includes(id) === true) return "empty";
      return options.large?.includes(id) === true ? "long" : "short";
    } },
    render({ id, panel, entity }) {
      readTable("runs");
      work.push(`${panel ? "panel" : "detail"}:${id}`);
      if (options.fails === true) throw new Error("fixture-render-failed");
      return { id, version: entity?.run.version };
    },
  } });
  const settle = () => {
    for (let index = 0; index < 10; index++) if (!replica.step()) return;
    throw new Error("fixture model did not settle");
  };
  const commit = (id: string) => entries.push({ seq: entries.length + 1, table: "runs", op: "update", keys: [`run:${id}`], rowKey: ["fixture"] });
  const breakLog = () => entries.push({ seq: entries.length + 2, table: "runs", op: "update", keys: [], rowKey: ["fixture"] });
  return { runs, work, frames, inspected, replica, model: host.readModel, settle, commit, breakLog };
}

function warmAll(warm: () => WarmupStage) {
  const stages: WarmupStage[] = [];
  for (let index = 0; index < 20; index++) {
    const stage = warm();
    stages.push(stage);
    if (stage !== "next") return stages;
  }
  throw new Error("fixture warmup did not end");
}

it("renders one small finished run in separate stages and publishes nothing", () => {
  const runs = [runRecordOf({ seed: 41 }), ended(42), ended(43)];
  const { work, frames, replica, model, settle } = modelWorld(runs);
  const [, small] = runs, id = small?.envelope.runId ?? "";
  expect(replica.warm()).toBe("later");
  settle();
  work.length = 0;
  const published = frames.length, position = model.position();
  expect(warmAll(replica.warm)).toEqual(["next", "next", "done"]);
  expect(work).toEqual([`log:${id}`, `detail:${id}`, `panel:${id}`]);
  expect(frames).toHaveLength(published);
  expect(model.position()).toEqual(position);
  expect(model.body(`run-panel:${id}`)).toBeUndefined();
  expect(replica.step()).toBe(false);
  expect(frames).toHaveLength(published);
});

it("serves the current row to the first open after a warmup and after a later commit", async () => {
  const runs = [ended(42)];
  const { replica, model, settle, commit, work } = modelWorld(runs);
  const id = runs[0]?.envelope.runId ?? "";
  settle();
  warmAll(replica.warm);
  runs[0] = runRecordOf({ seed: 42, version: 7, lifecycle: { state: "terminal", outcome: "cancelled", endedAt } });
  commit(id);
  settle();
  work.length = 0;
  const opened = model.open(`run-panel:${id}`, AbortSignal.timeout(5_000));
  settle();
  expect(JSON.parse(await opened)).toEqual({ id, version: 7 });
  expect(work).toEqual([`panel:${id}`]);
  expect(model.body(`run-panel:${id}`)?.seq).toBe(1);
});

it("gives up after three runs with long logs instead of scanning the store", () => {
  const runs = [41, 42, 43, 44, 45].map(ended);
  const { work, replica, settle } = modelWorld(runs, { large: runs.map(({ envelope }) => envelope.runId) });
  settle();
  work.length = 0;
  expect(warmAll(replica.warm)).toEqual(["next", "next", "next", "done"]);
  expect(work).toEqual(runs.slice(0, 3).map(({ envelope }) => `log:${envelope.runId}`));
});

it("skips runs without log events and renders the first one that has a short log", () => {
  const empty = Array.from({ length: 30 }, (_, index) => ended(500 + index)), short = ended(42), id = short.envelope.runId;
  const { work, replica, settle, inspected } = modelWorld([...empty, short], { empty: empty.map(({ envelope }) => envelope.runId) });
  settle();
  work.length = 0;
  for (const { envelope } of empty) {
    expect(replica.warm()).toBe("next");
    expect(work.splice(0)).toEqual([`log:${envelope.runId}`]);
  }
  expect(warmAll(replica.warm)).toEqual(["next", "next", "done"]);
  expect(work).toEqual([`log:${id}`, `detail:${id}`, `panel:${id}`]);
  expect(inspected).toHaveLength(31);
});

it("stops after 200 runs when every finished run has an empty log", () => {
  const runs = Array.from({ length: 240 }, (_, index) => ended(500 + index)), ids = runs.map(({ envelope }) => envelope.runId);
  const { work, replica, settle, inspected } = modelWorld(runs, { empty: ids });
  settle();
  work.length = 0;
  const stages: WarmupStage[] = [];
  for (let index = 0; index < 250 && stages.at(-1) !== "done"; index++) stages.push(replica.warm());
  expect(stages.at(-1)).toBe("done");
  expect(inspected).toEqual(ids.slice(0, 200));
  expect(work).toEqual(ids.slice(0, 200).map(id => `log:${id}`));
});

it("counts only long logs toward the three it gives up after", () => {
  const runs = [41, 42, 43, 44, 45, 46, 47].map(ended), ids = runs.map(({ envelope }) => envelope.runId);
  const { work, replica, settle } = modelWorld(runs, { empty: ids.filter((_, index) => index % 2 === 1), large: ids.filter((_, index) => index % 2 === 0) });
  settle();
  work.length = 0;
  expect(warmAll(replica.warm).at(-1)).toBe("done");
  expect(work).toEqual(ids.slice(0, 5).map(id => `log:${id}`));
});

it("leaves pending model work first and skips the warmup once a run view was served", async () => {
  const { work, replica, model, settle, runs } = modelWorld([ended(42)]);
  const id = runs[0]?.envelope.runId ?? "";
  settle();
  work.length = 0;
  const signal = AbortSignal.timeout(5_000);
  const list = model.open("notification-list", signal), opened = model.open(`run-detail:${id}`, signal);
  expect(replica.warm()).toBe("later");
  expect(work).toEqual([]);
  settle();
  await Promise.all([list, opened]);
  expect(work).toEqual([`detail:${id}`, "notification-list"]);
  expect(replica.warm()).toBe("done");
});

it("stops after a failed warmup render without publishing or rebuilding", () => {
  const { replica, model, settle, frames } = modelWorld([ended(42)], { fails: true });
  settle();
  const published = frames.length;
  expect(warmAll(replica.warm)).toEqual(["next", "done"]);
  expect(frames).toHaveLength(published);
  expect(model.position().state).toBe("live");
});

const queued = (count: number) => Array.from({ length: count }, (_, index) => runRecordOf({ seed: 1_000 + index }));

it("inspects at most 25 runs a stage and 200 in all when no run qualifies", () => {
  const runs = queued(240);
  const { replica, settle, inspected, work } = modelWorld(runs);
  settle();
  work.length = 0;
  const perStage: number[] = [], stages: WarmupStage[] = [];
  for (let index = 0; index < 8; index++) {
    const before = inspected.length;
    stages.push(replica.warm());
    perStage.push(inspected.length - before);
  }
  expect(perStage).toEqual(Array.from({ length: 8 }, () => 25));
  expect(stages).toEqual([...Array.from({ length: 7 }, () => "next"), "done"]);
  expect(inspected).toEqual(runs.slice(0, 200).map(({ envelope }) => envelope.runId));
  expect(replica.warm()).toBe("done");
  expect(inspected).toHaveLength(200);
  expect(work).toEqual([]);
});

it("does not search past 200 runs when the last one inspected has a long log", () => {
  const long = ended(42), runs = [...queued(199), long, ended(43)];
  const { replica, settle, inspected, work } = modelWorld(runs, { large: [long.envelope.runId] });
  settle();
  work.length = 0;
  expect(warmAll(replica.warm).at(-1)).toBe("done");
  expect(inspected).toHaveLength(200);
  expect(work).toEqual([`log:${long.envelope.runId}`]);
});

it("continues a sparse search where it stopped and serves pending work between its stages", async () => {
  const runs = [...queued(60), ended(42)];
  const id = runs.at(-1)?.envelope.runId ?? "";
  const { replica, model, settle, inspected, work } = modelWorld(runs);
  settle();
  work.length = 0;
  expect(replica.warm()).toBe("next");
  expect(inspected).toHaveLength(25);
  const list = model.open("notification-list", AbortSignal.timeout(5_000));
  expect(replica.warm()).toBe("later");
  expect(inspected).toHaveLength(25);
  settle();
  await list;
  expect(work).toEqual(["notification-list"]);
  expect(warmAll(replica.warm)).toEqual(["next", "next", "next", "done"]);
  expect(work).toEqual(["notification-list", `log:${id}`, `detail:${id}`, `panel:${id}`]);
  expect(inspected).toEqual(runs.map(({ envelope }) => envelope.runId));
});

it("ends a search that began before the model rebuilt", () => {
  const { replica, model, settle, inspected, breakLog } = modelWorld(queued(60));
  settle();
  expect(replica.warm()).toBe("next");
  breakLog();
  settle();
  expect(model.position()).toMatchObject({ state: "live", generation: 2 });
  expect(replica.warm()).toBe("done");
  expect(inspected).toHaveLength(25);
});

function scheduled(stages: WarmupStage[] = ["next", "next", "done"]) {
  const timers: { ms: number; run: () => void }[] = [];
  const stage = vi.fn(() => stages.shift() ?? "done");
  const warmup = scheduleWarmup({ stage, after(ms, run) {
    const timer = { ms, run };
    timers.push(timer);
    return () => { timers.splice(timers.indexOf(timer), 1); };
  } });
  const work = (...requests: Parameters<typeof warmup.requested>[0][]) => {
    for (const request of requests) warmup.requested(request);
    warmup.pause();
  };
  const fire = () => { timers.shift()?.run(); };
  const started = () => {
    work({ kind: "model-open", request: 1, key: "notifications" }, { kind: "model-release", request: 2, key: "notifications" });
    warmup.idle();
  };
  return { warmup, timers, stage, work, fire, started, waits: () => timers.map(({ ms }) => ms) };
}

const publication = (id: string): NotificationKey => `notification-publication:${id}`;

it("waits for the startup notification read and then for a quiet lane", () => {
  const { warmup, stage, work, fire, waits, started } = scheduled();
  warmup.idle();
  work({ kind: "model-tick", request: 1 });
  warmup.idle();
  work({ kind: "model-open", request: 2, key: "notifications" });
  warmup.idle();
  expect(waits()).toEqual([]);
  started();
  warmup.idle();
  expect(waits()).toEqual([WARMUP_QUIET_MS]);
  expect(stage).not.toHaveBeenCalled();
  fire();
  expect(stage).toHaveBeenCalledTimes(1);
  expect(waits()).toEqual([0]);
});

it("never runs a stage between startup notifications and lets one arriving between stages go first", () => {
  const { warmup, stage, work, fire, waits, started } = scheduled();
  started();
  for (const id of ["first", "second", "third"]) {
    work({ kind: "model-open", request: 3, key: publication(id) });
    expect(waits()).toEqual([]);
    warmup.idle();
    expect(waits()).toEqual([WARMUP_QUIET_MS]);
  }
  expect(stage).not.toHaveBeenCalled();
  fire();
  expect(waits()).toEqual([0]);
  work({ kind: "model-open", request: 4, key: publication("late") });
  expect(waits()).toEqual([]);
  expect(stage).toHaveBeenCalledTimes(1);
  warmup.idle();
  expect(waits()).toEqual([WARMUP_QUIET_MS]);
});

it.each(["run-detail:first", "run-panel:first"] as const)("cancels the warmup for good when %s is opened", key => {
  const { warmup, stage, work, fire, waits, started } = scheduled();
  started();
  fire();
  work({ kind: "model-open", request: 3, key });
  warmup.idle();
  work({ kind: "model-release", request: 4, key: "notifications" });
  warmup.idle();
  expect(waits()).toEqual([]);
  expect(stage).toHaveBeenCalledTimes(1);
});

it("cancels the waiting stage when the lane closes", () => {
  const { warmup, stage, waits, started } = scheduled();
  started();
  warmup.stop();
  expect(waits()).toEqual([]);
  warmup.idle();
  expect(waits()).toEqual([]);
  expect(stage).not.toHaveBeenCalled();
});

it("backs off to the quiet wait when the model cannot warm yet and ends after the last stage", () => {
  const { stage, fire, waits, started } = scheduled(["later", "next", "done"]);
  started();
  fire();
  expect(waits()).toEqual([WARMUP_QUIET_MS]);
  fire();
  expect(waits()).toEqual([0]);
  fire();
  expect(waits()).toEqual([]);
  expect(stage).toHaveBeenCalledTimes(3);
});
