import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { testProcessImport } from "../../compiled-process.js";

const WitnessStopOrigin = z.enum(["witness-write-admission-release-unproved", "witness-write-exit-code-1", "health-observation-stopped"]);
const TraceEvent = z.enum([
  ...WitnessStopOrigin.options, "parent-stop-refused",
  "health-abort", "parent-request-received", "parent-grant-send", "parent-grant-send-ok", "parent-grant-send-error",
  "parent-ready-received", "parent-failed-received", "parent-cancel-send", "parent-cancel-send-ok", "parent-cancel-send-error",
  "parent-records-send", "parent-records-send-ok", "parent-records-send-error", "parent-disconnected", "parent-close-0", "parent-close-1", "parent-close-other",
  "parent-closure-proved", "parent-closure-unproved", "helper-request-send", "helper-request-send-ok", "helper-request-send-error",
  "helper-grant-received", "helper-witness-unlinked", "helper-barrier-expired", "helper-fixture-exit", "helper-cancel-received", "helper-disconnected",
  "helper-ready-send", "helper-ready-send-ok", "helper-ready-send-error", "helper-failed-send", "helper-failed-send-ok", "helper-failed-send-error",
]);

export function installWitnessTraceLoader(directory: string, exitBeforeReady: boolean, dashboardEntry: string): string {
  const fixture = pathToFileURL(join(process.cwd(), "tests", "support", "fixtures", "backend", "witness-admission-preload.mjs")).href;
  const loader = join(directory, "witness-admission-loader.mjs");
  writeFileSync(loader, `import ${JSON.stringify(testProcessImport())};
import { installWitnessAdmissionTrace } from ${JSON.stringify(fixture)};
installWitnessAdmissionTrace(${JSON.stringify(directory)}, ${JSON.stringify(exitBeforeReady)}, ${JSON.stringify(dashboardEntry)});
`, { mode: 0o600 });
  return pathToFileURL(loader).href;
}

export function recordWitnessStop(directory: string, causes: readonly { origin: string }[]): void {
  const origins = causes.filter(({ origin }) => WitnessStopOrigin.safeParse(origin).success).map(({ origin }) => origin);
  appendFileSync(join(directory, "witness-admission-trace"), ["parent-stop-refused", ...origins, ""].join("\n"), { mode: 0o600 });
}

export function readWitnessAdmissionTrace(directory: string): z.output<typeof TraceEvent>[] {
  const trace = join(directory, "witness-admission-trace");
  if (!existsSync(trace)) return [];
  const source = readFileSync(trace, "utf8");
  return z.array(TraceEvent).parse(source.trim().split("\n").filter(Boolean));
}
