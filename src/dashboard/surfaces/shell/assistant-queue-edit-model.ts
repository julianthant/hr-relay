import { useState } from "react";
import type { AssistantTurnQueue } from "../../../models/dashboard/assistant.js";
import type { ComposerValue } from "./composer-model.js";

type Item = AssistantTurnQueue["items"][number];
export type QueueEdit = Readonly<{ item: Item; queued: boolean }>;
type Ports = Readonly<{ save: (messageId: string, message: string) => Promise<boolean>; send: (value: ComposerValue) => Promise<boolean> }>;

export function useQueueEdit(items: readonly Item[], { save, send }: Ports) {
  const [editing, setEditing] = useState<{ readonly item: Item; readonly text: string } | "ended">();
  const held = editing === "ended" ? undefined : editing;
  const queued = held !== undefined && items.some(({ messageId }) => messageId === held.item.messageId);
  const edit: QueueEdit | undefined = held !== undefined && (queued || held.text !== held.item.message) ? { item: held.item, queued } : undefined;
  const end = () => setEditing("ended");
  return {
    edit, end,
    returned: editing !== undefined,
    waiting: queued ? items.filter(({ messageId }) => messageId !== held.item.messageId) : items,
    begin: (item: Item) => setEditing({ item, text: item.message }),
    change: (text: string) => setEditing(current => current === undefined || current === "ended" ? current : { ...current, text }),
    async submit({ text, files, model, effort, approvalMode }: ComposerValue): Promise<boolean> {
      if (edit === undefined) return false;
      const settled = queued ? await save(edit.item.messageId, text) : await send({ text, files, model, effort, approvalMode });
      if (settled) end();
      return settled;
    },
  };
}
