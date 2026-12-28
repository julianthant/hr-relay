import { OCR_INPUT_EXAMPLE } from "../../src/models/workflows/ocr/input.js";
import { ONBOARDING_INPUT_EXAMPLE } from "../../src/models/workflows/onboarding/input.js";
import { deriveStableUuid } from "../../src/rules/identity/identifiers.js";
import { sha256Hex } from "../../src/rules/validation/sha256.js";
import { liveStates, type SeedSlot } from "../profiles/seed-run.js";
import { namedPerson, rehireEmail, trackerRow } from "./everyday-books.js";
import { demoPersonName } from "./everyday-runs.js";

const dayMs = 86_400_000;

function sampleRequest(slot: SeedSlot) {
  const { workflow, state, day } = slot;
  const [name, eid, email] = namedPerson(demoPersonName(state === "needs-review" ? "interrupted" : state));
  const kind = !("live" in slot) ? "history" : slot.live.sessionId === undefined ? "today" : "batch";
  const sequence = ["history", "today", "batch"].indexOf(kind) * liveStates.length + liveStates.indexOf(state);
  const number = String(Date.parse(day) / dayMs * 3 * liveStates.length + sequence);
  const key = `${workflow.id}/${number}`;
  return { name, eid, email, day, number, earlier: kind === "history", batched: kind === "batch",
    reopened: kind === "history" && (state === "waiting" || state === "paused"),
    document: { ...OCR_INPUT_EXAMPLE.document, id: deriveStableUuid("relay-sample-document", key), sha256: sha256Hex(key) },
    readingId: deriveStableUuid("relay-sample-reading", key) };
}

type SampleRequest = ReturnType<typeof sampleRequest>;

function onboardingRequest({ name, email: address, reopened, day }: SampleRequest) {
  const email = reopened ? rehireEmail(address) : address;
  const { binding, references } = ONBOARDING_INPUT_EXAMPLE.roster.row;
  return { ...ONBOARDING_INPUT_EXAMPLE, email, roster: { state: "resolved", row: {
    binding: { ...binding, ...trackerRow(email), capturedAt: `${day}T07:00:00.000Z`, rowKey: { email } },
    references: { ...references, legalName: name },
  } } };
}

const requests: ReadonlyMap<string, (sample: SampleRequest) => unknown> = new Map<string, (sample: SampleRequest) => unknown>([
  ["person-lookup", ({ name, eid, reopened, batched }) => reopened || batched ? { emplId: eid } : { name }],
  ["separations", ({ number }) => ({ documentNumber: number, timekeeperName: "Synthetic Timekeeper", timekeeperInitials: "ST" })],
  ["onboarding", onboardingRequest],
  ["work-study", ({ eid, day }) => ({ emplId: eid, effectiveDate: day })],
  ["oath-signature", ({ eid, day, earlier }) => ({ emplId: eid, source: { kind: "direct" }, ...(earlier ? { signatureDate: day } : {}) })],
  ["oath-upload", ({ document, readingId }) => ({ document, readingId, fileName: "Oaths.pdf", roster: null, reading: OCR_INPUT_EXAMPLE.reading })],
  ["emergency-contact", ({ document, readingId }) => ({ document, readingId, fileName: "Emergency Contacts.pdf", roster: null,
    reading: OCR_INPUT_EXAMPLE.reading, onbaseFiling: "skip" })],
  ["i9-check-start", ({ document, readingId, day }) => ({ documents: [{ document, readingId, fileName: "I-9 Forms.pdf" }],
    asOf: day, reviewerName: "Synthetic Reviewer" })],
  ["onbase-lookup", ({ eid, earlier, document }) => ({ emplId: eid, ...(earlier ? { pageSha256: document.sha256 } : {}) })],
  ["ucpath-check", ({ eid, earlier, number }) => earlier ? { emplId: eid, checkKind: "transaction", transactionNumber: `T${number}` }
    : { emplId: eid, checkKind: "job-row" }],
  ["ucpath-transaction-lookup", ({ eid, earlier, number }) => ({ source: "smart-hr", emplId: eid, ...(earlier ? { transactionNumber: `T${number}` } : {}) })],
]);

export function demoRunInput(slot: SeedSlot): unknown {
  return requests.get(slot.workflow.id)?.(sampleRequest(slot));
}
