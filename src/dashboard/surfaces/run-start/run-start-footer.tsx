import type { ComponentProps } from "react";
import { CircleAlert, Play } from "lucide-react";
import { Button, DialogFooter, MetaLine, dsIcon } from "../../ds/ui.js";
import { failedCheckSentence, type RunChecksState } from "./run-checks-model.js";
import type { RunDialogControls, RunStartStage } from "./run-dialog-model.js";
import type { RunOptionsLayout } from "./run-launch-layout.js";
import type { RunStartInput } from "./run-start-input.js";
import type { planRefusalNotice, RunInputPreview } from "./run-start-model.js";
import { pdfRunOcrFooter } from "./run-start-pdfs.js";
import type { RunStartWorkflow } from "./run-start.js";
import { includedRowCount } from "./run-steps-model.js";

export function RunStartFooter({
  currentStage, onLastStage, planRefusal, preview, compatibilityMissing, blockedReason, stepsBlockedReason, optionsBlockedReason,
  checks, workflow, rows, selectedStepKeys, manualRows, snapshot, typedOcr, pdfSurface, pdfInput, priority, primary, submit,
}: {
  currentStage: RunStartStage;
  onLastStage: boolean;
  planRefusal: ReturnType<typeof planRefusalNotice>;
  preview: RunInputPreview;
  compatibilityMissing: boolean;
  blockedReason: string | null;
  stepsBlockedReason: string | null;
  optionsBlockedReason: string | null;
  checks: RunChecksState;
  workflow: RunStartWorkflow | undefined;
  rows: Parameters<typeof includedRowCount>[0];
  selectedStepKeys: Parameters<typeof includedRowCount>[1];
  manualRows: Parameters<typeof includedRowCount>[2];
  snapshot: Parameters<typeof includedRowCount>[3];
  typedOcr: boolean;
  pdfSurface: ComponentProps<typeof RunStartInput>["pdfSurface"];
  pdfInput: Pick<ComponentProps<typeof RunStartInput>["pdfInput"], "draft" | "picks" | "loading">;
  priority: ComponentProps<typeof RunOptionsLayout>["priority"];
  primary: Pick<RunDialogControls["primary"], "loading" | "label">;
  submit: (() => void) | null;
}) {
  /** The one thing stopping Continue or Start on this stage, as its own line beside the buttons. */
  const planHint = planRefusal === null ? null : planRefusal.sentence.replace(/\. .*$/u, ".");
  // With nothing entered yet, the off button and the empty input say enough.
  const nothingEntered = preview.entries.length === 0 && preview.problem === null && !pdfInput.loading;
  const stageHint = currentStage === "Input" ? (compatibilityMissing || nothingEntered ? null : blockedReason)
    : currentStage === "Steps" ? stepsBlockedReason ?? (onLastStage ? planHint : null)
    : currentStage === "Start" ? optionsBlockedReason ?? (onLastStage ? stepsBlockedReason ?? planHint : null)
    : null;
  /** The last stage and Start show the checks, so only there do they speak in the footer. */
  const checksShown = onLastStage || currentStage === "Start";
  const failedChecks = checksShown ? failedCheckSentence(checks) : undefined;
  return (
    <DialogFooter
      meta={failedChecks !== undefined
        ? <span className="flex items-center gap-1.5 text-ui-danger"><CircleAlert aria-hidden className={dsIcon.md} />{failedChecks}</span>
        : stageHint ?? <MetaLine
          tone="faint"
          items={[
            workflow?.label,
            workflow === undefined ? undefined : `${includedRowCount(rows, selectedStepKeys, manualRows, snapshot)} of ${rows.length} steps`,
            typedOcr ? "Manual reading" : pdfSurface === undefined ? undefined : pdfRunOcrFooter(pdfSurface, pdfInput.draft, pdfInput.picks),
            priority === "interactive" ? "Priority" : undefined,
          ].filter((item): item is string => item !== undefined)}
        />}
    >
      <Button
        variant="primary"
        {...(onLastStage ? { icon: <Play aria-hidden className={dsIcon.md} /> } : {})}
        loading={primary.loading || checksShown && checks.state === "checking"}
        disabled={submit === null}
        onClick={() => submit?.()}
      >
        {primary.label}
      </Button>
    </DialogFooter>
  );
}
