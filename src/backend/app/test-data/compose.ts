import type { RuntimeIsolation } from "../../../models/config/define-runtime-isolation.js";
import {
  readTestDataFileBytes,
  readTestDataLocalConfig,
  readTestDataShared,
  testDataLocalFilePath,
  testDataLocalPath,
  testDataLocalPresence,
  testDataInputSourceFrom,
  absentTestDataInputSource,
  type TestDataLocalReadOutcome,
  type TestDataShared,
} from "../registries/test-data.js";
import {
  PERSON_LOOKUP_WORKFLOW,
  SEPARATIONS_WORKFLOW,
  FINALIZATION_WORKFLOW,
  isWorkflowDryRunCanary,
  TestTargetRegistryDefectError,
  resolvePersonLookupTestTarget,
  resolveSeparationsKualiFinalizationTestTarget,
  resolveSeparationsTestTarget,
  resolveWorkflowDryRunCanary,
  type TestTargetManifestView,
} from "../registries/test-target-registry.js";
import {
  TEST_DATA_CONFIG_PATH,
  TEST_DATA_LOCAL_CONFIG_PATH,
  TestDataConfigError,
  TestDataLocalConfigError,
  type TestDataInputSource,
} from "../../../models/config/test-data.js";
import { realpathSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { TEST_DATA_USAGE } from "../../runs/provenance/test-data-usage.js";

export interface TestDataCommandOutcome {
  readonly output: string;
  readonly exitCode: 0 | 1 | 2;
}

export interface TestDataComposeDependencies {
  readonly loadManifests: () => Promise<readonly TestTargetManifestView[]>;
  readonly now?: () => Date;
}


type SubjectState = "ready" | "blocked" | "defect";
interface SubjectReport {
  readonly label: string;
  readonly workflow: string;
  readonly state: SubjectState;
  readonly reason?: string;
}
interface FileReport {
  readonly name: string;
  readonly source: "shared" | "local";
  readonly state: "readable" | "missing" | "not-declared" | "invalid";
  readonly reason?: string;
}

interface ParsedCheck {
  readonly command: "check";
  readonly json: true;
  readonly subject?: string;
  readonly workflow?: string;
  readonly file?: string;
}

class TestDataUsageError extends Error {
  override readonly name = "TestDataUsageError";
}

function parseCheckOptions(rest: readonly string[]) {
  let json = false;
  const values = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token === "--json") { json = true; continue; }
    if (token !== "--subject" && token !== "--workflow" && token !== "--file") {
      throw new TestDataUsageError(`unknown test-data check option ${String(token)}`);
    }
    const value = rest[++index];
    if (value === undefined || value.startsWith("--")) throw new TestDataUsageError(`${token} needs a value`);
    if (values.has(token)) throw new TestDataUsageError(`${token} given twice`);
    values.set(token, value);
  }
  return { json, values };
}

function parseArguments(args: readonly string[]): ParsedCheck {
  const [command, ...rest] = args;
  if (command !== "check") throw new TestDataUsageError(`unknown test-data command ${String(command)}; usage:\n  ${TEST_DATA_USAGE.join("\n  ")}`);
  const { json, values } = parseCheckOptions(rest);
  const subject = values.get("--subject"), workflow = values.get("--workflow"), file = values.get("--file");
  if (!json) throw new TestDataUsageError("test-data check requires --json");
  if (workflow !== undefined && subject === undefined) throw new TestDataUsageError("--workflow requires --subject");
  return { command: "check", json: true, ...(subject === undefined ? {} : { subject }),
    ...(workflow === undefined ? {} : { workflow }), ...(file === undefined ? {} : { file }) };
}

function sourceFor(local: TestDataLocalReadOutcome): TestDataInputSource {
  return local.state === "absent" ? absentTestDataInputSource() : testDataInputSourceFrom(local.config);
}

