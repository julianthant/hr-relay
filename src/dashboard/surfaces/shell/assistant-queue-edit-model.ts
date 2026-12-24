import { useState } from "react";
import type { AssistantApprovalMode, AssistantTurnQueue } from "../../../models/dashboard/assistant.js";
import { useFullAccessAllowed, type ComposerSend, type ComposerValue } from "./composer-model.js";

type Item = AssistantTurnQueue["items"][number];
export type QueueEdit = Readonly<{ item: Item; queued: boolean }>;
type Ports = Readonly<{ save: (messageId: string, message: string) => Promise<boolean>; send: ComposerSend }>;
type Held = Readonly<{ chat: string; item: Item; text: string; boxApproval: AssistantApprovalMode; ended: boolean }>;

export function useQueueEdit(chat: string, items: readonly Item[], { save, send }: Ports) {
  const [last, setLast] = useState<Held>();
  const fullAccessAllowed = useFullAccessAllowed();
  if (!fullAccessAllowed && last?.boxApproval === "full-access") setLast({ ...last, boxApproval: "ask" });
  const held = last?.chat === chat ? last : undefined;
  const open = held?.ended === false ? held : undefined;
  const queued = open !== undefined && items.some(({ messageId }) => messageId === open.item.messageId);
  const edit: QueueEdit | undefined = open !== undefined && (queued || open.text !== open.item.message) ? { item: open.item, queued } : undefined;
  const end = () => setLast(current => current && { ...current, ended: true });
  const endUnchanged = (messageId: string, text: string) => setLast(current => current?.item.messageId === messageId && current.text === text ? { ...current, ended: true } : current);
  return {
    edit, end,
    returned: held !== undefined,
    boxApproval: held?.boxApproval,
    waiting: queued ? items.filter(({ messageId }) => messageId !== open.item.messageId) : items,
    begin: (item: Item, boxApproval: AssistantApprovalMode = held?.boxApproval ?? "ask") => setLast({ chat, item, text: item.message, boxApproval, ended: false }),
    change: (text: string) => setLast(current => current && { ...current, text }),
    submit: async ({ text, files, model, effort, approvalMode }: ComposerValue): Promise<boolean> => {
      if (edit === undefined) return false;
      const settled = queued ? await save(edit.item.messageId, text) : await send({ text, files, model, effort, approvalMode }, () => endUnchanged(edit.item.messageId, text));
      if (settled) end();
      return settled;
    },
  };
}
