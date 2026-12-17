import { expect, it } from "vitest";
import { createReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { createModelNotificationSourceReader, openPositionedNotificationList } from "../../../../../src/backend/app/composition/dashboard/notification-sources.js";

it("waits through rebuilding and refuses an expired notification read without serving the prior generation", async () => {
  const { readModel, publish } = createReadModel(() => {});
  const frame = (seq: number, diagnostics: string[]) => publish({ state: "live", seq, acknowledged: seq,
    views: [{ key: "notifications", pinned: true, body: JSON.stringify({ publicationSeq: seq, observations: [], diagnostics }) }], removed: [] });
  frame(1, ["NOTIFICATION_RECEIPT_MISSING"]);
  publish({ state: "rebuilding" });
  const pending = createModelNotificationSourceReader(readModel)();
  frame(2, []);
  await expect(pending).resolves.toEqual({ observations: [], diagnostics: [] });
  publish({ state: "rebuilding" });
  const deadline = new AbortController();
  const expired = createModelNotificationSourceReader(readModel, deadline.signal)();
  deadline.abort();
  await expect(expired).rejects.toMatchObject({ code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
});

it("binds inbox rows to their rendered generation and sequence even when identical rows are cached", async () => {
  const { readModel, publish } = createReadModel(() => {});
  const frame = (seq: number) => publish({ state: "live", seq, acknowledged: seq,
    views: [{ key: "notification-list", pinned: true, body: "[]" }], removed: [] });
  const first = openPositionedNotificationList(readModel);
  frame(7);
  publish({ state: "live", seq: 8, acknowledged: 8, views: [], removed: [] });
  await expect(first).resolves.toEqual({ rows: [], position: { generation: 1, seq: 7 } });
  publish({ state: "rebuilding" });
  const second = openPositionedNotificationList(readModel);
  frame(9);
  await expect(second).resolves.toEqual({ rows: [], position: { generation: 2, seq: 9 } });
});
