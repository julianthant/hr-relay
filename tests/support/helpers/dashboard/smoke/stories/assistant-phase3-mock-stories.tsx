import { useEffect, useState } from "react";
import "../../../../../../src/dashboard/surfaces/shell/assistant-panel.css";
import { useToasts } from "../../../../../../src/dashboard/ds/primitives/toast-model.js";
import { LogPanel } from "../../../../../../src/dashboard/surfaces/run-detail/log-panel.js";
import { AssistantReplyParts } from "../../../../../../src/dashboard/surfaces/assistant/assistant-reply-parts.js";
import "../../../../../../src/dashboard/surfaces/assistant/assistant-reply-parts.css";
import { logTimelineSample } from "../../../../fixtures/dashboard/log-preview/log-fixture.js";
import { decisionSteps, exampleDecision, withInlineCaptures } from "../../../../fixtures/dashboard/run-panel-story-fixtures.js";
import { AssistantReplyPartsSchema, AssistantSessionViewSchema, type AssistantDataTarget, type AssistantInline, type AssistantSessionView } from "../../../../../../src/models/dashboard/assistant.js";
import type { ReplyProposal } from "../../../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js";
import type { LogDecision } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-decision-model.js";
import { DecisionAnswerWireSchema } from "../../../../../../src/models/dashboard/run-decision.js";
import { defineSurface, type Story } from "../story-catalogue.js";
import { StoryFrame } from "./story-frame.js";

const noop = () => undefined;
const RUN = "00000000-0000-4000-8000-0000000000d1";
const TARGET: AssistantDataTarget = { kind: "queue", query: { q: "T01234567", scope: "all", facets: {} } };

const plain = (text: string): AssistantInline => ({ kind: "plain", text });
const bold = (text: string): AssistantInline => ({ kind: "bold", text });
const value = (text: string, previous?: string): AssistantInline => ({ kind: "value", value: text, ...(previous === undefined ? {} : { previous }) });
const link = (label: string): AssistantInline => ({ kind: "link", label, target: TARGET });
const say = (...runs: AssistantInline[]) => ({ kind: "text", runs });
const list = (...items: AssistantInline[][]) => ({ kind: "bullets", items });

const PANEL = '[aria-label="Relay assistant"]';
function view(state: AssistantSessionView["state"], label: string, meta: string): AssistantSessionView {
  const stop = state === "running" ? { runId: RUN, descriptor: { kind: "command", key: "cancel", command: "cancel", label: "Cancel", expectedVersion: 1, intent: "destructive", placement: ["footer"] } } : null;
  return AssistantSessionViewSchema.parse({ runId: RUN, rowRevision: 1, label, meta, state, stop });
}

function reply(title: string, authored: readonly unknown[], session?: AssistantSessionView, proposal?: ReplyProposal): Story {
  const parts = AssistantReplyPartsSchema.parse(authored);
  return { title, ready: PANEL, render: () => <StoryFrame>
    <div className="ml-auto flex min-h-0 w-[30rem] max-w-full flex-1 flex-col border-l border-ui-stroke">
      <section id="hub-panel-assistant" className="hub-assistant-panel" aria-label="Relay assistant"><div className="hub-panel-content"><div className="hub-thread-wrap"><div className="hub-transcript">
        <AssistantReplyParts parts={parts} proposal={proposal} sessions={session && new Map([[RUN, session]])} onOpen={noop} onStop={noop} />
      </div></div></div></section>
    </div>
  </StoryFrame> };
}

const ask = say(plain("Reply yes to answer ‘Saved in UCPath’."));
const EVIDENCE = {
  "bullets": reply("A proposal citing its check run in bullets", [
    list([plain("UCPath shows T01234567 saved 11/28. "), link("Check in UCPath")]), ask], undefined, { from: 0, state: "open" }),
};
const NO_PROOF = {
  "bullets": reply("A proposal with no proof, in bullets", [say(plain("Cannot answer 'Saved in UCPath' for "), bold("Sample, Avery"), plain(" yet.")),
    list([plain("No UCPath check has run for this person today")], [plain("Nothing saved is recorded")]), say(plain("Reply yes to run Check in UCPath."))]),
};
const CONFLICT = {
  "bullets": reply("A proposal whose proof conflicts, in bullets", [say(plain("Proof conflicts for "), bold("Sample, Avery"), plain(". Not answering 'Saved in UCPath'.")),
    list([plain("The run says saved "), value("11/28")], [plain("UCPath shows saved "), value("11/21"), plain(" · "), link("Check in UCPath · 09:31")]), say(plain("Tell me whether to rerun the check or answer anyway."))]),
};

