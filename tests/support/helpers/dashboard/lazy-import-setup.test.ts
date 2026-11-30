// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, it, vi } from "vitest";
import { preloadable } from "../../../../src/dashboard/lib/preloadable.js";

const started = Promise.withResolvers<void>();
const release = Promise.withResolvers<void>();

vi.mock(import("../../../../src/dashboard/surfaces/run-detail/identity/run-identity.js"), async () => {
  started.resolve();
  await release.promise;
  return { RenameRunDialog: () => null };
});

let settled = false;
const renameDialog = preloadable(async () => {
  const { RenameRunDialog } = await import("../../../../src/dashboard/surfaces/run-detail/identity/run-identity.js");
  settled = true;
  return RenameRunDialog;
});

afterAll(() => {
  vi.restoreAllMocks();
  assert.ok(settled, "the shared teardown hook waited for the Rename dialog import");
});

it("unmounts the Rename dialog while its import is pending", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    act(() => root.render(createElement(Suspense, { fallback: "Loading dialog" },
      createElement(renameDialog.Component, { pending: null, onCancel() {}, onConfirm() {} }))));
    await started.promise;
    assert.equal(host.textContent, "Loading dialog");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
  assert.equal(host.textContent, "");
  assert.equal(settled, false);

  // Release the import only when shared teardown starts, independent of runner timing.
  const settleImports = vi.dynamicImportSettled.bind(vi);
  vi.spyOn(vi, "dynamicImportSettled").mockImplementation(() => {
    release.resolve();
    return settleImports();
  });
});
