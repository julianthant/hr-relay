import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as join_m0, relative } from "node:path";
import { afterEach, describe, it, vi } from "vitest";
import { createTestDataInputSource, readTestDataShared, TEST_DATA, testDataFile, testDataLocalPath } from "../../../../src/backend/app/registries/test-data.js";
import { resolveWorkflowDryRunCanary, TEST_TARGET_REGISTRY } from "../../../../src/backend/app/registries/test-target-registry.js";
import { TEST_DATA_CONFIG_PATH, TEST_DATA_INPUT_NAMES, TEST_DATA_LOCAL_CONFIG_PATH } from "../../../../src/models/config/test-data.js";
import * as runtimeIsolation from "../../../../src/backend/app/config/runtime-isolation.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { acquireRuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { checkPersonLookupCanaryUnderReleaseLock } from "../../../../src/cli.js";
import { TEST_DATA_USAGE } from "../../../../src/backend/runs/provenance/test-data-usage.js";
import { composeTestDataCommand, type TestDataComposeDependencies } from "../../../support/helpers/synthetic-storage-admission.js";

const { rebuildRuntimeIsolation } = runtimeIsolation;
const REPO_ROOT = process.cwd();
const VALUE_EID = "d0000000-0000-4000-8000-000000000002";
const SYNTHETIC_DOCUMENT = "4000001";
const SYNTHETIC_EID = "10000001";
const NOW = "2026-09-06T12:00:00.000Z";
const MANIFESTS: TestDataComposeDependencies["loadManifests"] = async () => [
  { workflow: "separations", cases: [{ subjectLabel: "finalization-canary", subjectKind: "full-chain-dry-run" }] },
  { workflow: "person-lookup", cases: [{ subjectLabel: "person-lookup-canary", subjectKind: "search-by-eid" }] },
];
const roots: string[] = [];
const removeScratchRoots = () => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); };

function checkout(): string {
  const root = mkdtempSync(join_m0(tmpdir(), "hr-test-data-command-"));
  roots.push(root);
  mkdirSync(join_m0(root, "config"), { mode: 0o755 });
  mkdirSync(join_m0(root, "tests", "support", "fixtures", "documents"), { recursive: true });
  cpSync(join_m0(REPO_ROOT, "config", "test-data.json"), join_m0(root, "config", "test-data.json"));
  cpSync(join_m0(REPO_ROOT, "tests", "support", "fixtures", "documents", "synthetic-sample.pdf"), join_m0(root, "tests", "support", "fixtures", "documents", "synthetic-sample.pdf"));
  mkdirSync(join_m0(root, rebuildRuntimeIsolation.stateRoot), { mode: 0o700, recursive: true });
  return root;
}

async function run(root: string, args: readonly string[]) {
  const outcome = await composeTestDataCommand(rebuildRuntimeIsolation, args, root, { loadManifests: MANIFESTS, now: () => new Date("2026-09-07T09:00:00.000Z") });
  assert.equal(outcome.output.endsWith("\n"), true);
  return { exitCode: outcome.exitCode, report: JSON.parse(outcome.output) as Record<string, unknown> & { status: string } };
}

function noValues(report: unknown): void {
  const text = JSON.stringify(report);
  assert.equal(text.includes(SYNTHETIC_DOCUMENT), false, "document number leaked");
  assert.equal(text.includes(SYNTHETIC_EID), false, "EID leaked");
}