function resolveSubject(shared: TestDataShared, label: string, workflow: string, source: TestDataInputSource): SubjectReport {
  try {
    const resolution = workflow === FINALIZATION_WORKFLOW
      ? resolveSeparationsKualiFinalizationTestTarget(shared.subjects, label)
      : workflow === SEPARATIONS_WORKFLOW
        ? resolveSeparationsTestTarget(shared.subjects, label, source)
        : workflow === PERSON_LOOKUP_WORKFLOW
          ? resolvePersonLookupTestTarget(shared.subjects, label, source)
          : isWorkflowDryRunCanary(workflow)
            ? resolveWorkflowDryRunCanary(shared.subjects, label, workflow, source)
            : undefined;
    if (resolution === undefined) return { label, workflow, state: "defect", reason: `no resolver for workflow ${workflow}` };
    return resolution.state === "ready"
      ? { label, workflow, state: "ready" }
      : { label, workflow, state: "blocked", reason: resolution.reason };
  } catch (error) {
    if (error instanceof TestTargetRegistryDefectError) return { label, workflow, state: "defect", reason: error.message };
    throw error;
  }
}

function subjectReports(shared: TestDataShared, label: string, workflow: string | undefined, source: TestDataInputSource): readonly SubjectReport[] {
  const target = shared.subjects.targets.find((candidate) => candidate.label === label);
  const arms = target === undefined ? [] : Object.keys(target.workflows).sort();
  if (workflow !== undefined) return [resolveSubject(shared, label, workflow, source)];
  if (target === undefined) return [{ label, workflow: "*", state: "blocked", reason: `blocked: needs ${label}; no such subject` }];
  return arms.map((arm) => resolveSubject(shared, label, arm, source));
}

function readPdfHead(path: string): "readable" | "missing" | "invalid" {
  let descriptor: number;
  try {
    const real = realpathSync(path);
    if (!statSync(real).isFile()) return "invalid";
    descriptor = openSync(real, "r");
  } catch {
    return "missing";
  }
  try {
    const head = Buffer.alloc(5);
    const read = readSync(descriptor, head, 0, 5, 0);
    return read === 5 && head.equals(Buffer.from("%PDF-")) ? "readable" : "invalid";
  } finally {
    closeSync(descriptor);
  }
}

function sharedFileReport(shared: TestDataShared, name: string): FileReport {
  try {
    readTestDataFileBytes(shared, name);
    return { name, source: "shared", state: "readable" };
  } catch (error) {
    if (!(error instanceof TestDataConfigError)) throw error;
    return { name, source: "shared", state: error.message.includes("is missing at its declared path") ? "missing" : "invalid", reason: error.message };
  }
}

function localFileReport(local: TestDataLocalReadOutcome, name: string): FileReport {
  const privatePath = testDataLocalFilePath(local, name);
  if (privatePath === undefined) {
    return { name, source: "local", state: "not-declared", reason: `no file named ${name} in ${TEST_DATA_CONFIG_PATH} or ${TEST_DATA_LOCAL_CONFIG_PATH}` };
  }
  return { name, source: "local", state: readPdfHead(privatePath) };
}

export async function composeTestDataCommand(
  _admission: import("../../storage/admission/admission.js").RuntimeAdmission,
  _isolation: RuntimeIsolation,
  args: readonly string[],
  { repoRoot, dependencies }: { repoRoot: string; dependencies: TestDataComposeDependencies },
): Promise<TestDataCommandOutcome> {
  let parsed: ParsedCheck;
  try {
    parsed = parseArguments(args);
  } catch (error) {
    if (!(error instanceof TestDataUsageError)) throw error;
    return { output: `${JSON.stringify({ command: "test-data", status: "defect", reason: error.message }, null, 2)}\n`, exitCode: 2 };
  }

  let shared: TestDataShared;
  try {
    shared = readTestDataShared(repoRoot, await dependencies.loadManifests());
  } catch (error) {
    if (!(error instanceof TestDataConfigError) && !(error instanceof TestTargetRegistryDefectError)) throw error;
    return { output: `${JSON.stringify({ command: "test-data check", status: "defect", shared: { path: TEST_DATA_CONFIG_PATH, state: "invalid", reason: error.message } }, null, 2)}\n`, exitCode: 2 };
  }
  const reports = sharedReports(shared, parsed);
  return reports.blocked ?? localOutcome(repoRoot, shared, parsed, reports);
}

