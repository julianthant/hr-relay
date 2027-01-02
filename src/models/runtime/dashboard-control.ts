import { z } from "zod";

export const DashboardStopSchema = z.strictObject({ type: z.literal("relay-dashboard-stop") });
export const DashboardStoppedSchema = z.strictObject({
  type: z.literal("relay-dashboard-stopped"),
  state: z.enum(["clean", "backup-unavailable"]),
});
export const BackendCauseSchema = z.strictObject({
  name: z.enum(["Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "AggregateError", "ZodError",
    "BuildIdError", "FixedLayoutRefusedError", "WindowsPrivatePathError", "RuntimeAlreadyRunningError",
    "RuntimeLifetimeLockReleasedError", "ApplicationDataWorkspaceRefusedError", "AbortError", "StorageMaintenanceCustodyUnavailableError"]),
  code: z.union([z.int().min(0).max(255), z.enum(["EACCES", "EADDRINUSE", "EADDRNOTAVAIL", "EBUSY", "EEXIST", "EINVAL", "EIO", "EISDIR", "ELOOP", "EMFILE",
    "ENFILE", "ENOENT", "ENOMEM", "ENOSPC", "ENOTDIR", "EPERM", "EPIPE", "EROFS", "ETIMEDOUT", "UNKNOWN", "MODULE_NOT_FOUND",
    "ERR_DLOPEN_FAILED", "ERR_MODULE_NOT_FOUND", "ERR_INVALID_ARG_TYPE", "ERR_INVALID_STATE", "ERR_SQLITE_ERROR",
    "ERR_PACKAGE_PATH_NOT_EXPORTED", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", "ERR_IPC_CHANNEL_CLOSED", "ERR_IPC_DISCONNECTED",
    "relay-build-id-unavailable", "relay-build-id-dependency-unresolved", "relay-build-changed-under-running-app",
    "RUNTIME_LIFETIME_LOCK_RELEASED", "STORAGE_MAINTENANCE_CUSTODY_UNAVAILABLE",
    "APPLICATION_DATA_WORKSPACE_REFUSED", "STORAGE_FIXED_LAYOUT_REFUSED", "WINDOWS_PRIVATE_PATH_REFUSED", "RUNTIME_ALREADY_RUNNING"])]).optional(),
  detail: z.enum(["host-display-probe-failed", "command-stopped", "directory-integrity", "native-open-failed", "native-ancestry-unsafe",
    "native-ntfs-required", "native-reparse-refused", "native-security-query-failed", "native-identity-query-failed",
    "native-path-identity-changed", "native-creation-parent-unsafe", "native-creation-security-failed", "native-directory-creation-failed",
    "native-node-identity-mapping-unproved", "unsupported-ace", "unsupported-access-mask", "native-null-dacl"]).optional(),
  message: z.enum(["fixed-layout-directory-unsafe", "fixed-layout-directory-invalid", "fixed-layout-parent-missing",
    "fixed-layout-target-membership-unknown", "fixed-layout-target-established-missing-control", "fixed-layout-source-established-missing-control",
    "fixed-layout-source-target-equal", "fixed-layout-startup-recovery-required", "host-display-probe-failed",
    "runtime-lifetime-workspace-invalid", "runtime-lifetime-workspace-unproved", "runtime-lifetime-required",
    "runtime-module-aliased", "runtime-module-mismatch", "runtime-native-missing", "runtime-native-changed", "runtime-native-mismatch",
    "private-directory-unsafe", "private-directory-already-exists", "windows-root-protected-process", "windows-root-unproved",
    "windows-root-busy", "windows-root-command", "windows-root-changed"]).optional(),
});
export const DashboardFailedSchema = z.strictObject({
  type: z.literal("relay-dashboard-failed"), reason: z.string().min(1).max(1024),
  causes: z.array(BackendCauseSchema).max(4).optional(),
});

export const UNREADABLE_SAVE_QUIT_EFFECT = "If you quit, Relay cannot open this workspace again until the record is repaired.";

export function unreadableSaveMessage(action: "quit" | "delete your account" | "open the workspace" | "resume the run", runId: string): string {
  return `Could not ${action}. The save record for run ${runId} is damaged.`;
}
