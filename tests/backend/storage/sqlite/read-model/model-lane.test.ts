import { expect, it, vi } from "vitest";
import { parseModelLaneMessage, provedModelStep } from "../../../../../src/backend/storage/sqlite/read-model/model-lane.js";
import type { ModelFrame } from "../../../../../src/backend/storage/sqlite/read-model/model-protocol.js";

const frame: ModelFrame = { state: "live", seq: 1, views: [], removed: [], acknowledged: 0 };

it("drops a ready frame when the closing source proof fails", () => {
  const send = vi.fn(), outbox: ModelFrame[] = [];
  const withProvedSource = <Result>(read: () => Result): Result => {
    read();
    throw new Error("profile-database-open-source-changed");
  };
  const step = () => { outbox.push(frame); return false; };
  expect(() => provedModelStep({ withProvedSource, step, outbox, send })).toThrow("profile-database-open-source-changed");
  expect(send).not.toHaveBeenCalled();
  expect(outbox).toEqual([]);
});

it("sends ready frames only after the closing source proof succeeds", () => {
  const order: string[] = [], outbox: ModelFrame[] = [];
  const withProvedSource = <Result>(read: () => Result): Result => {
    const result = read();
    order.push("proved");
    return result;
  };
  const step = () => { outbox.push(frame); return true; };
  expect(provedModelStep({ withProvedSource, step, outbox, send: () => { order.push("sent"); } })).toBe(true);
  expect(order).toEqual(["proved", "sent"]);
  expect(outbox).toEqual([]);
});

it("refuses a malformed close request instead of closing the lane", () => {
  expect(() => parseModelLaneMessage({ kind: "close", extra: true })).toThrow();
  expect(parseModelLaneMessage({ kind: "close" })).toEqual({ kind: "close" });
  expect(parseModelLaneMessage({ kind: "model-tick", request: 1 })).toEqual({ kind: "model-tick", request: 1 });
});