describe("cli test-data", () => {
  afterEach(removeScratchRoots);

  it("checks the fixed release canary while borrowing a real lifetime lock", async () => {
    const root = checkout();
    const workspace = realpathSync(mkdtempSync(join_m0(tmpdir(), "hr-release-test-data-")));
    roots.push(workspace);
    const resolveWorkspace = vi.spyOn(runtimeIsolation, "applicationDataWorkspace").mockReturnValue(workspace);
    const lifetime = await acquireRuntimeLifetimeLock(0);
    try {
      const blocked = await checkPersonLookupCanaryUnderReleaseLock(lifetime, root);
      assert.equal(blocked.exitCode, 1);
      assert.match(blocked.output, /"state": "blocked"/u);
      writeFileSync(testDataLocalPath(root), JSON.stringify({
        schemaVersion: 1, files: {}, inputs: { personLookupCanaryEid: { value: SYNTHETIC_EID, valueId: VALUE_EID, updatedAt: NOW } },
      }), { mode: 0o600 });
      const ready = await checkPersonLookupCanaryUnderReleaseLock(lifetime, root);
      assert.equal(ready.exitCode, 0);
      assert.match(ready.output, /"state": "ready"/u);
      noValues(blocked.output);
      noValues(ready.output);
      acquireEntrypointAdmission(workspace, "exclusive", lifetime).release();
    } finally {
      resolveWorkspace.mockRestore();
      await lifetime.close();
    }
  });

  it("refuses unknown or incomplete options with exit 2 before any work, naming the usage", async () => {
    const root = checkout();
    const cases: readonly (readonly string[])[] = [
      [], ["frobnicate", "--json"], ["check"], ["check", "--json", "--bogus"], ["check", "--json", "--subject"],
      ["check", "--json", "--workflow", "person-lookup"], ["check", "--json", "--subject", "a", "--subject", "b"],
      ["migrate", "--json"], ["migrate", "--from-credentials"], ["migrate", "--from-credentials", "--json", "--force"],
      ["migrate", "--from-credentials", "--json", "--from-credentials=yes"],
    ];
    for (const args of cases) {
      const { exitCode, report } = await run(root, args);
      assert.equal(exitCode, 2, `args ${args.join(" ")}`);
      assert.equal(report.status, "defect");
      assert.equal(typeof report.reason, "string");
    }
    const usage = await run(root, ["nope"]);
    for (const line of TEST_DATA_USAGE) assert.equal(String(usage.report.reason).includes(line), true);
    assert.equal(existsSync(join_m0(root, rebuildRuntimeIsolation.stateRoot, "credentials")), false, "no credential store was created");
    assert.equal(existsSync(testDataLocalPath(root)), false);
  });

  it("check reports shared subjects, files and samples with the private file absent, and names blocked inputs only", async () => {
    const root = checkout();
    const plain = await run(root, ["check", "--json"]);
    assert.equal(plain.exitCode, 0);
    assert.equal(plain.report.status, "ok");
    const shared = plain.report.shared as { subjects: { label: string; workflows: string[] }[]; files: { name: string; state: string }[]; samples: Record<string, number> };
    assert.deepEqual(shared.subjects.map(({ label, workflows }) => ({ label, workflows })), [
      { label: "finalization-canary", workflows: ["separations", "separations-kuali-finalization"] },
      { label: "person-lookup-canary", workflows: ["person-lookup"] },
      { label: "emergency-contact-canary", workflows: ["emergency-contact"] },
      { label: "onboarding-canary", workflows: ["onboarding"] },
      { label: "work-study-canary", workflows: ["work-study"] },
      { label: "crm-doc-download-canary", workflows: ["crm-doc-download"] },
      { label: "i9-check-canary", workflows: ["i9-check-start"] },
    ]);
    assert.deepEqual(shared.files, [{ name: "synthetic-sample-pdf", kind: "pdf", state: "readable" }]);
    assert.equal(shared.samples.eids > 0 && shared.samples.kualiDocumentNumbers > 0 && shared.samples.timekeeperNames > 0, true);
    assert.deepEqual(plain.report.local, { path: "config/test-data.local.json", state: "absent", files: [],
      inputs: TEST_DATA_INPUT_NAMES.map((name) => ({ name, present: false })) });

    const blocked = await run(root, ["check", "--json", "--subject", "person-lookup-canary"]);
    assert.equal(blocked.exitCode, 1);
    assert.equal(blocked.report.status, "blocked");
    assert.deepEqual(blocked.report.subjects, [{ label: "person-lookup-canary", workflow: "person-lookup", state: "blocked",
      reason: "blocked: needs person-lookup-canary; its UCPath employee id is not configured — set personLookupCanaryEid in config/test-data.local.json" }]);

    const unknown = await run(root, ["check", "--json", "--subject", "nobody"]);
    assert.equal(unknown.exitCode, 1);
    assert.deepEqual(unknown.report.subjects, [{ label: "nobody", workflow: "*", state: "blocked", reason: "blocked: needs nobody; no such subject" }]);

    const file = await run(root, ["check", "--json", "--file", "synthetic-sample-pdf"]);
    assert.equal(file.exitCode, 0);
    assert.deepEqual(file.report.file, { name: "synthetic-sample-pdf", source: "shared", state: "readable" });
    const missingFile = await run(root, ["check", "--json", "--file", "nothing"]);
    assert.equal(missingFile.exitCode, 1);
    assert.deepEqual(missingFile.report.file, { name: "nothing", source: "local", state: "not-declared",
      reason: "no file named nothing in config/test-data.json or config/test-data.local.json" });
  });

  it("check reads a valid private file by name only, and a corrupt shared or private file is a named defect", async () => {
    const root = checkout();
    writeFileSync(testDataLocalPath(root), `${JSON.stringify({ schemaVersion: 1, inputs: {
      personLookupCanaryEid: { valueId: VALUE_EID, value: SYNTHETIC_EID, updatedAt: NOW },
    }, files: {} })}\n`, { mode: 0o600 });
    const ready = await run(root, ["check", "--json", "--subject", "person-lookup-canary", "--workflow", "person-lookup"]);
    noValues(ready.report);
    assert.equal(ready.exitCode, 0);
    assert.equal(ready.report.status, "ok");
    assert.deepEqual(ready.report.local, { path: "config/test-data.local.json", state: "valid", files: [],
      inputs: TEST_DATA_INPUT_NAMES.map((name) => ({ name, present: name === "personLookupCanaryEid" })) });
    assert.deepEqual(ready.report.subjects, [{ label: "person-lookup-canary", workflow: "person-lookup", state: "ready" }]);

    const otherArm = await run(root, ["check", "--json", "--subject", "finalization-canary"]);
    assert.equal(otherArm.exitCode, 1);
    const arms = otherArm.report.subjects as { workflow: string; state: string; reason?: string }[];
    assert.deepEqual(arms.map(({ workflow, state }) => ({ workflow, state })), [
      { workflow: "separations", state: "blocked" }, { workflow: "separations-kuali-finalization", state: "blocked" }]);
    assert.equal(arms[0]?.reason, "blocked: needs finalization-canary; its Kuali document number is not configured — set separationsKualiFinalizationCanaryDocumentNumber in config/test-data.local.json");

    chmodSync(testDataLocalPath(root), 0o644);
    const loose = await run(root, ["check", "--json", "--subject", "person-lookup-canary"]);
    noValues(loose.report);
    assert.equal(loose.exitCode, 2);
    assert.equal(loose.report.status, "defect");
    assert.equal((loose.report.local as { state: string }).state, "invalid");
    assert.match((loose.report.local as { reason: string }).reason, /config\/test-data\.local\.json/u);
    assert.equal((loose.report.subjects as { state: string }[])[0]?.state, "defect");

    writeFileSync(join_m0(root, "config", "test-data.json"), "{\n");
    const corrupt = await run(root, ["check", "--json"]);
    assert.equal(corrupt.exitCode, 2);
    assert.deepEqual(Object.keys(corrupt.report).sort(), ["command", "shared", "status"]);
    assert.equal((corrupt.report.shared as { state: string }).state, "invalid");
  });

  it("reports a requested file for a pending subject without reading private configuration", async () => {
    const root = checkout();
    writeFileSync(testDataLocalPath(root), "{malformed", { mode: 0o600 });
    const args = ["check", "--json", "--subject", "work-study-canary", "--file"];
    const shared = await run(root, [...args, "synthetic-sample-pdf"]);
    assert.equal(shared.exitCode, 1);
    assert.deepEqual(shared.report.file, { name: "synthetic-sample-pdf", source: "shared", state: "readable" });
    const local = await run(root, [...args, "private-scan"]);
    assert.equal(local.exitCode, 1);
    assert.deepEqual(local.report.file, { name: "private-scan", source: "local", state: "not-read" });

    const sample = relative(REPO_ROOT, testDataFile(TEST_DATA, "synthetic-sample-pdf").path);
    const outside = mkdtempSync(join_m0(tmpdir(), "hr-test-data-outside-"));
    roots.push(outside);
    const target = join_m0(outside, "escape.pdf");
    writeFileSync(target, "%PDF-1.4 outside");
    rmSync(join_m0(root, sample));
    symlinkSync(target, join_m0(root, sample));
    const escaped = await run(root, [...args, "synthetic-sample-pdf"]);
    assert.equal(escaped.exitCode, 2);
    assert.equal(escaped.report.status, "defect");
    assert.deepEqual(escaped.report.local, { path: TEST_DATA_LOCAL_CONFIG_PATH, state: "not-read" });
    assert.deepEqual(escaped.report.file, { name: "synthetic-sample-pdf", source: "shared", state: "invalid",
      reason: "test-data file synthetic-sample-pdf resolves outside the repository" });
    assert.deepEqual((escaped.report.shared as { files: unknown }).files, [{ name: "synthetic-sample-pdf", kind: "pdf", state: "invalid" }]);
    assert.equal(JSON.stringify(escaped.report).includes(target), false);
  });

  it("reports gone and unknown subjects without reading private configuration", async () => {
    const root = checkout();
    const sharedPath = join_m0(root, TEST_DATA_CONFIG_PATH);
    const shared = JSON.parse(readFileSync(sharedPath, "utf8")) as { subjects: { targets: { label: string; availability: { state: string } }[] } };
    const gone = shared.subjects.targets.find(target => target.label === "work-study-canary");
    assert.ok(gone);
    gone.availability.state = "gone";
    writeFileSync(sharedPath, JSON.stringify(shared));
    writeFileSync(testDataLocalPath(root), "{malformed", { mode: 0o600 });
    for (const [label, reason] of [[gone.label, /registry says gone/u], ["unknown-subject", /no such subject/u]] as const) {
      const result = await run(root, ["check", "--json", "--subject", label]);
      assert.equal(result.exitCode, 1);
      assert.deepEqual(result.report.local, { path: TEST_DATA_LOCAL_CONFIG_PATH, state: "not-read" });
      assert.match(JSON.stringify(result.report.subjects), reason);
    }
  });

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

  it.each(cases)("admits $label only with all of its private Start inputs", async ({ workflow, kind, label, values, startInput }) => {
    const root = checkout();
    const path = testDataLocalPath(root);
    const args = ["check", "--json", "--subject", label, "--workflow", workflow];
    assert.equal(TEST_TARGET_REGISTRY.targets.find((target) => target.label === label)?.availability.state,
      workflow === "emergency-contact" ? "available" : "pending");
    if (workflow !== "emergency-contact") {
      writeFileSync(path, "{malformed", { mode: 0o600 });
      const pending = await run(root, args);
      assert.equal(pending.exitCode, 1);
      assert.deepEqual(pending.report.local, { path: "config/test-data.local.json", state: "not-read" });
      assert.match(JSON.stringify(pending.report.subjects), /registry says pending/u);
      const shared = join_m0(root, TEST_DATA_CONFIG_PATH);
      const document = JSON.parse(readFileSync(shared, "utf8")) as { subjects: { targets: { label: string; availability: { state: string } }[] } };
      const target = document.subjects.targets.find((target) => target.label === label);
      assert.ok(target);
      target.availability.state = "available";
      writeFileSync(shared, JSON.stringify(document));
      rmSync(path);
    }
    const registry = readTestDataShared(root).subjects;
    const missing = await run(root, args);
    assert.equal(missing.exitCode, 1);
    assert.deepEqual(missing.report.subjects, [{ label, workflow, state: "blocked",
      reason: `blocked: needs ${label}; missing ${Object.keys(values).join(", ")} in config/test-data.local.json` }]);

    const entries = Object.entries<string | typeof rosterRow>(values);
    const writeInputs = (configured: typeof entries) => writeFileSync(path, JSON.stringify({ schemaVersion: 1,
      inputs: Object.fromEntries(configured.map(([name, value], index) => [name, {
        valueId: `d0000000-0000-4000-8000-00000000000${index + 1}`, value, updatedAt: NOW,
      }])), files: {},
    }), { mode: 0o600 });
    writeInputs(entries.slice(0, -1));
    const incomplete = createTestDataInputSource(path);
    const pending = resolveWorkflowDryRunCanary(registry, label, workflow, {
      has: incomplete.has,
      read: () => assert.fail("pending subjects must not read private values"),
    });
    assert.deepEqual(pending, { state: "blocked", label,
      reason: `blocked: needs ${label}; missing ${entries.at(-1)?.[0]} in config/test-data.local.json` });

    writeInputs(entries);
    const resolved = resolveWorkflowDryRunCanary(registry, label, workflow, createTestDataInputSource(path));
    assert.equal(resolved.state, "ready");
    if (resolved.state === "ready") assert.deepEqual({ label: resolved.label, workflow: resolved.workflow, kind: resolved.kind, startInput: resolved.startInput },
      { label, workflow, kind, startInput });
    const ready = await run(root, args.slice(0, -2));
    assert.equal(ready.exitCode, 0);
    assert.deepEqual(ready.report.subjects, [{ label, workflow, state: "ready" }]);
    for (const report of [missing.report, ready.report]) {
      for (const [, value] of entries) {
        const leaves = typeof value === "string" ? [value] : Object.values(value);
        for (const leaf of leaves.filter((item): item is string => typeof item === "string")) assert.equal(JSON.stringify(report).includes(leaf), false, "private value leaked");
      }
      assert.equal(JSON.stringify(report).includes("d0000000-0000-4000-8000-000000000001"), false, "private source id leaked");
    }
  });

  it.each(["gone", "pending"] as const)("refuses a %s canary before checking its local input", (state) => {
    const target = TEST_TARGET_REGISTRY.targets.find(({ label }) => label === "emergency-contact-canary");
    assert.ok(target);
    const registry = { schemaVersion: 2 as const,
      targets: [{ ...target, availability: { ...target.availability, state } }] };
    const result = resolveWorkflowDryRunCanary(registry, target.label, "emergency-contact", {
      has: () => assert.fail("unavailable subjects must not check private input presence"),
      read: () => assert.fail("unavailable subjects must not read private values"),
    });
    assert.equal(result.state, "blocked");
  });
});
