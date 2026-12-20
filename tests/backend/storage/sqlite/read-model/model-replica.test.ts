import { expect, it } from "vitest";
import type { AuthorityDatabase } from "../../../../../src/backend/storage/sqlite/authority-database.js";
import type { ChangeEntry } from "../../../../../src/backend/storage/sqlite/authority-change-log.js";
import type { ModelFrame } from "../../../../../src/backend/storage/sqlite/read-model/model-protocol.js";
import { createModelReplica } from "../../../../../src/backend/storage/sqlite/read-model/model-replica.js";
import { createReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { NOW, UUID_1 } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { runViewSource } from "../../../../support/helpers/backend/run-view-source.js";

function publishingWorld() {
  const runs = [41, 42, 43, 44, 45, 46].map(seed => runRecordOf({ seed }));
  const { database, entries, readTable } = runViewSource(runs);
  const rendered: string[] = [], frames: ModelFrame[] = [];
  const live = { publishing: true, moves: 0 };
  const commit = (table: ChangeEntry["table"] = "notifications", keys: ChangeEntry["keys"] = []) => {
    entries.push({ seq: entries.length + 1, table, op: "update", keys, rowKey: ["fixture"] });
  };
  const withAuthorityReadSnapshot = <T>(read: () => T): T => {
    if (live.moves > 0) {
      live.moves--;
      commit();
    }
    return read();
  };
  const history: AuthorityDatabase = Object.assign({}, database, { withAuthorityReadSnapshot });
  const host = createReadModel(message => replica.request(message));
  const replica = createModelReplica({ database, history, emit: frame => {
      frames.push(frame);
      host.publish(frame);
    },
    notifications: { update: () => true, render(_entities, _native, _history, { key }) {
      rendered.push(key);
      if (live.publishing) commit();
      return [];
    } },
    runView: { highWaterMark: () => 0, render({ id }) {
      readTable("runs");
      rendered.push(id);
      return { id };
    } } });
  const keys = runs.map(({ envelope }) => `run-panel:${envelope.runId}` as const);
  const step = () => {
    rendered.length = 0;
    replica.step();
    const frame = frames.at(-1);
    return frame?.state === "live" ? frame.views.map(({ key }) => key) : [];
  };
  step();
  step();
  return { live, commit, rendered, step, keys, ids: runs.map(({ envelope }) => envelope.runId), model: host.readModel };
}

it("publishes a newly opened run in one attempt while notifications keep publishing", async () => {
  const { live, commit, rendered, step, keys: [key = "run-panel:missing"], ids: [id], model } = publishingWorld();
  const signal = AbortSignal.timeout(5_000);
  const opened = model.open(key, signal);
  expect(step()).toEqual([key]);
  expect(rendered).toEqual([id]);
  expect(JSON.parse(await opened)).toEqual({ id });
  expect(step()).toContain("notifications");
  live.publishing = false;
  step();
  commit("runs", [`run:${id ?? ""}`]);
  const again = model.open(key, signal);
  expect(step()).toEqual(expect.arrayContaining([key, "notifications"]));
  expect(JSON.parse(await again)).toEqual({ id });
});

it("publishes the waiting views every second step while a run opens on every step", async () => {
  const { step, keys, ids, model } = publishingWorld();
  const signal = AbortSignal.timeout(5_000);
  const published: boolean[] = [];
  for (const [index, key] of keys.entries()) {
    const opened = model.open(key, signal);
    const views = step();
    expect(views).toContain(key);
    expect(JSON.parse(await opened)).toEqual({ id: ids[index] });
    published.push(views.includes("notifications"));
  }
  expect(published).toEqual([false, true, false, true, false, true]);
});

it("keeps an opened run first after the authority moves under its render", async () => {
  const { live, rendered, step, keys: [key = "run-panel:missing"], ids: [id], model } = publishingWorld();
  const opened = model.open(key, AbortSignal.timeout(5_000));
  live.moves = 1;
  expect(step()).toEqual([]);
  expect(rendered).toEqual([]);
  expect(model.body(key)).toBeUndefined();
  expect(step()).toEqual([key]);
  expect(rendered).toEqual([id]);
  expect(JSON.parse(await opened)).toEqual({ id });
  expect(step()).toContain("notifications");
});

it.each(["synchronous render lifecycle", "serialize lifecycle"])("starts no notification snapshot after close during %s", phase => {
  const { database } = runViewSource([]);
  const frames: ModelFrame[] = [];
  let closing = false, snapshots = 0, renders = 0;
  const history = Object.assign({}, database, {
    withAuthorityReadSnapshot<T>(read: () => T) {
      if (closing) snapshots++;
      return read();
    },
  });
  const replica = createModelReplica({
    database, history, emit: frame => frames.push(frame),
    closing: () => closing,
    activity: name => { if (name.startsWith(phase)) closing = true; },
    notifications: { update: () => true, render(_entities, _native, _history, read) {
      renders++;
      read.checkClosing();
      return [];
    } },
  });
  expect(replica.step()).toBe(true);
  expect(replica.step()).toBe(false);
  expect(closing).toBe(true);
  expect(snapshots).toBe(0);
  expect(renders).toBe(0);
  expect(frames).toEqual([]);
});

it.each([false, true])("publishes the final lifecycle read with close during serialization set to %s", async close => {
  const { database } = runViewSource([]);
  const host = createReadModel(message => replica.request(message));
  let closing = false;
  const replica = createModelReplica({
    database, history: database, emit: host.publish,
    closing: () => closing,
    activity: name => { if (name === "serialize lifecycle") closing = close; },
  });
  const opened = host.readModel.open("lifecycle", AbortSignal.timeout(5_000));
  expect(replica.step()).toBe(true);
  expect(replica.step()).toBe(false);
  expect(closing).toBe(close);
  const body = await opened;
  expect(body).toContain('"quitReady":true');
  expect(host.readModel.body("lifecycle")).toMatchObject({ body, seq: 0 });
});

it.each(["dependency", "stringify", "native snapshot"])("stops superseded lifecycle work at the %s barrier", barrier => {
  let closing = false, phase = "", groups = 0, serialized = 0;
  const trace: string[] = [], frames: ModelFrame[] = [];
  const pause = { origin: "operator", state: "paused", commandId: UUID_1, requestedAt: NOW, pausedAt: NOW } as const;
  const rows = [41, 42].map(seed => ({ ...runRecordOf({ seed }), pause: { ...pause, toJSON() {
    serialized++;
    if (barrier === "stringify") closing = true;
    return pause;
  } } }));
  const { database } = runViewSource(rows);
  Object.assign(database.authority.dependencies, { groups() {
    groups++;
    if (barrier === "dependency") closing = true;
    return [];
  } });
  const native = Object.assign({}, database, { withAuthorityReadSnapshot<T>(read: () => T) {
    if (serialized > 0) {
      trace.push("enter " + phase);
      if (barrier === "native snapshot") closing = true;
    }
    const value = read();
    if (serialized > 0) trace.push("leave " + phase);
    return value;
  } });
  const history = Object.assign({}, database, { withAuthorityReadSnapshot<T>(read: () => T) {
    if (serialized > 0) trace.push("history " + phase);
    return read();
  } });
  const replica = createModelReplica({ database: native, history, closing: () => closing, emit: frame => frames.push(frame),
    activity: name => { phase = name; }, notifications: { update: () => true, render: () => [] } });
  expect(replica.step()).toBe(true);
  expect(replica.step()).toBe(false);
  expect(closing).toBe(true);
  expect(groups).toBe(barrier === "dependency" ? 1 : 2);
  expect(serialized).toBe(barrier === "dependency" ? 0 : 2);
  expect(trace).toEqual(barrier === "dependency" ? [] : barrier === "stringify" ? ["leave finish lifecycle snapshot"]
    : ["leave finish lifecycle snapshot", "enter notifications native snapshot"]);
  expect(frames).toEqual([]);
});