const CHECK = ["Check in UCPath", "Person Lookup · Sample, Avery"] as const;
const CHIP = {
  running: reply("Check in UCPath running", [{ kind: "session", runId: RUN, label: "Checking UCPath…", meta: CHECK[1] }], view("running", "Checking UCPath…", CHECK[1])),
  finished: reply("Check in UCPath finished", [{ kind: "session", runId: RUN, label: "Checking UCPath…", meta: CHECK[1] }], view("done", "Checked UCPath", CHECK[1])),
  failed: reply("Check in UCPath failed", [{ kind: "session", runId: RUN, label: "Checking UCPath…", meta: CHECK[1] }], view("failed", "UCPath check failed", CHECK[1])),
};

const answered: LogDecision = { ...exampleDecision("parked"),
  answered: DecisionAnswerWireSchema.parse({
    optionId: "saved", label: "Saved in UCPath", at: "2026-11-28T17:31:05.000Z",
    actor: { kind: "assistant", onBehalfOf: { name: "Sam Rivera" } },
    evidence: { runId: RUN, day: "2026-11-28" },
  }),
};
function Logs() {
  return <StoryFrame><main className="flex min-h-0 flex-1 flex-col"><div className="dashboard-panel-columns"><div className="dashboard-queue-column" /><div className="dashboard-log-column">
    <LogPanel title="Sample, Avery" steps={withInlineCaptures(decisionSteps("run-decision-entry", answered))} timeline={logTimelineSample("waiting")} onDecision={noop} onCancelRun={noop} body={{ initialStepId: "run-decision" }} />
  </div></div></main></StoryFrame>;
}
const ANSWERED = { below: { title: "An assistant answer with a link to the check run", ready: "p[data-answered] a", render: () => <Logs /> } satisfies Story };

type ToastInput = Parameters<ReturnType<typeof useToasts>["toast"]>[0];
function ToastOnMount({ toast }: { toast: ToastInput }) {
  const { toast: raise } = useToasts();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  useEffect(() => { if (mounted) raise(toast); }, [raise, toast, mounted]);
  return null;
}
const toast = (title: string, input: ToastInput): Story => ({ title, ready: `text=/^${String(input.title)}/`, render: () => <StoryFrame><ToastOnMount toast={input} /></StoryFrame> });
const WATCHER = {
  finished: toast("A watcher toast: check finished", { tone: "success", title: "Check in UCPath finished", description: "Sample, Avery · T01234567 saved 11/28" }),
  failed: toast("A watcher toast: check failed", { tone: "danger", title: "Check in UCPath failed", description: "Sample, Avery · UCPath signed this browser out", duration: 6000 }),
  "needs-you": toast("A watcher toast: check needs you", { tone: "warning", title: "Check in UCPath needs you", description: "Sample, Avery · sign in again to continue" }),
};

const CHAT = {
  finished: reply("The chat line for a finished check", [say(plain("Check in UCPath finished for "), link("Sample, Avery"), plain(": "), value("T01234567"), plain(" saved "), value("11/28"), plain("."))]),
  failed: reply("The chat line for a failed check", [say(plain("Check in UCPath "), { kind: "failure", code: "ASSISTANT_HISTORY_UNAVAILABLE", text: "Failed" }, plain(" for "), link("Sample, Avery"), plain(": UCPath signed this browser out."))]),
  "needs-you": reply("The chat line for a check that needs you", [say(plain("Check in UCPath needs you for "), link("Sample, Avery"), plain(": sign in to UCPath again, then say continue."))]),
};

export const ASSISTANT_PHASE3_MOCK_STORIES = defineSurface("assistant-phase3-mock", { evidence: EVIDENCE, "no-proof": NO_PROOF, conflict: CONFLICT, chip: CHIP, answered: ANSWERED, watcher: WATCHER, chat: CHAT });
