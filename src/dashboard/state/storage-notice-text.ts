import type { NotificationWire } from "../../models/dashboard/notification-wire.js";

type NoticeContext = Extract<NotificationWire, { kind: "notification" }>["context"];

const storageDetails = {
  "disk-space": "Free disk space was low.",
  "wal-growth": "Relay compacted its growing database log.",
  "integrity-check": "Relay found a problem and used a backup.",
  "backup": "Relay made a fresh backup.",
  "outbox-stalled": "Relay restarted a stalled save queue.",
  "lease-stalled": "Relay released a stalled session lock.",
} as const;

export const storageNoticeDetail = (context: NoticeContext): string | undefined => context.state === "storage" ? storageDetails[context.concern] : undefined;
