import { useRef, useState } from "react";
import type { AssistantApprovalMode, AssistantTurnQueue } from "../../../models/dashboard/assistant.js";
import { assistantSetupCommand } from "../assistant/assistant-model.js";
import { useFullAccessAllowed, type ComposerResult, type ComposerSend, type ComposerValue } from "./composer-model.js";

type Item = AssistantTurnQueue["items"][number];
type Draft = { item: Item; initialText: string };
export type QueueEdit = Draft & { queued: boolean; conflict: boolean };
type Ports = Readonly<{ save: (messageId: string, message: string) => Promise<boolean>; send: ComposerSend }>;
type Held = Draft & { boxApproval: AssistantApprovalMode; changed: boolean; ended?: boolean; confirmed?: string };

export function useQueueEdit(items: readonly Item[], { save, send }: Ports) {
  const [held, setHeld] = useState<Held>();
  const drafts = useRef(new Map<string, Draft>());
  const written = useRef("");
  if (!useFullAccessAllowed() && held?.boxApproval === "full-access") setHeld({ ...held, boxApproval: "ask" });
  const open = held?.ended ? undefined : held;
  const id = open?.item.messageId;
  const current = items.find(item => item.messageId === id);
  const conflict = current !== undefined && current.message !== open?.item.message;
  const edit = open && (current || open.changed) ? { ...open, queued: !!current, conflict } : undefined;
  const end = () => setHeld(last => last && last.item.messageId === id ? { ...last, ended: true } : last);
  return {
    edit, end,
    returned: !!held,
    boxApproval: held?.boxApproval,
    waiting: current ? items.filter(item => item !== current) : items,
    begin: (item: Item, boxApproval: AssistantApprovalMode = held?.boxApproval ?? "ask") => {
      if (open?.changed) drafts.current.set(open.item.messageId, { item: open.item, initialText: written.current });
      const draft = drafts.current.get(item.messageId);
      drafts.current.delete(item.messageId);
      written.current = draft?.initialText ?? item.message;
      setHeld({ item: draft?.item ?? item, initialText: written.current, changed: !!draft, boxApproval });
    },
    change: (text: string) => {
      written.current = text;
      setHeld(last => last && last.changed !== (text !== last.item.message) ? { ...last, changed: !last.changed } : last);
    },
    submit: async ({ text, files, model, effort, approvalMode }: ComposerValue): Promise<ComposerResult> => {
      if (!edit) return "stopped";
      if (conflict && open?.confirmed !== current.message) {
        setHeld({ ...edit, confirmed: current.message });
        return "stopped";
      }
      const finish = () => { if (written.current === text) end(); };
      if (current) {
        if (!await save(current.messageId, text)) return "stopped";
        end();
        return "settled";
      }
      const result = await send({ text, files, model, effort, approvalMode }, assistantSetupCommand(text) ? undefined : finish);
      if (result === "settled") end();
      return result;
    },
  };
}
