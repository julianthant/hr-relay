import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";

export type CleanupCode = "RUN_CRASH_RESOURCES_RELEASED" | "RUN_STALE_QUEUE_CANCELLED" | "RUN_CRASH_WRITE_UNRESOLVED" | "RUN_CRASH_BEFORE_SAVE" | "RUN_SIGN_IN_HOLD_CANCELLED"
  | "RUN_STOPPED_WRITE_RECOVERY_UNPROVED" | "RUN_WRITE_AUDIT_MISMATCH";

export function appendRecoveryNotification(repositories: AuthorityRepositories, code: CleanupCode, identity: unknown, { now, runId }: { now: string; runId?: string | undefined }): void {
  const fingerprint = sha256Hex(canonicalJsonStringify({ code, identity }));
  if (repositories.notifications.findByDedupe(LOCAL_OPERATOR_ACTOR_ID, fingerprint) !== undefined) return;
  repositories.notifications.create({ notificationId: lifecycleCommandId("startup-notification", fingerprint),
    actorId: LOCAL_OPERATOR_ACTOR_ID, dedupeFingerprint: fingerprint, trigger: "storage", channel: "ping", status: "unread",
    snooze: { state: "not-snoozed" }, title: code, summary: ERROR_CATALOG[code].text,
    links: runId === undefined ? [{ kind: "storage", diagnosticFingerprint: fingerprint }] : [{ kind: "run", runId }],
    count: 1, lastSeenAt: now, version: 1, createdAt: now, updatedAt: now });
}
