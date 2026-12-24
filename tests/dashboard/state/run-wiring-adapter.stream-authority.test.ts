// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { describe, it } from "vitest";
import { type DashboardClient } from "../../../src/dashboard/client/index.js";
import type { RunPanel } from "../../../src/models/dashboard/subscription.js";
import { panelLogs, serveRunPanel } from "../../support/helpers/dashboard/serve-run-panel.js";
import { readRunLogs } from "../../../src/dashboard/state/run-log-adapter.js";
import { NotePageSchema, RunDetailSectionResponseSchema, RunDetailWireSchema } from "../../../src/models/dashboard/run-detail.js";
import { ErrorCodeSchema } from "../../../src/rules/identity/ids.js";
import { authorityHarness } from "../../support/helpers/dashboard/run-wiring-harness.js";
import { RUN, AT, NOTE, selectionAt, detailAt, logs } from "../../support/fixtures/dashboard/run-wiring-authority-fixtures.js";

const harness = authorityHarness(RUN, AT);

describe("served Logs decision authority", () => {
  it("shows a streamed panel ahead of the row without refreshing the day, and a newer streamed panel replaces it", async () => {
    let served = 3;
    const client = { artifactUrl: (id: string) => `/artifacts/${id}`, runDetail: async () => detailAt(selectionAt(served), served), runSection: async () => logs() } as unknown as DashboardClient;
    await assert.rejects(() => readRunLogs(client, selectionAt(2), new AbortController().signal), (error: Error) => error.name === "RunLogSelectionBehindError");
    const h = await harness(client);
    await h.render(selectionAt(3));
    assert.equal(h.state?.state, "loaded");
    assert.equal(h.state?.snapshot?.detail.rowRevision, 3);
    served = 4;
    await act(async () => h.serve());
    assert.equal(h.state?.state, "loaded");
    assert.equal(h.state?.snapshot?.detail.rowRevision, 4);
    assert.equal(h.state?.error, undefined);
    assert.equal(h.refreshed, 0);
    await h.render(selectionAt(4));
    assert.equal(h.state?.state, "loaded");
    assert.equal(h.state?.snapshot?.detail.rowRevision, 4);
  });

  it("shows a panel ahead of the row as is and never refreshes the day for it", async () => {
    const client = { artifactUrl: (id: string) => `/artifacts/${id}`, runDetail: async () => detailAt(selectionAt(4), 4), runSection: async () => logs() } as unknown as DashboardClient;
    const h = await harness(client);
    await h.render(selectionAt(3));
    assert.equal(h.state?.state, "loaded");
    assert.equal(h.state?.snapshot?.detail.rowRevision, 4);
    await h.render(selectionAt(3));
    assert.equal(h.state?.state, "loaded");
    assert.equal(h.refreshed, 0);
  });

  it("keeps loading while the streamed panel is older than the selected row, until a newer panel arrives", async () => {
    let served = 3;
    const client = { artifactUrl: (id: string) => `/artifacts/${id}`, runDetail: async () => detailAt(selectionAt(served), served), runSection: async () => logs() } as unknown as DashboardClient;
    await assert.rejects(() => readRunLogs(client, selectionAt(4), new AbortController().signal), /RUN_DETAIL_IDENTITY_MISMATCH/);
    const h = await harness(client);
    await h.render(selectionAt(4));
    assert.equal(h.state?.state, "loading");
    assert.equal(h.state?.error, undefined);
    assert.equal(h.refreshed, 0);
    served = 4;
    await act(async () => h.serve());
    assert.equal(h.state?.state, "loaded");
    assert.equal(h.state?.snapshot?.detail.rowRevision, 4);
  });

  it("fails a panel delivered below its day's row even when it is there before the row first renders", async () => {
    const client = { artifactUrl: (id: string) => `/artifacts/${id}`, runDetail: async () => detailAt(selectionAt(3), 3), runSection: async () => logs() } as unknown as DashboardClient;
    const h = await harness(client, undefined, false, false);
    await serveRunPanel(h.rows, client, RUN, { rowRevision: () => 4 });
    await h.render(selectionAt(4));
    assert.equal(h.state?.state, "failed");
    assert.equal(h.refreshed, 0);
  });

  it("fails a panel delivered below its day's row while the rendered row still matches the panel", async () => {
    const client = { artifactUrl: (id: string) => `/artifacts/${id}`, runDetail: async () => detailAt(selectionAt(3), 3), runSection: async () => logs() } as unknown as DashboardClient;
    const h = await harness(client, undefined, false, false);
    await serveRunPanel(h.rows, client, RUN, { rowRevision: () => 4 });
    await h.render(selectionAt(3));
    assert.equal(h.state?.state, "failed");
    assert.equal(h.state?.retryable, false);
    assert.equal(h.state?.onDecision, undefined);
    assert.equal(h.refreshed, 0);
  });

  describe("a streamed panel is held to the per-request section checks", () => {
    const FOREIGN = "00000000-0000-4000-8000-0000000000f1";
    const capturesOf = (runId: string) => RunDetailSectionResponseSchema.parse({ section: "captures", payload: { runId, artifacts: [{
      artifact: { mediaKind: "image", mediaType: "image/png", artifactId: FOREIGN, sha256: "a".repeat(64), byteLength: 1, sensitivity: "restricted", redaction: "restricted-access", width: 1280, height: 720 },
      origins: [{ bundleId: NOTE, originKind: "operator-request", capturedAt: AT, browserCapture: { nodeId: "first", attempt: 1, sessionId: NOTE } }] }] } });
    const withCaptures = (revision: number) => detailAt(selectionAt(3), revision, { captures: { state: "available", artifactCount: 1 }, availableSections: ["logs", "captures"] });
    const page = () => { const section = logs(); assert(section.section === "logs"); return section.payload; };
    const none = { artifactUrl: (id: string) => `/artifacts/${id}` } as unknown as DashboardClient;
    async function shown(panel: RunPanel, rowRevision = 3) {
      const h = await harness(none, undefined, false, false);
      await serveRunPanel(h.rows, none, RUN, { panel });
      await h.render(selectionAt(rowRevision));
      return h;
    }
    it("loads a panel that carries exactly its declared sections, each owned by the run", async () => {
      const h = await shown({ state: "available", detail: withCaptures(3), logs: panelLogs(page()), sections: [capturesOf(RUN)] });
      assert.equal(h.state?.state, "loaded");
    });
    it("fails a panel that omits a declared section", async () => {
      const h = await shown({ state: "available", detail: withCaptures(3), logs: panelLogs(page()), sections: [] });
      assert.equal(h.state?.state, "failed"); assert.equal(h.state?.snapshot, undefined);
    });
    it("fails a panel that carries a section its detail does not declare, or one twice", async () => {
      const undeclared = await shown({ state: "available", detail: detailAt(selectionAt(3), 3), logs: panelLogs(page()), sections: [capturesOf(RUN)] });
      assert.equal(undeclared.state?.state, "failed");
      await act(async () => undeclared.unmount());
      const twice = await shown({ state: "available", detail: withCaptures(3), logs: panelLogs(page()), sections: [capturesOf(RUN), capturesOf(RUN)] });
      assert.equal(twice.state?.state, "failed");
    });
    it("fails a panel whose captures section belongs to another run, though its count matches", async () => {
      const h = await shown({ state: "available", detail: withCaptures(3), logs: panelLogs(page()), sections: [capturesOf(FOREIGN)] });
      assert.equal(h.state?.state, "failed"); assert.equal(h.state?.onDecision, undefined);
    });

    it("keeps a panel that failed a check failed after the queue row moves ahead of it", async () => {
      const h = await shown({ state: "available", detail: withCaptures(3), logs: panelLogs(page()), sections: [capturesOf(FOREIGN)] });
      await h.render(selectionAt(4));
      assert.equal(h.state?.state, "failed"); assert.equal(h.state?.retryable, false);
      assert.equal(h.refreshed, 0);
    });

    it("fails a panel whose log page has no live rows instead of throwing", async () => {
      const archived = panelLogs(page());
      Reflect.deleteProperty(archived, "rows");
      const h = await shown({ state: "available", detail: detailAt(selectionAt(3), 3), logs: archived, sections: [] });
      assert.equal(h.state?.state, "failed"); assert.equal(h.state?.retryable, false);
    });

    it("fails a panel whose screenshot names another capture session inside the mounted Logs, and recovers on the next valid panel", async () => {
      const SESSION = "20000000-0000-4000-8000-000000000001", OTHER_SESSION = "20000000-0000-4000-8000-000000000002";
      const captured = (sessionId: string) => { const base = page(); const rows = (base.rows ?? []).map(row => row.kind === "note"
        ? { ...row, note: { ...row.note, screenshot: { bundleId: NOTE, artifactId: FOREIGN, sessionId } } } : row);
        return NotePageSchema.parse({ ...base, rows, notes: rows.flatMap(row => row.kind === "note" ? [row.note] : []) }); };
      const captures = RunDetailSectionResponseSchema.parse({ section: "captures", payload: { runId: RUN, artifacts: [{
        artifact: { mediaKind: "image", mediaType: "image/png", artifactId: FOREIGN, sha256: "a".repeat(64), byteLength: 1, sensitivity: "restricted", redaction: "restricted-access", width: 1280, height: 720 },
        origins: [{ bundleId: NOTE, originKind: "operator-request", capturedAt: AT, browserCapture: { nodeId: "first", attempt: 1, sessionId: SESSION } }] }] } });
      const imaging = { artifactUrl: (id: string) => `/artifacts/${id}`, fetchAuthenticatedResource: () => new Promise<never>(() => undefined) } as unknown as DashboardClient;
      const h = await harness(imaging, undefined, true, false);
      await serveRunPanel(h.rows, none, RUN, { panel: { state: "available", detail: withCaptures(3), logs: panelLogs(captured(OTHER_SESSION)), sections: [captures] } });
      await h.render(selectionAt(3));
      assert.equal(h.state?.state, "failed"); assert.equal(h.state?.retryable, false);
      assert.ok(document.body.textContent?.includes("These logs don't match this run."), document.body.textContent ?? "");
      assert.equal(document.querySelector("img, [aria-label='Browser capture']") !== null || document.body.textContent?.includes("Capture") === true, false, "nothing of the refused panel is drawn");
      await act(async () => serveRunPanel(h.rows, none, RUN, { panel: { state: "available", detail: withCaptures(3), logs: panelLogs(captured(SESSION)), sections: [captures] } }));
      assert.equal(h.state?.state, "loaded");
      assert.ok(document.body.textContent?.includes("Capture"), `the same mounted Logs shows the next valid panel: ${document.body.textContent ?? ""}`);
      assert.equal(document.body.textContent?.includes("These logs don't match this run."), false);
    });
    it("shows a validated older panel as loading once the row moves ahead", async () => {
      const h = await shown({ state: "available", detail: withCaptures(3), logs: panelLogs(page()), sections: [capturesOf(RUN)] });
      await h.render(selectionAt(4));
      assert.equal(h.state?.state, "loading"); assert.ok(h.state?.snapshot);
    });
  });
  it("fails a panel delivered below the selected row instead of waiting for it, while a held one stays loading", async () => {
    const client = { artifactUrl: (id: string) => `/artifacts/${id}`, runDetail: async () => detailAt(selectionAt(3), 3), runSection: async () => logs() } as unknown as DashboardClient;
    const h = await harness(client, undefined, false, false);
    await h.render(selectionAt(4));
    assert.equal(h.state?.state, "loading");
    await act(async () => serveRunPanel(h.rows, client, RUN, { rowRevision: () => 4 }));
    assert.equal(h.state?.state, "failed");
    assert.equal(h.state?.retryable, false);
    assert.equal(h.refreshed, 0);
  });

  it("stays loading with no panel in the store and reads nothing from the client", async () => {
    const reads: string[] = [];
    const client = { artifactUrl: (id: string) => `/artifacts/${id}`, runDetail: async () => { reads.push("detail"); return detailAt(selectionAt(3), 3); },
      runSection: async () => { reads.push("section"); return logs(); } } as unknown as DashboardClient;
    const h = await harness(client, undefined, false, false);
    await h.render(selectionAt(3));
    assert.equal(h.state?.state, "loading");
    assert.equal(h.state?.snapshot, undefined);
    assert.deepEqual(reads, []);
    assert.equal(h.refreshed, 0);
  });

  it("shows a stream-delivered refusal as failed", async () => {
    const client = { artifactUrl: (id: string) => `/artifacts/${id}`, runDetail: async () => detailAt(selectionAt(3), 3), runSection: async () => logs() } as unknown as DashboardClient;
    const h = await harness(client, undefined, false, false);
    await act(async () => serveRunPanel(h.rows, client, RUN, { panel: { state: "refused", error: { state: "error", code: ErrorCodeSchema.parse("RUN_NOT_FOUND"), message: "gone", retryable: false } } }));
    await h.render(selectionAt(3));
    assert.equal(h.state?.state, "failed");
    assert.equal(h.state?.snapshot, undefined);
    assert.equal(h.refreshed, 0);
  });

  it("recovers a retryable refused panel when the server next serves an available one", async () => {
    const client = { artifactUrl: (id: string) => `/artifacts/${id}`, runDetail: async () => detailAt(selectionAt(3), 3), runSection: async () => logs() } as unknown as DashboardClient;
    const h = await harness(client, undefined, false, false);
    await act(async () => serveRunPanel(h.rows, client, RUN, { panel: { state: "refused", error: { state: "error", code: ErrorCodeSchema.parse("DASHBOARD_READ_FAILED"), message: "later", retryable: true } } }));
    await h.render(selectionAt(3));
    assert.equal(h.state?.state, "failed");
    await act(async () => h.serve());
    assert.equal(h.state?.state, "loaded", "the server's next available panel recovers it");
  });

  it("keeps the loaded logs, unanswerable, while a read fails and drops them for a final refusal", async () => {
    const client = { artifactUrl: (id: string) => `/artifacts/${id}`, runDetail: async () => detailAt(selectionAt(3), 3), runSection: async () => logs() } as unknown as DashboardClient;
    const h = await harness(client, undefined, false, false);
    const refuse = (code: string, retryable: boolean) => act(async () => serveRunPanel(h.rows, client, RUN, { panel: { state: "refused",
      error: { state: "error", code: ErrorCodeSchema.parse(code), message: "refused", retryable } } }));
    await h.serve();
    await h.render(selectionAt(3));
    assert.equal(h.state?.state, "loaded");
    const kept = h.state?.snapshot;
    assert.ok(kept);
    await refuse("DASHBOARD_READ_FAILED", true);
    assert.equal(h.state?.state, "loading", "the server reads again before the logs count as unreadable");
    await refuse("DASHBOARD_READ_FAILED", true);
    assert.equal(h.state?.state, "failed");
    assert.equal(h.state?.snapshot, kept);
    assert.equal(h.state?.onDecision, undefined);
    await refuse("DASHBOARD_READ_FAILED", false);
    assert.equal(h.state?.snapshot, kept);
    assert.equal(h.state?.onDecision, undefined);
    await refuse("LOGS_IDENTITY_REFUSED", false);
    assert.equal(h.state?.snapshot, undefined);
  });

  it("refuses a streamed panel whose identity is not the selected run's", async () => {
    const other = selectionAt(3);
    const client = { artifactUrl: (id: string) => `/artifacts/${id}`, runDetail: async () => RunDetailWireSchema.parse({ ...detailAt(other, 3), header: { ...detailAt(other, 3).header, attempt: 2 } }), runSection: async () => logs() } as unknown as DashboardClient;
    const h = await harness(client);
    await h.render(selectionAt(3));
    assert.equal(h.state?.state, "failed");
    assert.equal(h.state?.error, "These logs don't match this run.");
    assert.equal(h.refreshed, 0);
  });
});
