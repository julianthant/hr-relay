import type { Worker } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { createModelConnection } from "../../../../../src/backend/storage/sqlite/read-model/model-connection.js";

function attach(connection: ReturnType<typeof createModelConnection>) {
  const postMessage = vi.fn();
  connection.attach({ postMessage } as unknown as Worker);
  return postMessage;
}

it("defers warming until requested and warms each replacement once before reopening demand", async () => {
  const connection = createModelConnection();
  const first = attach(connection);
  expect(first).not.toHaveBeenCalled();
  connection.warmRunViews();
  connection.warmRunViews();
  expect(first).toHaveBeenCalledExactlyOnceWith({ kind: "model-warm" });
  const controller = new AbortController();
  const opened = connection.readModel.open("run-detail:fixture", controller.signal);
  connection.detach("rebuilding", new Error("restart"));
  const replacement = attach(connection);
  expect(replacement.mock.calls).toEqual([
    [{ kind: "model-warm" }],
    [expect.objectContaining({ kind: "model-open", key: "run-detail:fixture", reopen: 1 })],
  ]);
  controller.abort();
  await expect(opened).rejects.toThrow();
});

it("remembers a warm request made while detached", () => {
  const connection = createModelConnection();
  const first = attach(connection);
  connection.detach("rebuilding", new Error("restart"));
  connection.warmRunViews();
  expect(first).not.toHaveBeenCalled();
  expect(attach(connection)).toHaveBeenCalledExactlyOnceWith({ kind: "model-warm" });
});
