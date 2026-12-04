import { NotificationRecordSchema } from "../../../../../src/models/notifications/notifications.js";
import { NotificationProjectionSchema, NotificationTriggerEventSchema } from "../../../../../src/rules/notifications/notification-triggers.js";
import { DashboardStreamEnvelopeSchema } from "../../../../../src/models/dashboard/subscription.js";
import { decidableLeaves } from "./schema-leaves.js";
import type { LeafOrigin, RedactionSurface, SurfaceLeafOrigin } from "./surface-contract.js";

export const notificationCatalog: {
  readonly surfaces: {
    readonly durableInbox: readonly RedactionSurface[];
    readonly osDelivery: readonly RedactionSurface[];
  };
  readonly origins: {
    readonly publication: readonly SurfaceLeafOrigin[];
    readonly streamedInbox: readonly SurfaceLeafOrigin[];
    readonly osTrigger: readonly SurfaceLeafOrigin[];
    readonly durableInbox: readonly SurfaceLeafOrigin[];
    readonly osProjection: readonly SurfaceLeafOrigin[];
  };
} = {
  surfaces: {
    durableInbox: [
      { id: "durable/notification-record", egress: "durable-authority", module: "src/models/notifications/notifications.ts", schema: NotificationRecordSchema },
    ],
    osDelivery: [
      { id: "os/notification-projection", egress: "os-notification", module: "src/rules/notifications/notification-triggers.ts", schema: NotificationProjectionSchema },
      { id: "os/notification-trigger-event", egress: "os-notification", module: "src/rules/notifications/notification-triggers.ts", schema: NotificationTriggerEventSchema },
    ],
  },
  origins: {
    publication: [
      { surface: "wire/stream-envelope", path: "publication.notification.context.subject", origin: "captured-hr-value" },
      { surface: "wire/stream-envelope", path: "publication.notification.context.workflow", origin: "repository-authored" },
      { surface: "wire/stream-envelope", path: "publication.notification.summary", origin: "repository-authored" },
      { surface: "wire/stream-envelope", path: "publication.notification.title", origin: "repository-authored" },
    ],
    streamedInbox: [
      { surface: "wire/stream-envelope", path: "rows[].value.value[].context.subject", origin: "captured-hr-value" },
      { surface: "wire/stream-envelope", path: "rows[].value.value[].context.workflow", origin: "repository-authored" },
    ],
    osTrigger: [
      { surface: "os/notification-trigger-event", path: "summary", origin: "repository-authored" },
    ],
    durableInbox: [
      { surface: "durable/notification-record", path: "summary", origin: "repository-authored" },
      { surface: "durable/notification-record", path: "title", origin: "repository-authored" },
    ],
    osProjection: [
      { surface: "os/notification-projection", path: "summary", origin: "repository-authored" },
      { surface: "os/notification-projection", path: "title", origin: "repository-authored" },
    ],
  },
};

/** A publication's `listed` row is the notification wire its `publication.notification` is, and its `target` is what
 * `GET /notifications/{id}/target` serves: a recovery or command result carries the command request and result it names. */
export function publicationLeafOrigins(routeOrigins: readonly SurfaceLeafOrigin[]): readonly SurfaceLeafOrigin[] {
  const carried = new Set(decidableLeaves(DashboardStreamEnvelopeSchema).map(({ path }) => path));
  const listed = routeOrigins.flatMap(entry => entry.surface === "wire/stream-envelope" && entry.path.startsWith("publication.notification.")
    ? [{ ...entry, path: `listed.${entry.path.slice("publication.notification.".length)}` }] : []);
  const target: readonly (readonly [string, LeafOrigin])[] = [
    ["days", "repository-authored"],
    ["request.reason", "operator-authored"],
    ["request.payload.reason", "operator-authored"],
    ["request.payload.patch", "operator-authored"],
    ["request.payload.displayName", "operator-authored"],
    ["request.payload.correctedValue", "captured-hr-value"],
    ["request.payload.entries.ucpathPassword.set", "protected-value"],
    ["request.payload.entries.ucpathUserId.set", "protected-value"],
    ["request.payload.fields.answers[].raw", "captured-hr-value"],
    ["request.payload.fields.answers[].reason", "captured-hr-value"],
    ["request.payload.fields.answers[].value", "captured-hr-value"],
    ["request.payload.ocrApproval.selectedRecordIds[]", "repository-authored"],
    ["request.payload.result.value", "captured-hr-value"],
    ["request.payload.rowId", "captured-hr-value"],
    ["request.payload.sheet", "captured-hr-value"],
    ["request.payload.sheetId", "captured-hr-value"],
    ["request.target.key", "captured-hr-value"],
    ["request.target.typeId", "captured-hr-value"],
    ["request.target.libraryId", "repository-authored"],
    ["request.target.operationId", "repository-authored"],
    ["result.entries", "protected-value"],
    ["result.message", "captured-hr-value"],
    ["result.workerStartup.detail", "external-text"],
    ["result.workerStartup.message", "repository-authored"],
    ["results[].detail", "repository-authored"],
    ["results[].workerStartup.detail", "external-text"],
    ["results[].workerStartup.message", "repository-authored"],
  ];
  return [...listed, ...target.map(([path, origin]) => ({ surface: "wire/stream-envelope", path: `target.${path}`, origin }))]
    .filter(entry => carried.has(entry.path));
}
