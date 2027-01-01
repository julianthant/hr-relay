import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { PDFDocument } from "@cantoo/pdf-lib";
import { expect, it, onTestFinished, vi } from "vitest";
import { createAssistantReferenceTable } from "../../../src/backend/assistant/references.js";
import { assistantProposalParts, createAssistantTypedProposals, latestAssistantPdfBatch, type AssistantTypedProposalPorts } from "../../../src/backend/assistant/typed-proposals.js";
import { AssistantAttachmentRecordSchema } from "../../../src/models/dashboard/assistant.js";
import { OcrSourceUploadSchema } from "../../../src/models/ocr/review.js";
import { assistantM1HistoryFixture } from "../../support/helpers/assistant-m1-history-fixture.js";
import { typedProposalFixture } from "../../support/helpers/assistant-typed-proposals.js";

const at = "2026-10-12T11:00:00.000Z";

function fixture(operatorText = "Use Emergency Contact. Skip OnBase.") {
  const storage = assistantM1HistoryFixture({ now: at, acceptedAt: at });
  onTestFinished(() => storage.database.close());
  const conversationId = storage.create();
  const { ports } = typedProposalFixture(storage, at);
  const references = createAssistantReferenceTable(1);
  const attachments = [randomUUID(), randomUUID()];
  const first = references.issue("A", attachments[0], "scan-1.pdf");
  const second = references.issue("A", attachments[1], "scan-2.pdf");
  const unrelated = references.issue("A", randomUUID(), "scan-3.pdf");
  const attachment = vi.fn<AssistantTypedProposalPorts["attachment"]>();
  const upload = vi.fn<ReturnType<AssistantTypedProposalPorts["ocrSources"]>["upload"]>();
  const pdfRoster = vi.fn<NonNullable<AssistantTypedProposalPorts["pdfRoster"]>>();
  const plan = vi.fn(ports.plans.plan);
  const owner = createAssistantTypedProposals({ ...ports, attachment, ocrSources: () => ({ upload }), plans: { plan },
    pdfBatch: () => ({ attachments, operatorText }), pdfRoster });
  const tool = owner.plugin.tools.find(entry => entry.name === "propose_workflow_start");
  assert.ok(tool?.kind === "proposal");
  const prepare = (entries: readonly string[], dryRun = false) => tool.prepare({ workflow: "emergency-contact", entries, dryRun }, {
    signal: new AbortController().signal, references, actorId: "local-operator", conversationId, operatorText,
    assertCurrent() {}, assertRetainedCurrent() {},
  });
  return { prepare, first, second, unrelated, attachments, attachment, upload, plan, pdfRoster, conversationId };
}

