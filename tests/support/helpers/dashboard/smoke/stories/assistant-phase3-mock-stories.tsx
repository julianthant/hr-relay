/** Assistant phase 3 mock frames for the operator's pick: evidence in a proposal, a reply with no proof or conflicting proof, the answered line in Logs,
 * the Check in UCPath session chip, watcher toasts and the matching chat lines. Real reply parts, panel CSS, Logs and toasts on synthetic fixtures. */
import { useEffect, useState } from "react";
import "../../../../../../src/dashboard/surfaces/shell/assistant-panel.css";
import { useToasts } from "../../../../../../src/dashboard/ds/ui.js";
import { LogPanel } from "../../../../../../src/dashboard/surfaces/run-detail/log-panel.js";
import { AssistantReplyParts } from "../../../../../../src/dashboard/surfaces/assistant/assistant-reply-parts.js";
import "../../../../../../src/dashboard/surfaces/assistant/assistant-reply-parts.css";
import { logTimelineSample } from "../../../../fixtures/dashboard/log-preview/log-fixture.js";
import { decisionSteps, exampleDecision, withInlineCaptures } from "../../../../fixtures/dashboard/run-panel-story-fixtures.js";
import { AssistantReplyPartsSchema, AssistantSessionViewSchema, type AssistantDataTarget, type AssistantInline, type AssistantSessionView } from "../../../../../../src/models/dashboard/assistant.js";
import type { LogDecision } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-decision-model.js";
import { IsoInstantSchema } from "../../../../../../src/rules/identity/ids.js";
import { defineSurface, type Story } from "../story-catalogue.js";
import { StoryFrame } from "./story-frame.js";

const noop = () => undefined;
const ID = "00000000-0000-4000-8000-0000000000c1";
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

/** Parts in the shipped panel's 480px, dark theme. */
function reply(title: string, authored: readonly unknown[], session?: AssistantSessionView): Story {
  const parts = AssistantReplyPartsSchema.parse(authored);
  return { title, ready: PANEL, render: () => <StoryFrame>
    <div className="ml-auto flex min-h-0 w-[30rem] max-w-full flex-1 flex-col border-l border-ui-stroke">
      <section id="hub-panel-assistant" className="hub-assistant-panel" aria-label="Relay assistant"><div className="hub-panel-content"><div className="hub-thread-wrap"><div className="hub-transcript">
        <AssistantReplyParts parts={parts} sessions={session && new Map([[RUN, session]])} onOpen={noop} onStop={noop} />
      </div></div></div></section>
    </div>
  </StoryFrame> };
}

const ask = say(plain("Reply yes to answer 'Saved in UCPath'."));
// Evidence: the check run's proof, as one sentence or as bullets.
const EVIDENCE = {
  "sentence": reply("A proposal citing its check run in one sentence", [say(plain("UCPath shows "), value("T01234567"), plain(" saved "), value("11/28"), plain(" ("), link("check run"), plain("). Reply yes to answer 'Saved in UCPath'."))]),
  "bullets": reply("A proposal citing its check run in bullets", [say(plain("Answer 'Saved in UCPath' for "), bold("Sample, Avery"), plain("?")),
    list([plain("UCPath shows "), value("T01234567"), plain(" saved "), value("11/28")], [plain("Proof: "), link("Check in UCPath · 09:31")]), ask]),
};
const NO_PROOF = {
  "sentence": reply("A proposal with no proof, in one sentence", [say(plain("I found no UCPath check for "), link("Sample, Avery"), plain(" today, so I can't confirm it saved. Want me to run Check in UCPath first?"))]),
  "bullets": reply("A proposal with no proof, in bullets", [say(plain("Can't answer 'Saved in UCPath' for "), bold("Sample, Avery"), plain(" yet.")),
    list([plain("No UCPath check has run for this person today")], [plain("Nothing saved is recorded")]), say(plain("Reply yes to run Check in UCPath."))]),
};
const CONFLICT = {
  "sentence": reply("A proposal whose proof conflicts, in one sentence", [say(plain("UCPath shows "), value("T01234567"), plain(" saved "), value("11/21", "11/28"), plain(", not 11/28 as the run says ("), link("check run"), plain("). I won't answer 'Saved in UCPath'. Tell me what to do."))]),
  "bullets": reply("A proposal whose proof conflicts, in bullets", [say(plain("Proof conflicts for "), bold("Sample, Avery"), plain(". Not answering 'Saved in UCPath'.")),
    list([plain("The run says saved "), value("11/28")], [plain("UCPath shows saved "), value("11/21"), plain(" · "), link("Check in UCPath · 09:31")]), say(plain("Tell me whether to rerun the check or answer anyway."))]),
};

