// @vitest-environment jsdom
import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { createServedPreflightOcrPort } from "../../../../../src/dashboard/surfaces/settings/preflight/preflight-ocr-model.js";
import { ERROR_CATALOG } from "../../../../../src/models/failures/error-catalog.js";
import { chatGptStatusFixture } from "../../../../support/helpers/chatgpt-status-fixture.js";
import { account, setup } from "./chatgpt-account-model.served-fixture.js";

it.each(["during notification", "before acceptance"] as const)("holds Disconnect when its connected reread expires %s", async timing => {
  vi.useFakeTimers();
  const refresh = Promise.withResolvers<ReturnType<typeof chatGptStatusFixture>>();
  const reread = chatGptStatusFixture({ ...account, name: "Replacement", expiresAt: "2026-10-12T12:00:00.001Z" });
  let reads = 0, disconnects = 0, diagnostics = 0;
  const { port, calls } = setup({
    chatGptAccount: async () => {
      if (++reads === 1) return chatGptStatusFixture(account);
      if (reads === 2) return reread;
      return refresh.promise;
    },
    signOutChatGpt: async () => {
      disconnects++;
      return { state: "uncertain", code: "CHATGPT_CREDENTIAL_CONFLICT", message: ERROR_CATALOG.CHATGPT_CREDENTIAL_CONFLICT.text };
    },
  });
  const ocr = createServedPreflightOcrPort({ testChatGptOcr: async () => {
    diagnostics++;
    return { state: "completed", model: "Synthetic OCR" };
  } }, port);
  try {
    await port.refresh();
    assert.equal(ocr.getSnapshot().state, "idle");
    const observed: [ReturnType<typeof port.getResource>, string][] = [];
    port.subscribe(() => {
      const snapshot = port.getSnapshot();
      if (snapshot.state === "connected" && snapshot.name === "Replacement" && observed.length === 1) {
        vi.setSystemTime(Date.now() + 1);
      }
      observed.push([port.getResource(), ocr.getSnapshot().state]);
      void ocr.testOcr();
    });
    if (timing === "before acceptance") vi.setSystemTime(Date.now() + 1);
    assert.equal(await port.signOut(), "CHATGPT_CREDENTIAL_CONFLICT");
    const loading = [{ state: "loading" }, "disabled"];
    assert.deepEqual(observed, [loading, loading, loading]);
    assert.equal(port.getChecking(), true);
    assert.equal(reads, 3);
    await port.signOut();
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(disconnects, 1);
    refresh.reject(new Error("Renewal unavailable"));
    await vi.advanceTimersByTimeAsync(0);
    const failed = [{ state: "failed", code: "CHATGPT_AUTH_UNAVAILABLE", account: reread.account }, "disabled"];
    assert.deepEqual(observed, [loading, loading, loading, failed, failed, failed, failed]);
    assert.equal(diagnostics, 0);
    assert.equal(disconnects, 1);
    assert.equal(reads, 3);
    assert.deepEqual(calls, ["check"]);
  } finally {
    ocr.dispose();
    port.dispose();
    vi.useRealTimers();
  }
});
