import { existsSync, readFileSync } from "node:fs";
import { constants } from "node:os";
import { z } from "zod";
import { ErrorCatalogCodeSchema } from "../../../models/failures/error-catalog.js";
import { INVENTORY_CHECKS, INVENTORY_FILE_KINDS, serializeErrorCauses, serializeTokenedErrorCauses } from "../../../models/failures/error-origins.js";
import { systemClock } from "../../../rules/time/clock.js";
import { STORE_WITNESS_REASONS } from "../../storage/admission/store-witness-reasons.js";
import { appendLocalDebug } from "../../storage/events/local-debug-log.js";
import { ignoreClosedStandardOutputs } from "../host/closed-terminal.js";

const buildRoot = new URL("../../../../", import.meta.url);
const errorTypes = new Set(["TypeError", "RangeError", "ReferenceError", "SyntaxError", "AggregateError", "Error", "UnknownCause"]);
const systemCodes = new Set(["EPIPE", "ERR_IPC_CHANNEL_CLOSED", "ERR_SQLITE_ERROR", "ERR_INVALID_STATE"]);
const shutdownErrorTypes = new Set([...errorTypes,
  "ArtifactReadClosureUnprovedError", "AuthoritySourceClosureUnprovedError", "AuthorityWriterBusyError", "BrowserLaunchUncertainError",
  "BrowserSessionClosureUnprovedError", "ChatGptDeliveryUncertainError", "ChatGptResourceClosureUnprovedError", "CloseProofDeadline",
  "CommandBrowserClosureError", "CredentialKeyCustodyError", "CredentialStoreCommitUncertainError", "NativeBrowserClosureUnprovedError",
  "ProfileBrowserClosureUnprovedError", "ProfileCustodyUnavailableError", "ProfileRestoreBrowserCustodyUnprovedError",
  "RuntimeCustodyUncertainError", "StorageBackupClosureUnprovedError", "StorageMaintenanceCustodyUnavailableError", "StoreWitnessRefused",
  "UncertainHostedBrowserLaunch", "UnprovedRetiredTargetError", "WorkerLaunchUncertainError", "WorkerLoginReleaseError",
  "WorkerPoolError", "WorkerSessionClosureUnprovedError",
]);
export const fileSystemCodes = [
  "EACCES", "EBUSY", "EDQUOT", "EEXIST", "EIO", "EISDIR", "EMFILE", "ENFILE",
  "ENOENT", "ENOMEM", "ENOSPC", "ENOTDIR", "ENOTEMPTY", "EPERM", "EROFS",
];
const helperReasons = [
  "authority-commit-publication-failed", "authority-observed-open-checkpoint-owner-unsupported", "authority-observed-open-read-write-required",
  "authority-writer-busy", "cause-error", "cause-err-invalid-state", "cause-err-ipc-channel-closed", "cause-err-sqlite-error", "cause-rangeerror",
  "cause-syntaxerror", "cause-typeerror", "cause-zoderror", "format-newer", "format-unsupported",
  "observation-changed", "profile-bound-authority-required", "profile-database-binding-mismatch", "profile-database-binding-required",
  "profile-database-identity-invalid", "profile-database-open-source-changed", "profile-machine-authority-required",
  "profile-parent-context-unavailable", "profile-runtime-authority-unavailable", "profile-storage-claim-changed",
  "profile-storage-claim-generation-changed", "profile-storage-claim-unavailable", "profile-storage-claim-unregistered",
  "profile-storage-root-disappeared", "runtime-admission", "runtime-control", "runtime-lifetime-installation-required", "runtime-lifetime-lock-transfer-invalid",
  "runtime-lifetime-required", "runtime-lifetime-workspace-invalid", "runtime-lifetime-workspace-unproved", "runtime-parent-channel-required",
  "runtime-parent-disconnected-before-lock", "witness-write-channel-failed", "witness-write-channel-required",
  "witness-write-owner-mismatch", "witness-write-profile-required",
  ...fileSystemCodes.map(code => `cause-${code.toLowerCase()}`),
  ...STORE_WITNESS_REASONS.map(reason => `stopped-store-witness-${reason}`),
];
const shutdownReasons = new Set([
  ...helperReasons,
  ...Object.keys(constants.signals).map(signal => `witness-write-exit-signal-${signal.toLowerCase()}`),
  "aggregate-cause", "authority-readonly-source-changed", "authority-source-closure-unproved", "cause-chain-truncated", "custody-unproved",
  "health-observation-stopped", "live-authority-identity-changed", "live-authority-identity-invalid",
  "log-writer-commit-timeout", "log-writer-exited-before-drain", "log-writer-failed",
  "log-writer-shutdown-timeout", "log-writer-startup-timeout", "log-writer-state-version-timeout",
  "profile-work-drain-unproved", "runtime-lifetime-child-close-unproved",
  "witness-write-admission-exited", "witness-write-admission-release-unproved",
  "witness-write-outcome-unknown", "witness-write-startup-timeout",
]);
const inventoryReasons = new Set(INVENTORY_CHECKS.flatMap(check =>
  INVENTORY_FILE_KINDS.map(kind => `unsafe-${check}-${kind}`)));
const numberedReason = /^(?:witness-write-exit-code-\d{1,3}|sqlite-errcode-\d{1,4})$/u;

function shutdownReason(reason: string): boolean {
  return shutdownReasons.has(reason) || numberedReason.test(reason);
}

function shutdownCode(code: string): boolean {
  return reportableCode(code) || code === "STORAGE_STOPPED_STORE_WITNESS_REFUSED" || fileSystemCodes.includes(code) || shutdownReason(code.toLowerCase().replaceAll("_", "-"));
}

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

export function workerExitCauses(error: unknown) {
  return serializeErrorCauses(error).map(({ name, code }) => ({ name, code }));
}

export function dashboardStopCauses(error: unknown) {
  try {
    return serializeTokenedErrorCauses(error).map(({ name, code, reason, stack, token }) => {
      if (name === "ProfileInventoryRefused" && inventoryReasons.has(reason)) return { name, code, origin: reason };
      return {
        name: shutdownErrorTypes.has(name) ? name : "Error",
        code: shutdownCode(code) ? code : "INTERNAL_FAILURE",
        origin: shutdownReason(reason) ? reason : token !== undefined && shutdownReason(token) ? token
          : stack.split("\n").slice(1).map(checkedSourceFrame).find(frame => frame !== undefined) ?? "cause-unavailable",
      };
    });
  } catch {
    return [{ name: "Error", code: "INTERNAL_FAILURE", origin: "cause-unavailable" }];
  }
}

function rejectionDetails(error: unknown): { message: string; stack?: string } {
  try {
    const causes = serializeErrorCauses(error);
    const labels: string[] = [], frames: string[] = [];
    for (const cause of causes) {
      const hasCode = cause.code !== "INTERNAL_FAILURE" && reportableCode(cause.code);
      const type = errorTypes.has(cause.name) ? cause.name : "Error";
      const inventory = cause.name === "ProfileInventoryRefused" && inventoryReasons.has(cause.reason);
      const label = inventory ? cause.reason : hasCode ? cause.code : type;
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
  ignoreClosedStandardOutputs();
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
