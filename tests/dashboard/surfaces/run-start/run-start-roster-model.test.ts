import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import { previewPdfRun, restorePdfRun, type PdfRunDraft } from "../../../../src/dashboard/surfaces/run-start/run-start-pdfs.js";
import { pdfRosterMode } from "../../../../src/dashboard/surfaces/run-start/run-start-roster-model.js";
import { StandaloneOcrInput } from "../../../../src/models/workflows/standalone-ocr/input.js";
import { compileWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { emergencyContactWorkflow } from "../../../../src/workflows/emergency-contact/workflow.js";
import { i9CheckStartWorkflow } from "../../../../src/workflows/i9-check-start/workflow.js";
import { standaloneOcrWorkflow } from "../../../../src/workflows/standalone-ocr/workflow.js";

const ACTOR = "local-operator";
const READING = "00000000-0000-4000-8000-0000000000c1";
const artifact = StandaloneOcrInput.shape.document.parse({
  id: "00000000-0000-4000-8000-000000000007", mediaType: "application/pdf", bytes: 12, sha256: "7".repeat(64),
});
function surfaceOf(workflow: Parameters<typeof compileWorkflow>[0]) {
  const surface = compileWorkflow(workflow).descriptor.surfaces.uploadRun; assert.ok(surface); return surface;
}
const standalone = surfaceOf(standaloneOcrWorkflow), contact = surfaceOf(emergencyContactWorkflow), i9 = surfaceOf(i9CheckStartWorkflow);
const draft: PdfRunDraft = { files: [{ source: { artifact, fileName: "form.pdf" }, readingId: READING }], asOf: "", reviewer: "" };
const noRosterRun = { document: artifact, fileName: "form.pdf", readingId: READING, formType: "oath", rosterMode: "none",
  reading: { kind: "subscription" }, roster: null, rosterChoice: "not-required" };

function sentRosterMode(picks: Readonly<Record<string, string | boolean>>, value: PdfRunDraft = draft) {
  const { submissions } = previewPdfRun(standalone, value, picks);
  assert.equal(submissions.length, 1);
  return StandaloneOcrInput.parse(submissions[0]).rosterMode;
}

describe("the Standalone OCR roster choice", () => {
  it("is offered only where the PDF launcher fixes a saved roster, and defaults to it", () => {
    expect([standalone, contact, i9, undefined].map(surface => pdfRosterMode(surface, {}))).toEqual(["saved", null, null, null]);
    expect(pdfRosterMode(standalone, { rosterMode: "none" })).toBe("none");
    expect(pdfRosterMode(contact, { rosterMode: "none" })).toBeNull();
  });

  it.each(["saved", "none"] as const)("sends the %s roster mode the operator chose", mode => {
    expect(sentRosterMode({ formType: "oath", rosterMode: mode })).toBe(mode);
  });

  it("keeps the named roster when nothing was chosen", () => {
    expect(sentRosterMode({ formType: "oath" })).toBe("saved");
  });

  it("sends nothing until the form is picked", () => {
    expect(previewPdfRun(standalone, draft, { rosterMode: "none" }).submissions).toEqual([]);
  });

  it("adds no roster mode to another PDF workflow", () => {
    const [sent] = previewPdfRun(contact, draft, { onbaseFiling: "skip", rosterMode: "none" }).submissions;
    expect(sent).not.toHaveProperty("rosterMode");
  });

  it("restores the source run's no-roster mode and lets the operator switch it back", () => {
    const restored = restorePdfRun(standalone, noRosterRun, ACTOR); assert.ok(restored);
    expect(restored.picks).toEqual({ formType: "oath", rosterMode: "none" });
    expect(sentRosterMode(restored.picks, restored.draft)).toBe("none");
    expect(sentRosterMode({ ...restored.picks, rosterMode: "saved" }, restored.draft)).toBe("saved");
  });

  it("refuses to restore a Standalone OCR source that names no roster mode", () => {
    const { rosterMode: _rosterMode, ...unnamed } = noRosterRun;
    expect(restorePdfRun(standalone, unnamed, ACTOR)).toBeNull();
    expect(restorePdfRun(standalone, { ...noRosterRun, rosterMode: "later" }, ACTOR)).toBeNull();
  });
});
