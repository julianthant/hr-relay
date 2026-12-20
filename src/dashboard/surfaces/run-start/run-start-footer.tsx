import { CircleAlert, Play } from "lucide-react";
import { Button, DialogFooter, MetaLine } from "../../ds/ui.js";
import { dsIcon } from "../../ds/theme/tokens.js";
import type { RunDialogView } from "./run-dialog-view.js";
import { pdfRunOcrFooter } from "./run-start-pdfs.js";
import { includedRowCount } from "./run-steps-model.js";

export function RunStartFooter({ view, submit }: {
  view: RunDialogView;
  submit: (() => void) | null;
}) {
  const { onLastStage, priority, primary, launchBlocker, footer: { stageHint, failedChecks, loading }, typedOcr } = view;
  const { workflow, pdfSurface, pdfInput } = view.input;
  const { rows, selectedStepKeys, manualRows, snapshot } = view.stepsView;
  return (
    <DialogFooter
      className={launchBlocker ? "launch-footer-blocked" : undefined}
      meta={<>
        <span role="status">{launchBlocker && `Launch blocked. ${launchBlocker}`}</span>
        {!launchBlocker && (failedChecks !== undefined
          ? <span className="flex items-center gap-1.5 text-ui-danger"><CircleAlert aria-hidden className={dsIcon.md} />{failedChecks}</span>
          : stageHint ?? <MetaLine
            tone="faint"
            items={[
              workflow?.label,
              workflow === undefined ? undefined : `${includedRowCount(rows, selectedStepKeys, manualRows, snapshot)} of ${rows.length} steps`,
              typedOcr ? "Manual reading" : pdfSurface === undefined ? undefined : pdfRunOcrFooter(pdfSurface, pdfInput.draft, pdfInput.picks),
              priority === "interactive" ? "Priority" : undefined,
            ].filter((item): item is string => item !== undefined)}
          />)}
      </>}
    >
      <Button
        variant="primary"
        {...(onLastStage ? { icon: <Play aria-hidden className={dsIcon.md} /> } : {})}
        loading={loading}
        disabled={submit === null}
        onClick={() => submit?.()}
      >
        {primary.label}
      </Button>
    </DialogFooter>
  );
}
