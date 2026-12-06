import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { createAssistantReferenceTable } from "../../../src/backend/assistant/references.js";
import { createAssistantTypedProposals, type AssistantTypedProposalPorts } from "../../../src/backend/assistant/typed-proposals.js";
import { assistantM1HistoryFixture } from "../../support/helpers/assistant-m1-history-fixture.js";
import { typedProposalFixture } from "../../support/helpers/assistant-typed-proposals.js";

function fixture() {
  const at = "2026-10-12T11:00:00.000Z";
  const storage = assistantM1HistoryFixture({ now: at, acceptedAt: at });
  onTestFinished(() => storage.database.close());
  const conversationId = storage.create();
  const { ports } = typedProposalFixture(storage, at);
  const references = createAssistantReferenceTable(1);
  const attachments = [randomUUID(), randomUUID()] as const;
  const first = references.issue("A", attachments[0], "scan-1.pdf");
  const second = references.issue("A", attachments[1], "scan-2.pdf");
  const unrelated = references.issue("A", randomUUID(), "scan-3.pdf");
  const attachment = vi.fn<AssistantTypedProposalPorts["attachment"]>();
  const upload = vi.fn<ReturnType<AssistantTypedProposalPorts["ocrSources"]>["upload"]>();
  const plan = vi.fn(ports.plans.plan);
  const operatorText = "Use Emergency Contact. Skip OnBase.";
  const owner = createAssistantTypedProposals({ ...ports, attachment, ocrSources: () => ({ upload }), plans: { plan },
    pdfBatch: () => ({ attachments, operatorText }) });
  const tool = owner.plugin.tools.find(entry => entry.name === "propose_workflow_start");
  assert.ok(tool?.kind === "proposal");
  const prepare = (entries: readonly string[]) => tool.prepare({ workflow: "emergency-contact", entries, dryRun: false }, {
    signal: new AbortController().signal, references, actorId: "local-operator", conversationId, operatorText,
    assertCurrent() {}, assertRetainedCurrent() {},
  });
  return { prepare, first, second, unrelated, attachment, upload, plan };
}

it.each([
  { name: "omits a file", files: ["first"] },
  { name: "repeats a file", files: ["first", "first"] },
  { name: "substitutes another file", files: ["first", "unrelated"] },
  { name: "adds another file", files: ["first", "second", "unrelated"] },
] as const)("refuses a PDF selection that $name before reading, uploading or planning", async ({ files }) => {
  const f = fixture();
  await expect(f.prepare(files.map(file => f[file]))).rejects.toMatchObject({ code: "ASSISTANT_PROPOSAL_REFUSED" });
  expect(f.attachment).not.toHaveBeenCalled();
  expect(f.upload).not.toHaveBeenCalled();
  expect(f.plan).not.toHaveBeenCalled();
});