async function attachPdfs(f: ReturnType<typeof fixture>) {
  const messageId = randomUUID();
  const files = await Promise.all(f.attachments.map(async (id, index) => {
    const pdf = await PDFDocument.create({ updateMetadata: false });
    pdf.addPage([100 + index, 200]);
    const bytes = await pdf.save();
    const record = AssistantAttachmentRecordSchema.parse({ id, name: `scan-${String(index + 1)}.pdf`, mediaType: "application/pdf",
      sha256: createHash("sha256").update(bytes).digest("hex"), byteLength: bytes.length, conversationId: f.conversationId,
      messageId, ordinal: index + 1, createdAt: at, expiresAt: at });
    return { ...record, bytes };
  }));
  f.attachment.mockImplementation((_, id) => files.find(file => file.id === id));
  f.upload.mockImplementation(async ({ fileName, mediaType, bytes }) => OcrSourceUploadSchema.parse({
    artifact: { id: randomUUID(), sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length, mediaType },
    fileName, uploadedAt: at, uploadedBy: "local-operator",
  }));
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

it("asks for a missing filing choice on the latest PDF turn before uploading or planning", async () => {
  const f = fixture("Use Emergency Contact.");
  await attachPdfs(f);
  const draft = await f.prepare([f.first, f.second]);
  expect(assistantProposalParts(draft)).toEqual([{ kind: "text", runs: [{ kind: "plain", text: "Should I file to OnBase or skip OnBase?" }] }]);
  expect(f.upload).not.toHaveBeenCalled();
  expect(f.plan).not.toHaveBeenCalled();
});

it("shows roster names in the PDF review and sends only roster references to planning", async () => {
  const f = fixture();
  await attachPdfs(f);
  const references = [{ entry: 1, libraryId: randomUUID(), sheetId: "people", expectedVersion: 3 }];
  const name = "Synthetic roster · People";
  f.pdfRoster.mockReturnValue({ references, names: [name] });
  const draft = await f.prepare([f.second, f.first]);
  expect(draft.rows.map(row => row.display)).toEqual([
    { kind: "file", fileName: "scan-1.pdf", formType: "emergency-contact" },
    { kind: "file", fileName: "scan-2.pdf", formType: "emergency-contact" },
  ]);
  expect(assistantProposalParts(draft)).toContainEqual({ kind: "text", runs: [{ kind: "plain", text: `Roster · ${name}` }] });
  expect(f.plan.mock.calls.map(([request]) => request)).toEqual([
    expect.objectContaining({ workbookReferences: references }), expect.objectContaining({ workbookReferences: references }),
  ]);
  expect(JSON.stringify(f.plan.mock.calls)).not.toContain(name);
});

it("describes the selected OnBase filing option in a PDF dry run without promising a filing", async () => {
  const f = fixture("Use Emergency Contact. File to OnBase.");
  await attachPdfs(f);
  f.pdfRoster.mockReturnValue({ references: [{ entry: 1, libraryId: randomUUID(), sheetId: "people", expectedVersion: 3 }], names: ["Sample roster"] });
  const draft = await f.prepare([f.first, f.second], true);
  const rendered = JSON.stringify(assistantProposalParts(draft));
  expect(rendered).toContain("OnBase filing selected. This dry run will not file to OnBase.");
  expect(rendered).toContain("Reply yes to start all 2 dry runs");
  expect(f.plan.mock.calls.map(([request]) => request)).toEqual([
    expect.objectContaining({ dryRun: true }), expect.objectContaining({ dryRun: true }),
  ]);
});

function chosenPdfs({ kept, marked }: Readonly<{ kept: boolean; marked: boolean }>) {
  const storage = assistantM1HistoryFixture({ now: at, acceptedAt: at });
  onTestFinished(() => storage.database.close());
  const conversationId = storage.create();
  const send = (names: readonly string[], leftOut: boolean) => {
    const attachments = names.map(name => {
      const id = randomUUID();
      storage.history.stage({ id, conversationId, mediaType: "application/pdf", name, bytes: new TextEncoder().encode(name), now: at });
      return id;
    });
    const attempt = storage.history.accept({ ...storage.input(conversationId), attachments, ...(leftOut && { attachmentsLeftOut: true as const }) });
    assert.ok(attempt.state === "accepted");
    return () => storage.history.settle(attempt, { delivery: "answered", usage: { state: "measured", callCount: 1, inputTokens: 4, outputTokens: 2, totalTokens: 6 } }, at);
  };
  const batchNames = () => {
    const messages = storage.history.conversation(conversationId, at)?.messages ?? [];
    const names = new Map(messages.flatMap(message => message.attachments.map(file => [file.id, file.name] as const)));
    return latestAssistantPdfBatch(messages)?.attachments.map(id => names.get(id));
  };
  send(["earlier.pdf"], false)();
  const settle = send(kept ? ["kept.pdf"] : [], marked);
  const chosen = batchNames();
  settle();
  send([], false);
  return { chosen, afterNextMessage: batchNames() };
}

it("chooses no PDF for a message that lost its only PDF, nor for the message after it", () => {
  expect(chosenPdfs({ kept: false, marked: true })).toEqual({ chosen: undefined, afterNextMessage: undefined });
});

it.each([
  { name: "a stored message without a mark uses the earlier PDF", kept: false, marked: false, pdfs: ["earlier.pdf"] },
  { name: "a marked message uses only the PDF it kept", kept: true, marked: true, pdfs: ["kept.pdf"] },
])("chooses the PDFs of a start: $name", ({ kept, marked, pdfs }) => {
  expect(chosenPdfs({ kept, marked })).toEqual({ chosen: pdfs, afterNextMessage: pdfs });
});
