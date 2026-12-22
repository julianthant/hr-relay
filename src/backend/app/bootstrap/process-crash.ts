import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { ErrorCatalogCodeSchema } from "../../../models/failures/error-catalog.js";
import { serializeErrorCauses, serializeTokenedErrorCauses } from "../../../models/failures/error-origins.js";
import { systemClock } from "../../../rules/time/clock.js";
import { appendLocalDebug } from "../../storage/events/local-debug-log.js";

const buildRoot = new URL("../../../../", import.meta.url);
const errorTypes = new Set(["TypeError", "RangeError", "ReferenceError", "SyntaxError", "AggregateError", "Error", "UnknownCause"]);
const systemCodes = new Set(["EPIPE", "ERR_IPC_CHANNEL_CLOSED", "ERR_SQLITE_ERROR", "ERR_INVALID_STATE"]);
const shutdownErrorTypes = new Set([...errorTypes, "RuntimeCustodyUncertainError", "AuthoritySourceClosureUnprovedError", "WorkerPoolError"]);
const shutdownReasons = new Set([
  "aggregate-cause", "authority-readonly-source-changed", "authority-source-closure-unproved", "cause-chain-truncated", "custody-unproved",
  "health-observation-stopped", "live-authority-identity-changed", "live-authority-identity-invalid",
  "log-writer-commit-timeout", "log-writer-exited-before-drain", "log-writer-failed",
  "log-writer-shutdown-timeout", "log-writer-startup-timeout", "log-writer-state-version-timeout",
  "profile-work-drain-unproved", "runtime-lifetime-child-close-unproved",
  "witness-write-admission-exited", "witness-write-admission-release-unproved", "witness-write-exit-code-1",
  "witness-write-exit-signal-sigkill", "witness-write-exit-signal-sigterm",
  "witness-write-outcome-unknown", "witness-write-startup-timeout",
]);

function checkedSourceFrame(line: string): string | undefined {
  const match = /^ {4}at ((src\/[a-zA-Z0-9_./-]+\.[jt]sx?):\d{1,6}:\d{1,6})$/u.exec(line);
  const path = match?.[2];
  return path !== undefined && existsSync(new URL(path, buildRoot)) ? match?.[1] : undefined;
}

function reportableCode(code: string): boolean {
  return ErrorCatalogCodeSchema.safeParse(code).success || systemCodes.has(code);
}

function appendFrames(stack: string, label: string, frames: string[]) {
  for (const line of stack.split("\n").slice(1)) {
    const frame = checkedSourceFrame(line);
    if (frame !== undefined) frames.push(`${label} at ${frame}`);
  }
}

export function dashboardStopCauses(error: unknown) {
  return serializeTokenedErrorCauses(error).map(({ name, code, reason, stack, token }) => ({
    name: shutdownErrorTypes.has(name) ? name : "Error",
    code: reportableCode(code) ? code : "INTERNAL_FAILURE",
    origin: shutdownReasons.has(reason) ? reason : token !== undefined && shutdownReasons.has(token) ? token
      : stack.split("\n").slice(1).map(checkedSourceFrame).find(frame => frame !== undefined) ?? "cause-unavailable",
  }));
}

function rejectionDetails(error: unknown): { message: string; stack?: string } {
  try {
    const causes = serializeErrorCauses(error);
    const labels: string[] = [], frames: string[] = [];
    for (const cause of causes) {
      const hasCode = cause.code !== "INTERNAL_FAILURE" && reportableCode(cause.code);
      const type = errorTypes.has(cause.name) ? cause.name : "Error";
      const label = hasCode ? cause.code : type;
      labels.push(label);
      appendFrames(cause.stack, label, frames);
    }
    return { message: labels.join(" <- "), ...(frames.length ? { stack: frames.join("\n").slice(0, 65536) } : {}) };
  } catch {
    return { message: "rejection-details-unavailable" };
  }
}

function processBuild(): string {
  return z.object({ version: z.string().min(1) })
    .parse(JSON.parse(readFileSync(new URL("../../../../package.json", import.meta.url), "utf8"))).version;
}

export function recordDashboardStopFailure(stateRoot: string, reason: string, error: unknown, now: Date): void {
  appendLocalDebug({ stateRoot, build: processBuild(), now,
    event: { category: "boot", phase: "failed", area: "dashboard-shutdown", reason,
      code: "INTERNAL_FAILURE", ...rejectionDetails(error), pinned: true } });
}

export function installProcessCrashHandlers(input: { stateRoot: string; processKind: "dashboard" | "worker"; build?: string }): void {
  const build = input.build ?? processBuild();
  const fail = (reason: "uncaught-exception" | "unhandled-rejection", error: unknown): never => {
    try {
      appendLocalDebug({ stateRoot: input.stateRoot, build, now: systemClock.now(),
        event: { category: "boot", phase: "failed", area: `${input.processKind}-process`, reason,
          code: "INTERNAL_FAILURE", ...(reason === "unhandled-rejection" ? rejectionDetails(error) : {}), pinned: true } });
    } finally { process.exit(1); }
  };
  process.once("uncaughtException", (error, origin) =>
    fail(origin === "unhandledRejection" ? "unhandled-rejection" : "uncaught-exception", error));
  process.once("unhandledRejection", error => fail("unhandled-rejection", error));
}
