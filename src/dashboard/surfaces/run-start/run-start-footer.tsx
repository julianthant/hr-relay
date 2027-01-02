import { CircleAlert, Play, TriangleAlert } from "lucide-react";
import { FailureNotice, NoticeLine } from "../../ds/primitives/failure-notice.js";
import { Banner, Button, DialogFooter, MetaLine, Popover, PopoverContent, PopoverTrigger, Tooltip } from "../../ds/ui.js";
import { dsIcon } from "../../ds/theme/tokens.js";
import type { RunDialogView } from "./run-dialog-view.js";
import type { RunStartNoticeText } from "./run-start-launch-view.js";
import { pdfRunOcrFooter } from "./run-start-pdfs.js";
import { includedRowCount } from "./run-steps-model.js";

type FooterProps = {
  view: RunDialogView;
  draftKept: boolean;
  notice: RunStartNoticeText | null;
  onGoToQueue: () => void;
  submit: (() => void) | null;
};

function refusal({ name, sentence, prefix, queue }: { name?: string; sentence: string; prefix?: boolean; queue?: boolean }, onGoToQueue: () => void) {
  const title = name === undefined
    ? <Popover>
      <PopoverTrigger className="ds-focus block w-full cursor-pointer truncate text-left">{sentence}</PopoverTrigger>
      <PopoverContent title="Full notice" hideTitle side="top" onOpenAutoFocus={event => event.preventDefault()} className="p-3 [overflow-wrap:anywhere]">
        <span aria-hidden>{sentence}</span>
      </PopoverContent>
    </Popover>
    : <>{prefix && `${sentence} `}<Tooltip content={name} variant="wrap" whenCut>
      <span role="group" aria-label={name} tabIndex={0} className="ds-focus inline-block max-w-[42%] truncate align-bottom">{name}</span>
    </Tooltip>{!prefix && ` ${sentence}`}</>;
  return <NoticeLine live="alert" form="row" icon={<TriangleAlert className="text-ui-muted" />} title={title}
    action={queue && <Button size="sm" variant="link" onClick={onGoToQueue}>Go to queue</Button>} />;
}

function planDifference({ steps, stepsView, sentOmittedSteps, planOmittedSteps }: RunDialogView): string {
  const label = (key: string) => stepsView.rows.find(row => row.stepKey === key)?.label
    ?? steps.find(step => step.key === key)?.label
    ?? "an unavailable step";
  const named = (keys: readonly string[]) => keys.length === 0 ? "no steps" : keys.map(label).join(", ");
  return `You omitted ${named(sentOmittedSteps)}, but the plan omits ${named(planOmittedSteps)}.`;
}

function footerNotice({ view, notice, onGoToQueue, draftKept }: FooterProps) {
  const { unanswered, error, planRefusal, input, footer: { failedChecks, stageHint } } = view;
  if (unanswered) return <Banner form="row" title="The run may have started, check the Queue first" />;
  if (error !== null) return refusal({ sentence: error }, onGoToQueue);
  if (view.onLastStage && view.omissionMismatch) return refusal({ sentence: planDifference(view), queue: planRefusal?.queue === true }, onGoToQueue);
  if (planRefusal) return refusal(planRefusal, onGoToQueue);
  if (notice) return <FailureNotice form="row" {...notice} />;
  if (input.errorId && input.preview.problem !== null) return <div id={input.errorId}>{refusal({ sentence: input.preview.problem.replace(/\.$/u, "") }, onGoToQueue)}</div>;
  if (failedChecks !== undefined) return <span className="flex items-center gap-1.5 text-ui-danger"><CircleAlert aria-hidden className={dsIcon.md} />{failedChecks}</span>;
  if (stageHint !== null) return stageHint;
  if (view.onLastStage && view.expiredPlan) return <Banner form="row" title="The plan expired and was rebuilt. Review it again." />;
  return draftKept ? <span role="status">Draft kept</span> : null;
}

export function RunStartFooter(props: FooterProps) {
  const { view, submit } = props;
  const { onLastStage, priority, primary, footer: { loading }, typedOcr } = view;
  const { workflow, pdfSurface, pdfInput } = view.input;
  const { rows, selectedStepKeys, manualRows, snapshot } = view.stepsView;
  return (
    <DialogFooter
      meta={footerNotice(props) ?? <MetaLine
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
        loading={loading}
        disabled={submit === null}
        onClick={() => submit?.()}
      >
        {primary.label}
      </Button>
    </DialogFooter>
  );
}
