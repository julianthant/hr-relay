import type { NotificationWire } from "../../models/dashboard/notification-wire.js";

type NoticeContext = Extract<NotificationWire, { kind: "notification" }>["context"];

const storageDetails = {
  "disk-space": "Relay checked free disk space and found it low.",
  "wal-growth": "Relay found its database log growing and compacted it.",
  "integrity-check": "Relay checked its saved data and found a problem; it uses its last good backup.",
  "backup": "Relay found a backup it could not verify and made a fresh one.",
  "outbox-stalled": "Relay found a stalled save queue and restarted it.",
  "lease-stalled": "Relay found a stalled session lock and released it.",
} as const;

export const storageNoticeDetail = (context: NoticeContext): string | undefined => context.state === "storage" ? storageDetails[context.concern] : undefined;
