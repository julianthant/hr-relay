import { z } from "zod";
import { NotificationTriggerEventSchema } from "../../../../rules/notifications/notification-triggers.js";
import { ActorIdSchema, FingerprintSchema, IsoInstantSchema, LOCAL_OPERATOR_ACTOR_ID, NotificationIdSchema } from "../../../../rules/identity/ids.js";
import { NotificationWireSchema } from "../../../../models/dashboard/notification-wire.js";
import type { NotificationCollectionOperation } from "../../../../models/notifications/notifications.js";
import type { NotificationKey } from "../../../storage/sqlite/read-model/model-protocol.js";
import type { ReadModel } from "../../../storage/sqlite/read-model/read-model.js";
import type { NotificationSourceRead } from "../../../runs/notifications/observation.js";

const NotificationSourceReadSchema = z.strictObject({
  publicationSeq: z.int().nonnegative(),
  observations: z.array(z.strictObject({ event: NotificationTriggerEventSchema,
    source: z.strictObject({ identity: FingerprintSchema, occurredAt: IsoInstantSchema }) })),
  diagnostics: z.array(z.literal("NOTIFICATION_RECEIPT_MISSING")),
}).transform(({ observations, diagnostics }) => ({ observations, diagnostics }));

function sectionReader<T>(key: "notifications" | "notification-list", schema: z.ZodType<T>) {
  const decoded = new WeakMap<ReadModel, { body: string; view: T }>();
  return async (model: ReadModel, signal?: AbortSignal) => {
    const { body, position } = await openNotificationView(model, key, signal);
    const prior = decoded.get(model);
    if (prior?.body === body) return { view: prior.view, position };
    const view = schema.parse(JSON.parse(body));
    decoded.set(model, { body, view });
    return { view, position };
  };
}

export async function openNotificationView(model: ReadModel, key: NotificationKey, signal?: AbortSignal) {
  const owner = new AbortController();
  const deadline = AbortSignal.timeout(10_000);
  try {
    const read = AbortSignal.any(signal === undefined ? [owner.signal, deadline] : [owner.signal, deadline, signal]);
    const openView = model.open.bind(model, key);
    const body = await openView(read);
    const rendered = key === "notification-list" || key.startsWith("notification-publication:") ? model.body(key) : undefined;
    const position = rendered?.body === body ? { generation: rendered.generation, seq: rendered.seq } : undefined;
    return { body, position };
  } finally { owner.abort(); }
}

async function openNotificationBody(model: ReadModel, key: NotificationKey, signal?: AbortSignal) {
  return (await openNotificationView(model, key, signal)).body;
}

const readNotifications = sectionReader("notifications", NotificationSourceReadSchema);
const readList = sectionReader("notification-list", z.array(NotificationWireSchema));

export async function openNotifications(model: ReadModel, signal?: AbortSignal) {
  return (await readNotifications(model, signal)).view;
}

export async function openNotificationList(model: ReadModel, signal?: AbortSignal) {
  return (await readList(model, signal)).view;
}

export async function openPositionedNotificationList(model: ReadModel, signal?: AbortSignal) {
  const { view: rows, position } = await readList(model, signal);
  return { rows, position };
}

export function notificationReadsOnModel(model: ReadModel, assertCurrent: () => void) {
  const view = (actor: string, key: NotificationKey, signal?: AbortSignal) => {
    if (ActorIdSchema.parse(actor) !== LOCAL_OPERATOR_ACTOR_ID) throw new Error("notification-model-wrong-actor");
    return openNotificationBody(model, key, signal);
  };
  return {
    list: (actor: string, signal?: AbortSignal) => view(actor, "notification-list", signal),
    collection: async (actor: string, operation: NotificationCollectionOperation) => {
      assertCurrent();
      const body = await view(actor, `notification-collection:${operation}`);
      assertCurrent();
      return body;
    },
    target: (id: string, actor: string) => view(actor, `notification-target:${NotificationIdSchema.parse(id)}`),
  };
}

export function createModelNotificationSourceReader(model: ReadModel, signal?: AbortSignal): () => Promise<NotificationSourceRead> {
  let previous: NotificationSourceRead | undefined;
  return async () => {
    const view = await openNotifications(model, signal);
    if (previous === view) return { observations: [], diagnostics: view.diagnostics };
    previous = view;
    return view;
  };
}
