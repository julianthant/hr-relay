import { expect, it } from "vitest";
import { createReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { createModelNotificationSourceReader } from "../../../../../src/backend/app/composition/dashboard/notification-sources.js";

it("waits through rebuilding and refuses an expired notification read without serving the prior generation", async () => {
  const { readModel, publish } = createReadModel(() => {});
  const frame = (seq: number, diagnostics: string[]) => publish({ state: "live", seq, acknowledged: seq,
    views: [{ key: "notifications", pinned: true, body: JSON.stringify({ sources: { observations: [], diagnostics }, list: [], targets: [], collections: [] }) }], removed: [] });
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
