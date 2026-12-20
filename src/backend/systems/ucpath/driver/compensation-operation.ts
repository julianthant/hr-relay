import type { Page } from "playwright";
import type { Clock } from "../../../../rules/time/clock.js";
import { CompensationProbeReadSchema, CompensationProofSchema, CompensationStagedSchema, COMPENSATION_STAGED,
  type CompensationTarget, type UcpathCompensationDriver } from "../../../../models/ui/ucpath-compensation.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { assertMintedMutationCapability } from "../../../../workflow-kit/mutation-capability.js";
import { clickWithMutationCapability } from "../../browser-shared/mutation-click.js";
import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import { compensationControls, assertCompensationIdentity, openCompensationRecord, compensationTransactionId } from "./compensation-controls.js";
import { readCompensationValues, fillCompensationValues } from "./compensation-values.js";
import { compensationSourceReader } from "./compensation-source.js";
import { COMPENSATION_UI as ui } from "./compensation-ui-registry.js";

type State = Readonly<{ kind: "idle" }> | Readonly<{ kind: "staged" | "submitted"; target: CompensationTarget }>;

export function parseCompensationReceipt(body: string, target: CompensationTarget) {
  const submissions = [...body.matchAll(/\bTransaction ID\s*:?\s*(P\d{6,})\s+Workflow Status\s*:?\s*Submitted\s+Request Status\s*:?\s*(Pending Approval|Approved)\b/giu)];
  const approvals = [...body.matchAll(/\bTransaction:\s*(P\d{6,}),\s*ID:\s*(\d+),\s*Empl Record:\s*(\d+)\b/giu)];
  if (submissions.length !== 1 || approvals.length !== 1) throw new Error("Compensation receipt is missing or ambiguous");
  const submission = submissions[0], approval = approvals[0];
  if (submission[1] !== approval[1] || approval[2] !== target.emplId || approval[3] !== target.emplRecord) throw new Error("Compensation receipt belongs to another employee or record");
  return CompensationProofSchema.parse({ ...target, kind: "ucpath-paypath-compensation", transactionId: submission[1],
    workflowStatus: "Submitted", requestStatus: submission[2], source: "paypath-exact-receipt-read" });
}

export function createCompensationOperations(assertCurrent: () => void, page: Page, clock: Clock): UcpathCompensationDriver {
  const controls = compensationControls(assertCurrent, page);
  let state: State = { kind: "idle" };
  const same = (target: CompensationTarget) => state.kind !== "idle" && canonicalJsonStringify(state.target) === canonicalJsonStringify(target);
  return {
    readCompensationSource: compensationSourceReader(assertCurrent, page, clock),
    async probeCompensation(target) {
      state = { kind: "idle" };
      await openCompensationRecord(controls, target);
      const id = await compensationTransactionId(controls);
      return CompensationProbeReadSchema.parse(id === "NEW" ? { state: "new", observedAt: clock.now().toISOString() }
        : { state: "unknown", reason: "An existing PayPath request requires reconciliation before a compensation change", observedAt: clock.now().toISOString() });
    },
    async stageCompensation(target, capture) {
      state = { kind: "idle" };
      await openCompensationRecord(controls, target);
      await fillCompensationValues(controls, target, capture);
      const actual = await readCompensationValues(controls, target), displayedName = await assertCompensationIdentity(controls, target);
      state = { kind: "staged", target: actual };
      return CompensationStagedSchema.parse({ pageStateId: COMPENSATION_STAGED, target: actual, displayedName, observedAt: clock.now().toISOString() });
    },
    async submitCompensation(target, capability) {
      assertMintedMutationCapability(capability);
      assertCurrent();
      if (state.kind !== "staged" || !same(target)) throw new Error("Compensation prepared page is not retained");
      await readCompensationValues(controls, target);
      const frame = ui.frame(page), save = ui.saveAndSubmit(frame);
      await controls.shown(save);
      if (!await save.isEnabled()) throw new Error("Compensation Save and Submit is disabled");
      await assertCompensationIdentity(controls, target);
      state = { kind: "submitted", target };
      await clickWithMutationCapability(capability, save, 30_000);
      assertCurrent();
      recordBrowserAction("clicked", "ucpath.paypath.compensation-save-and-submit");
      await ui.body(frame).filter({ hasText: /\bTransaction:\s*P\d{6,},\s*ID:/iu }).waitFor({ state: "visible", timeout: 30_000 });
      assertCurrent();
    },
    async readCompensationReceipt(target) {
      assertCurrent();
      if (state.kind !== "submitted" || !same(target)) return CompensationProbeReadSchema.parse({ state: "unknown",
        reason: "The exact compensation prepared target and submitted receipt are unavailable in this session", observedAt: clock.now().toISOString() });
      const proof = parseCompensationReceipt(await controls.text(ui.body(ui.frame(page))), target);
      assertCurrent();
      return CompensationProbeReadSchema.parse({ state: "filed", proof, observedAt: clock.now().toISOString() });
    },
  };
}