function sharedReports(shared: TestDataShared, parsed: ParsedCheck) {
  const sharedFiles = shared.files.map(({ name, kind }) => ({ kind, report: sharedFileReport(shared, name) }));
  const requestedSharedFile = sharedFiles.find(({ report }) => report.name === parsed.file)?.report;
  const sharedReport = {
    path: TEST_DATA_CONFIG_PATH,
    state: "valid",
    subjects: shared.subjects.targets.map((target) => ({
      label: target.label,
      availability: { state: target.availability.state, lastObserved: target.availability.lastObserved },
      workflows: Object.keys(target.workflows).sort(),
    })),
    files: sharedFiles.map(({ kind, report: { name, state } }) => ({ name, kind, state })),
    samples: Object.fromEntries(Object.entries(shared.samples).map(([key, values]) => [key, values.length])),
  };
  const target = shared.subjects.targets.find(candidate => candidate.label === parsed.subject);
  if (parsed.subject !== undefined && (target?.availability.state !== "available"
    || (parsed.workflow !== undefined && !Object.hasOwn(target.workflows, parsed.workflow)))) {
    const subjects = subjectReports(shared, parsed.subject, parsed.workflow, absentTestDataInputSource());
    const file = parsed.file === undefined ? undefined : requestedSharedFile ?? { name: parsed.file, source: "local", state: "not-read" };
    const defect = subjects.some(subject => subject.state === "defect") || sharedReport.files.some(entry => entry.state !== "readable");
    const blocked: TestDataCommandOutcome = { output: `${JSON.stringify({ command: "test-data check", status: defect ? "defect" : "blocked", shared: sharedReport,
      local: { path: TEST_DATA_LOCAL_CONFIG_PATH, state: "not-read" }, subjects,
      ...(file === undefined ? {} : { file }),
    }, null, 2)}\n`, exitCode: defect ? 2 : 1 };
    return { sharedReport, requestedSharedFile, blocked };
  }
  return { sharedReport, requestedSharedFile, blocked: undefined };
}

function readLocal(repoRoot: string) {
  let local: TestDataLocalReadOutcome;
  let localReport: Record<string, unknown>;
  let localDefect: string | undefined;
  try {
    local = readTestDataLocalConfig(testDataLocalPath(repoRoot));
    localReport = { path: TEST_DATA_LOCAL_CONFIG_PATH, ...testDataLocalPresence(local) };
  } catch (error) {
    if (!(error instanceof TestDataLocalConfigError)) throw error;
    local = { state: "absent", path: testDataLocalPath(repoRoot) };
    localDefect = error.message;
    localReport = { path: TEST_DATA_LOCAL_CONFIG_PATH, state: "invalid", reason: error.message };
  }
  return { local, localReport, localDefect };
}

function localOutcome(repoRoot: string, shared: TestDataShared, parsed: ParsedCheck,
  { sharedReport, requestedSharedFile }: ReturnType<typeof sharedReports>): TestDataCommandOutcome {
  const { local, localReport, localDefect } = readLocal(repoRoot);
  const subjects = parsed.subject === undefined ? undefined
    : localDefect !== undefined
      ? subjectReports(shared, parsed.subject, parsed.workflow, {
        has: () => { throw new TestDataLocalConfigError(localDefect); },
        read: () => { throw new TestDataLocalConfigError(localDefect); },
      })
      : subjectReports(shared, parsed.subject, parsed.workflow, sourceFor(local));
  const file = parsed.file === undefined ? undefined : requestedSharedFile ?? localFileReport(local, parsed.file);
  return formatOutcome({ localDefect, subjects, sharedReport, file, localReport });
}

function formatOutcome({ localDefect, subjects, sharedReport, file, localReport }: {
  localDefect: string | undefined;
  subjects: readonly SubjectReport[] | undefined;
  sharedReport: ReturnType<typeof sharedReports>["sharedReport"];
  file: FileReport | undefined;
  localReport: Record<string, unknown>;
}): TestDataCommandOutcome {
  const reports = subjects ?? [];
  const defect = localDefect !== undefined
    || reports.some(subject => subject.state === "defect")
    || sharedReport.files.some((entry) => entry.state !== "readable")
    || file?.state === "invalid";
  const blocked = reports.some(subject => subject.state === "blocked")
    || (file !== undefined && file.state !== "readable");
  const status = defect ? "defect" : blocked ? "blocked" : "ok";
  const output = {
    command: "test-data check",
    status,
    shared: sharedReport,
    local: localReport,
    ...(subjects === undefined ? {} : { subjects }),
    ...(file === undefined ? {} : { file }),
  };
  return { output: `${JSON.stringify(output, null, 2)}\n`, exitCode: status === "ok" ? 0 : status === "blocked" ? 1 : 2 };
}
