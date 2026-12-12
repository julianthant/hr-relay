import { z } from "zod";
import { NotificationTriggerEventSchema } from "../../../../rules/notifications/notification-triggers.js";
import { ActorIdSchema, FingerprintSchema, IsoInstantSchema, LOCAL_OPERATOR_ACTOR_ID, NotificationIdSchema } from "../../../../rules/identity/ids.js";
import { NotificationWireSchema } from "../../../../models/dashboard/notification-wire.js";
import { NotificationCollectionOperationSchema, NotificationCollectionTargetSchema, type NotificationCollectionOperation } from "../../../../models/notifications/notifications.js";
import { NotificationTargetSchema } from "../../../../models/notifications/notification-target.js";
import type { ReadModel } from "../../../storage/sqlite/read-model/read-model.js";
import type { NotificationSourceRead } from "../../../runs/notifications/observation.js";

const NotificationSourceReadSchema = z.strictObject({
  observations: z.array(z.strictObject({ event: NotificationTriggerEventSchema,
    source: z.strictObject({ identity: FingerprintSchema, occurredAt: IsoInstantSchema }) })),
  diagnostics: z.array(z.literal("NOTIFICATION_RECEIPT_MISSING")),
});

const ViewSchema = z.strictObject({
  sources: NotificationSourceReadSchema,
  list: z.array(NotificationWireSchema),
  targets: z.array(z.tuple([NotificationIdSchema, NotificationTargetSchema])),
  collections: z.array(z.tuple([NotificationCollectionOperationSchema, NotificationCollectionTargetSchema])),
});

const decoded = new WeakMap<ReadModel, { body: string; view: z.infer<typeof ViewSchema> }>();

export async function openNotifications(model: ReadModel, signal?: AbortSignal) {
  const owner = new AbortController();
  const deadline = AbortSignal.timeout(10_000);
  try {
    const read = AbortSignal.any(signal === undefined ? [owner.signal, deadline] : [owner.signal, deadline, signal]);
    const openView = model.open.bind(model, "notifications");
    const body = await openView(read);
    const prior = decoded.get(model);
    if (prior?.body === body) return prior.view;
    const view = ViewSchema.parse(JSON.parse(body));
    decoded.set(model, { body, view });
    return view;
  } finally { owner.abort(); }
}

export function notificationReadsOnModel(model: ReadModel, assertCurrent: () => void) {
  const view = (actor: string, signal?: AbortSignal) => {
    if (ActorIdSchema.parse(actor) !== LOCAL_OPERATOR_ACTOR_ID) throw new Error("notification-model-wrong-actor");
    return openNotifications(model, signal);
  };
  return {
    list: async (actor: string, signal?: AbortSignal) => JSON.stringify((await view(actor, signal)).list),
    collection: async (actor: string, operation: NotificationCollectionOperation) => {
      assertCurrent();
      const match = (await view(actor)).collections.find(([op]) => op === operation);
      if (match === undefined) throw new Error("notification-model-collection-missing");
      assertCurrent();
      return JSON.stringify(match[1]);
    },
    target: async (id: string, actor: string) => {
      const notificationId = NotificationIdSchema.parse(id);
      const match = (await view(actor)).targets.find(([key]) => key === notificationId);
      return JSON.stringify(match?.[1] ?? { kind: "refused", reason: "notification-unavailable" });
    },
  };
}

export function createModelNotificationSourceReader(model: ReadModel, signal?: AbortSignal): () => Promise<NotificationSourceRead> {
  let previous: z.infer<typeof ViewSchema> | undefined;
  return async () => {
    const view = await openNotifications(model, signal);
    if (previous === view) return { observations: [], diagnostics: view.sources.diagnostics };
    previous = view;
    return view.sources;
  };
}
