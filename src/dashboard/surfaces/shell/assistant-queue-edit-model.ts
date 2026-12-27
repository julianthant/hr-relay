import { useRef, useState } from "react";
import type { AssistantApprovalMode, AssistantTurnQueue } from "../../../models/dashboard/assistant.js";
import { assistantSetupCommand } from "../assistant/assistant-model.js";
import { createSessionDraft, useFullAccessAllowed, type ComposerDraftPort, type ComposerReceipt, type ComposerResult, type ComposerSend, type ComposerValue } from "./composer-model.js";

type Item = AssistantTurnQueue["items"][number];
type Draft = { item: Item; draft: ComposerDraftPort };
export type QueueEdit = Draft & { queued: boolean; conflict: boolean };
type Ports = Readonly<{ save: (messageId: string, message: string) => Promise<boolean>; send: ComposerSend }>;
type Held = Draft & { boxApproval: AssistantApprovalMode; changed: boolean; ended?: boolean; confirmed?: string };

export function useQueueEdit(items: readonly Item[], { save, send }: Ports) {
  const [held, setHeld] = useState<Held>();
  const drafts = useRef(new Map<string, Draft>());
  if (!useFullAccessAllowed() && held?.boxApproval === "full-access") setHeld({ ...held, boxApproval: "ask" });
  const open = held?.ended ? undefined : held;
  const id = open?.item.messageId;
  const current = items.find(item => item.messageId === id);
  const conflict = current !== undefined && current.message !== open?.item.message;
  const edit = open && (current || open.changed) ? { ...open, queued: !!current, conflict } : undefined;
  const end = () => setHeld(last => last && last.draft === open?.draft ? { ...last, ended: true } : last);
  return {
    edit, end,
    returned: !!held,
    boxApproval: held?.boxApproval,
    waiting: current ? items.filter(item => item !== current) : items,
    begin: (item: Item, boxApproval: AssistantApprovalMode = held?.boxApproval ?? "ask") => {
      if (open?.changed) drafts.current.set(open.item.messageId, { item: open.item, draft: open.draft });
      const saved = drafts.current.get(item.messageId);
      drafts.current.delete(item.messageId);
      const draft: ComposerDraftPort = saved?.draft ?? createSessionDraft(item.message, (_, settled) => {
        if (!settled) return;
        if (drafts.current.get(item.messageId)?.draft === draft) drafts.current.delete(item.messageId);
        setHeld(last => last && last.draft === draft ? { ...last, ended: true } : last);
      });
      setHeld({ item: saved?.item ?? item, draft, changed: !!saved, boxApproval });
    },
    change: (text: string) => {
      setHeld(last => last && last.changed !== (text !== last.item.message) ? { ...last, changed: !last.changed } : last);
    },
    submit: async ({ text, files, model, effort, approvalMode }: ComposerValue, received?: ComposerReceipt): Promise<ComposerResult> => {
      if (!edit) return "stopped";
      if (conflict && open?.confirmed !== current.message) {
        setHeld({ ...edit, confirmed: current.message });
        return "stopped";
      }
      if (current) {
        if (!await save(current.messageId, text)) return "stopped";
        end();
        return "settled";
      }
      return send({ text, files, model, effort, approvalMode }, assistantSetupCommand(text) ? undefined : received);
    },
  };
}
