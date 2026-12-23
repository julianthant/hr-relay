import type { Worker } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { createModelConnection } from "../../../../../src/backend/storage/sqlite/read-model/model-connection.js";

it("posts the warm message to the attached model worker", () => {
  const postMessage = vi.fn();
  const connection = createModelConnection();
  connection.attach({ postMessage } as unknown as Worker);
  connection.warmRunViews();
  expect(postMessage).toHaveBeenCalledExactlyOnceWith({ kind: "model-warm" });
});
