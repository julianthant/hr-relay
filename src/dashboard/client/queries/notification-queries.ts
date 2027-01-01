import { NotificationWireSchema, type NotificationWire } from "../../../models/dashboard/notification-wire.js";
import { z } from "zod";
import { NotificationIdSchema } from "../../../rules/identity/ids.js";
import { NotificationTargetSchema, type NotificationTarget } from "../../../models/notifications/notification-target.js";
import { parseOrThrow } from "./query-parse.js";
import type { DashboardTransport } from "../transport.js";
export interface NotificationQueries {
  notificationSnapshot(): Promise<readonly NotificationWire[]>;
  notificationTarget(id: string, signal?: AbortSignal): Promise<NotificationTarget>;
}
export function createNotificationQueries(transport: DashboardTransport): NotificationQueries {
  return Object.freeze({
    async notificationSnapshot() { return parseOrThrow(z.array(NotificationWireSchema), "GET notifications", await transport.requestJson("/api/v1/notifications")); },
    async notificationTarget(id: string, signal?: AbortSignal) {
      const path = `/api/v1/notifications/${NotificationIdSchema.parse(id)}/target`;
      return parseOrThrow(NotificationTargetSchema, "GET notification target", await transport.requestJson(path, signal === undefined ? undefined : { signal }));
    },
  });
}
