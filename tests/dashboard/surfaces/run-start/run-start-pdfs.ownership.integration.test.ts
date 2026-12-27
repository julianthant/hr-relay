// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useLayoutEffect } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { DashboardClientError } from "../../../../src/dashboard/client/errors.js";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { useDashboardCommandBinding } from "../../../../src/dashboard/state/client-context-model.js";
import { usePdfRunInput } from "../../../../src/dashboard/surfaces/run-start/run-start-pdfs.js";
import { OcrSourceUploadSchema } from "../../../../src/models/ocr/review.js";
import { FixtureCommandBinding } from "../../../support/helpers/dashboard/command-binding.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";
import { emergencyContactModule } from "../../../support/helpers/registered-workflows.js";

const h = createRunStartDialogHarness();
afterEach(h.cleanup);
const surface = emergencyContactModule.descriptor.surfaces.uploadRun;
assert.ok(surface);
const failure = () => new DashboardClientError({ kind: "http", message: "unavailable", status: 503 });
type Input = ReturnType<typeof usePdfRunInput>;
const snapshot = (input: Input) => ({ files: input.draft?.files.length ?? 0, error: input.error,
  loading: input.loading, retry: input.retryable, picks: input.picks });

function Probe({ client, renders, commit }: {
  client: DashboardClient; renders: ReturnType<typeof snapshot>[]; commit: (input: Input) => void;
}) {
  const input = usePdfRunInput(client, useDashboardCommandBinding());
  renders.push(snapshot(input));
  useLayoutEffect(() => commit(input));
  return null;
}

function mount(uploadOcrSource: DashboardClient["uploadOcrSource"]) {
  const client = h.stubClient({ uploadOcrSource });
  const other = h.stubClient({});
  const root = createRoot(document.createElement("div"));
  const renders: ReturnType<typeof snapshot>[] = [];
  let current: Input;
  const commit = (input: Input) => { current = input; };
  const render = (change = "initial") => {
    renders.length = 0;
    flushSync(() => root.render(createElement(DashboardClientProvider, { client,
      children: createElement(FixtureCommandBinding, { actorId: h.ACTOR_ID, requestKey: change === "scope" ? 1 : 0,
        children: createElement(Probe, { client: change === "client" ? other : client, renders, commit }) }) })));
  };
  act(() => render());
  return { render, renders, input: () => current, unmount: () => root.unmount() };
}

function selection(read = vi.fn(async () => new ArrayBuffer(4))) {
  const file = new File(["%PDF"], "old.pdf", { type: "application/pdf" });
  Object.defineProperty(file, "arrayBuffer", { value: read });
  return { file, read };
}

it.each(["client", "scope", "round trip", "reset", "unmount"])("rejects retained PDF callbacks after %s", async change => {
  const upload = vi.fn(async () => { throw failure(); });
  const view = mount(upload);
  const { file, read } = selection();
  try {
    const initial = view.input();
    await act(async () => initial.choose(surface, [file]));
    const failed = view.input();
    expect(failed.retryable).toBe(true);
    act(() => {
      if (change === "reset") failed.reset();
      else if (change === "unmount") view.unmount();
      else if (change === "round trip") {
        view.render("client");
        view.render();
      }
      else view.render(change);
    });
    await act(async () => {
      failed.retry();
      await failed.choose(surface, [file]);
      failed.pick("extractWithOcr", false);
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledTimes(1);
    if (change !== "unmount") {
      expect(view.input().reset).toBe(initial.reset);
      expect(snapshot(view.input())).toEqual(snapshot(initial));
    }
  } finally { if (change !== "unmount") act(view.unmount); }
});

it("rejects Retry for a replaced PDF failure under the same owner", async () => {
  const upload = vi.fn(async () => { throw failure(); });
  const view = mount(upload);
  try {
    const first = selection(), second = selection();
    await act(async () => view.input().choose(surface, [first.file]));
    const stale = view.input().retry;
    await act(async () => view.input().choose(surface, [second.file]));
    await act(async () => stale());
    await act(async () => view.input().retry());
    expect(first.read).toHaveBeenCalledTimes(1);
    expect(second.read).toHaveBeenCalledTimes(2);
    expect(upload).toHaveBeenCalledTimes(3);
  } finally { act(view.unmount); }
});

it.each(["success", "failure"])("discards queued PDF %s before a synchronous scope switch", async result => {
  const view = mount(async request => {
    if (result === "failure") throw failure();
    return OcrSourceUploadSchema.parse({ fileName: request.fileName, uploadedBy: h.ACTOR_ID, uploadedAt: "2026-08-03T00:00:00.000Z",
      artifact: { id: "00000000-0000-4000-8000-000000000002", mediaType: "application/pdf", bytes: request.bytes.length, sha256: "2".repeat(64) } });
  });
  try {
    const initial = snapshot(view.input());
    act(() => view.input().pick("extractWithOcr", false));
    await act(async () => {
      await view.input().choose(surface, [selection().file]);
      view.render("scope");
    });
    expect(view.renders[0]).toEqual(initial);
    expect(snapshot(view.input())).toEqual(initial);
    act(() => view.render());
    expect(snapshot(view.input())).toEqual(initial);
  } finally { act(view.unmount); }
});

it.each(["client", "scope", "reset", "unmount"])("stops a pending PDF byte read after %s", async change => {
  const pending = Promise.withResolvers<ArrayBuffer>();
  const first = selection(vi.fn(() => pending.promise)), second = selection();
  const upload = vi.fn(async () => { throw failure(); });
  const view = mount(upload);
  try {
    const initial = snapshot(view.input());
    const operation = view.input().choose;
    let done: Promise<void> | undefined;
    act(() => { done = operation(surface, [first.file, second.file]); });
    expect(first.read).toHaveBeenCalledTimes(1);
    act(() => {
      if (change === "reset") view.input().reset();
      else if (change === "unmount") view.unmount();
      else view.render(change);
    });
    await act(async () => {
      pending.resolve(new ArrayBuffer(4));
      await done;
    });
    if (change === "client" || change === "scope") expect(view.renders[0]).toEqual(initial);
    await act(async () => operation(surface, [first.file]));
    expect(first.read).toHaveBeenCalledTimes(1);
    expect(upload).not.toHaveBeenCalled();
    expect(second.read).not.toHaveBeenCalled();
    if (change !== "unmount") expect(snapshot(view.input())).toEqual(initial);
  } finally { if (change !== "unmount") act(view.unmount); }
});
