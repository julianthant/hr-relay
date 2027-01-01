import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { RuntimeCustodyUncertainError } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { AuthoritySourceClosureUnprovedError } from "../../../../src/backend/storage/source-closure.js";
import { testProcessImport } from "../../compiled-process.js";

const WitnessStopOrigin = z.enum(["witness-write-admission-release-unproved", "witness-write-exit-code-1", "health-observation-stopped"]);
const TraceEvent = z.enum([
  ...WitnessStopOrigin.options, "parent-stop-refused", "parent-lifetime-closed",
  "health-abort", "parent-request-received", "parent-grant-send", "parent-grant-send-ok", "parent-grant-send-error",
  "parent-ready-received", "parent-failed-received", "parent-cancel-send", "parent-cancel-send-ok", "parent-cancel-send-error",
  "parent-records-send", "parent-records-send-ok", "parent-records-send-error", "parent-disconnected", "parent-close-0", "parent-close-1", "parent-close-other",
  "parent-closure-proved", "parent-closure-unproved", "helper-request-send", "helper-request-send-ok", "helper-request-send-error",
  "helper-grant-received", "helper-witness-unlinked", "helper-barrier-expired", "helper-fixture-exit", "helper-cancel-received", "helper-disconnected",
  "helper-ready-send", "helper-ready-send-ok", "helper-ready-send-error", "helper-failed-send", "helper-failed-send-ok", "helper-failed-send-error",
]);

export function installWitnessTraceLoader(directory: string, exitBeforeReady: boolean, dashboardEntry: string): string {
  const fixture = pathToFileURL(join(process.cwd(), "tests", "support", "fixtures", "backend", "witness-admission-preload.mjs"));
  fixture.searchParams.set("directory", directory);
  fixture.searchParams.set("exitBeforeReady", String(exitBeforeReady));
  fixture.searchParams.set("dashboardEntry", dashboardEntry);
  const loader = join(directory, "witness-admission-loader.mjs");
  writeFileSync(loader, `import ${JSON.stringify(testProcessImport())};
import ${JSON.stringify(fixture.href)};
`, { mode: 0o600 });
  return pathToFileURL(loader).href;
}

function matchesError(error: unknown, message: string): error is Error {
  return error instanceof Error && error.constructor === Error && error.message === message;
}

function matchesAdmissionExit(error: unknown): boolean {
  if (!matchesError(error, "witness-write-admission-exited")) return false;
  const exit: unknown = error.cause;
  return matchesError(exit, "witness-write-exit-code-1") && exit.cause === undefined
    && "code" in exit && exit.code === "WITNESS_WRITE_EXIT_CODE_1";
}

export function isWitnessAdmissionRefusal(error: unknown): boolean {
  if (!(error instanceof RuntimeCustodyUncertainError)) return false;
  const visited = new Set<RuntimeCustodyUncertainError>();
  let current: unknown = error;
  while (current instanceof RuntimeCustodyUncertainError) {
    const failures: readonly unknown[] = current.errors;
    if (visited.has(current) || failures.length !== 1 || current.cause !== failures[0]) return false;
    visited.add(current);
    current = failures[0];
  }
  if (!(current instanceof AuthoritySourceClosureUnprovedError)) return false;
  const failures: readonly unknown[] = current.errors;
  const [release, exit, stopped] = failures;
  return failures.length === 3 && current.cause === release
    && matchesError(release, "witness-write-admission-release-unproved") && release.cause === undefined
    && matchesAdmissionExit(exit) && matchesError(stopped, "health-observation-stopped") && stopped.cause === undefined;
}

export function recordWitnessStop(directory: string): void {
  appendFileSync(join(directory, "witness-admission-trace"), ["parent-stop-refused", ...WitnessStopOrigin.options, ""].join("\n"), { mode: 0o600 });
}

export function readWitnessAdmissionTrace(directory: string): z.output<typeof TraceEvent>[] {
  const trace = join(directory, "witness-admission-trace");
  if (!existsSync(trace)) return [];
  const source = readFileSync(trace, "utf8");
  return z.array(TraceEvent).parse(source.trim().split("\n").filter(Boolean));
}
