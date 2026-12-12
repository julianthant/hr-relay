import assert from "node:assert/strict";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { readTestDataLocalConfig } from "../../../../src/backend/app/registries/test-data.js";
import { composeTestDataCommand, type TestDataComposeDependencies } from "../../../support/helpers/synthetic-storage-admission.js";

const REPO_ROOT = process.cwd();
const VALUE_ID_1 = "10000000-0000-4000-8000-000000000001";
const VALUE_ID_2 = "10000000-0000-4000-8000-000000000002";
const VALUE_ID_3 = "10000000-0000-4000-8000-000000000003";
const NOW = "2026-09-07T00:00:00.000Z";
const SYNTHETIC_DOCUMENT = "4000001";
const SYNTHETIC_EID = "10000001";

const roots: string[] = [];
const removeScratchRoots = () => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
};

function scratch(prefix: string): string {
  const root = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  roots.push(root);
  return root;
}

function localDocument(inputs: Record<string, unknown> = {}, files: Record<string, string> = {}): string {
  return `${JSON.stringify({ schemaVersion: 1, inputs, files }, null, 2)}\n`;
}

function writePrivate(root: string, body: string, mode = 0o600): string {
  mkdirSync(join(root, "config"), { recursive: true });
  const path = join(root, "config", "test-data.local.json");
  writeFileSync(path, body, { mode });
  chmodSync(path, mode);
  return path;
}

const configuredInputs = {
  separationsKualiFinalizationCanaryDocumentNumber: { valueId: VALUE_ID_1, value: SYNTHETIC_DOCUMENT, updatedAt: NOW },
  personLookupCanaryEid: { valueId: VALUE_ID_2, value: SYNTHETIC_EID, updatedAt: NOW },
};

function readOutcome(body: string) {
  const root = scratch("hrauto-test-data-outcome-");
  return readTestDataLocalConfig(writePrivate(root, body));
}

const candidates = [
  { name: "separationsKualiFinalizationCanaryDocumentNumber" as const, valueId: VALUE_ID_1, value: SYNTHETIC_DOCUMENT, updatedAt: NOW },
  { name: "personLookupCanaryEid" as const, valueId: VALUE_ID_2, value: SYNTHETIC_EID, updatedAt: NOW },
];

export const configFixture = {
  REPO_ROOT, VALUE_ID_1, VALUE_ID_2, VALUE_ID_3, NOW, SYNTHETIC_DOCUMENT, SYNTHETIC_EID,
  removeScratchRoots, scratch, localDocument, writePrivate, configuredInputs, readOutcome, candidates,
};

const VALUE_EID = "d0000000-0000-4000-8000-000000000002";
const CLI_NOW = "2026-09-06T12:00:00.000Z";
const MANIFESTS: TestDataComposeDependencies["loadManifests"] = async () => [
  { workflow: "separations", cases: [{ subjectLabel: "finalization-canary", subjectKind: "full-chain-dry-run" }] },
  { workflow: "person-lookup", cases: [{ subjectLabel: "person-lookup-canary", subjectKind: "search-by-eid" }] },
];
const cliRoots: string[] = [];
const removeCliRoots = () => { for (const root of cliRoots.splice(0)) rmSync(root, { recursive: true, force: true }); };

function checkout(): string {
  const root = mkdtempSync(join(tmpdir(), "hr-test-data-command-"));
  cliRoots.push(root);
  mkdirSync(join(root, "config"), { mode: 0o755 });
  mkdirSync(join(root, "tests", "support", "fixtures", "documents"), { recursive: true });
  cpSync(join(REPO_ROOT, "config", "test-data.json"), join(root, "config", "test-data.json"));
  cpSync(join(REPO_ROOT, "tests", "support", "fixtures", "documents", "synthetic-sample.pdf"), join(root, "tests", "support", "fixtures", "documents", "synthetic-sample.pdf"));
  mkdirSync(join(root, rebuildRuntimeIsolation.stateRoot), { mode: 0o700, recursive: true });
  return root;
}

async function run(root: string, args: readonly string[]) {
  const outcome = await composeTestDataCommand(rebuildRuntimeIsolation, args, root, { loadManifests: MANIFESTS, now: () => new Date("2026-09-07T09:00:00.000Z") });
  assert.equal(outcome.output.endsWith("\n"), true);
  return { exitCode: outcome.exitCode, report: JSON.parse(outcome.output) as Record<string, unknown> & { status: string } };
}

const rosterRow = { libraryId: "fixture-library", expectedVersion: 1, sheetId: "fixture-sheet", rowId: "fixture-row" };
const cases = [
  { workflow: "emergency-contact", kind: "scanned-form", label: "emergency-contact-canary", values: { emergencyContactCanaryPdf: "/fixture/contact.pdf" },
    startInput: { documentPath: "/fixture/contact.pdf" } },
  { workflow: "onboarding", kind: "saved-roster-row", label: "onboarding-canary", values: { onboardingCanaryRosterRow: rosterRow },
    startInput: { rosterRow } },
  { workflow: "work-study", kind: "paypath-employee", label: "work-study-canary", values: { workStudyCanaryEid: SYNTHETIC_EID },
    startInput: { emplId: SYNTHETIC_EID } },
  { workflow: "crm-doc-download", kind: "document-search-by-eid", label: "crm-doc-download-canary", values: { crmDocDownloadCanaryEid: SYNTHETIC_EID },
    startInput: { people: SYNTHETIC_EID } },
  { workflow: "i9-check-start", kind: "packet-and-action-history", label: "i9-check-canary", values: {
    i9CheckCanaryPdf: "/fixture/packet.pdf", i9CheckCanaryActionHistory: "/fixture/action-history.xlsx",
  }, startInput: { documentPath: "/fixture/packet.pdf", referenceWorkbookPath: "/fixture/action-history.xlsx" } },
] as const;

export type { rosterRow };
export const cliFixture = {
  VALUE_EID, NOW: CLI_NOW, roots: cliRoots, removeCliRoots, checkout, run, cases,
};