// The session chip for the Check in UCPath run.
const CHECK = ["Check in UCPath", "Person Lookup · Sample, Avery"] as const;
const CHIP = {
  running: reply("Check in UCPath running", [{ kind: "session", runId: RUN, label: "Checking UCPath…", meta: CHECK[1] }], view("running", "Checking UCPath…", CHECK[1])),
  finished: reply("Check in UCPath finished", [{ kind: "session", runId: RUN, label: "Checking UCPath…", meta: CHECK[1] }], view("done", "Checked UCPath", CHECK[1])),
  failed: reply("Check in UCPath failed", [{ kind: "session", runId: RUN, label: "Checking UCPath…", meta: CHECK[1] }], view("failed", "UCPath check failed", CHECK[1])),
};

// The answered line in Logs: the served answer printed by the real card, with the check-run link beside it.
const answered: LogDecision = { ...exampleDecision("review-identity"),
  answered: { optionId: "approve", label: "Saved in UCPath", at: IsoInstantSchema.parse("2026-11-28T17:31:05.000Z"), actor: { kind: "assistant", onBehalfOf: { name: "Sam Rivera" } } } };
function Logs({ linkAt }: { linkAt: "below" | "header" }) {
  const proof = <a className="reply-link" href="#" onClick={event => { event.preventDefault(); }}>Check in UCPath · T01234567 saved 11/28</a>;
  return <StoryFrame><main className="flex min-h-0 flex-1 flex-col"><div className="dashboard-panel-columns"><div className="dashboard-queue-column" /><div className="dashboard-log-column">
    <LogPanel title="Sample, Avery" steps={withInlineCaptures(decisionSteps("run-decision-entry", answered))} timeline={logTimelineSample("waiting")} onDecision={noop} onCancelRun={noop} initialStepId="run-decision"
      {...(linkAt === "header" ? { subtitle: proof } : { trailingContent: <p className="px-4 pb-3 text-caption text-ui-muted">Proof · {proof}</p> })} />
  </div></div></main></StoryFrame>;
}
const logs = (title: string, linkAt: "below" | "header"): Story => ({ title, ready: "section[aria-label='Selected run logs']", render: () => <Logs linkAt={linkAt} /> });
const ANSWERED = { below: logs("The answered line with the check-run link below the card", "below"), header: logs("The answered line with the check-run link under the run title", "header") };

// Watcher toasts: text only, top centre, like every toast.
type ToastInput = Parameters<ReturnType<typeof useToasts>["toast"]>[0];
function ToastOnMount({ toast }: { toast: ToastInput }) {
  const { toast: raise } = useToasts();
  const [mounted, setMounted] = useState(false);
  // The toast host only hears toasts raised after it has mounted.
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

// The chat line the watcher leaves behind, with its link to the run.
const CHAT = {
  finished: reply("The chat line for a finished check", [say(plain("Check in UCPath finished for "), link("Sample, Avery"), plain(": "), value("T01234567"), plain(" saved "), value("11/28"), plain("."))]),
  failed: reply("The chat line for a failed check", [say(plain("Check in UCPath "), { kind: "failure", code: "ASSISTANT_HISTORY_UNAVAILABLE", text: "Failed" }, plain(" for "), link("Sample, Avery"), plain(": UCPath signed this browser out."))]),
  "needs-you": reply("The chat line for a check that needs you", [say(plain("Check in UCPath needs you for "), link("Sample, Avery"), plain(": sign in to UCPath again, then say continue."))]),
};

export const ASSISTANT_PHASE3_MOCK_STORIES = defineSurface("assistant-phase3-mock", { evidence: EVIDENCE, "no-proof": NO_PROOF, conflict: CONFLICT, chip: CHIP, answered: ANSWERED, watcher: WATCHER, chat: CHAT });
