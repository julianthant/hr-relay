import { Check, FileSpreadsheet, X } from "lucide-react";
import { useCallback, useState, type ReactNode } from "react";
import { IconButton, PanelHeader, Tab, TabList, TabPanel, Tabs, TakeoverFrame } from "../../ds/ui.js";
import { dsIcon } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import { useIntakeWiringAdapter } from "../../state/intake-wiring-adapter.js";
import { IntakeSkeleton, LoadingRegion, SkeletonText } from "../shared/loading/loading.js";
import { plural } from "../shared/status/format.js";
import { useIntakeClient as useDashboardClient } from "./intake-client.js";
import { sourceLabel } from "./intake-model.js";
import { rejectionReviewEligibility, type RejectionReviewEligibility } from "./intake-review-model.js";
import { defaultIntakeStep, intakeStep, lastCheckedSession, uncheckedChanges, type CheckedSession, type IntakeStep } from "./intake-stage-model.js";
import { StartStepView } from "./manifest.js";
import { MappingGrid } from "./mapping.js";
import { IntakeCommandStatus, StepFooter } from "./outcome.js";
import { LayoutPickers } from "./source.js";
import { ValidationReview } from "./validation.js";

type Wiring = ReturnType<typeof useIntakeWiringAdapter>;
type Session = NonNullable<Wiring["session"]>;
type StepProps = Readonly<{ session: Session; wiring: Wiring }>;

function ColumnsStep({ session, wiring }: StepProps) {
  const { busy, pending, issue, setProblem } = wiring;
  return <div className="flex flex-col gap-[var(--ds-space-loose)]">
    <LayoutPickers session={session} busy={busy} onInspect={selection => issue(session, { type: "inspect-intake", payload: selection }, "inspect")} />
    <MappingGrid session={session} busy={busy} pending={pending} onConfirm={(targetFieldId, sourceColumnId) => {
      const { headerFingerprint } = session;
      if (headerFingerprint === null) {
        setProblem({ kind: "not-sent", message: "this file has no settled layout to confirm a binding against" });
        return;
      }
      issue(session, { type: "confirm-intake-mapping", payload: { targetFieldId, sourceColumnId, headerFingerprint } }, `bind:${targetFieldId}`);
    }} />
  </div>;
}

function RowsStep({ session, wiring, checked }: StepProps & Readonly<{ checked: CheckedSession | undefined }>) {
  const { busy, pending, issue, canDraftCorrection, draftOnly } = wiring;
  return <ValidationReview session={session} checked={checked} busy={busy} canDraftCorrection={canDraftCorrection} readConfirmed={!draftOnly} pending={pending}
    onCorrect={(sourceRow, field, correctedValue) =>
      issue(session, { type: "correct-intake-row", payload: { sourceRow, field, correctedValue } }, `fix:${String(sourceRow)}:${field}`)}
    onExclude={(sourceRow, reason) => issue(session, { type: "exclude-intake-row", payload: { sourceRow, reason } }, `exclude:${String(sourceRow)}`)} />;
}

function StepTab({ value, number, done, children }: Readonly<{ value: IntakeStep; number: number; done: boolean; children: string }>) {
  return <Tab value={value} icon={<span aria-hidden data-step={number} className={cn(
    "flex size-5 items-center justify-center rounded-full border border-[color:var(--ds-border)] text-caption tabular-nums before:content-[attr(data-step)]",
    done && "text-[color:var(--ds-status-done-fg)] before:content-none")}>{done && <Check className={dsIcon.sm} />}</span>}>{children}</Tab>;
}

function stepsDone(session: Session, checked: CheckedSession | undefined, review: RejectionReviewEligibility): Record<IntakeStep, boolean> {
  const started = session.state === "enqueued";
  const { validation } = session;
  const settled = validation.state === "validated" && validation.unresolvedRows.length === 0 && validation.validRows > 0;
  return { columns: started || checked !== undefined, rows: started || (settled && (review.kind === "not-required" || review.reviewed)), start: started };
}

const STEP_PANEL = "p-[var(--ds-space-loose)]";

function Steps({ session, wiring, checked, step, onStep, review, status }: StepProps & Readonly<{
  checked: CheckedSession | undefined; step: IntakeStep; onStep: (step: IntakeStep) => void; review: RejectionReviewEligibility; status: ReactNode;
}>) {
  const done = stepsDone(session, checked, review);
  return <Tabs value={step} onValueChange={next => onStep(intakeStep(next))} className="flex-1">
    <TabList label="Intake steps" className="px-[var(--ds-space-base)]">
      <StepTab value="columns" number={1} done={done.columns}>Columns</StepTab>
      <StepTab value="rows" number={2} done={done.rows}>Rows</StepTab>
      <StepTab value="start" number={3} done={done.start}>Start</StepTab>
    </TabList>
    {status}
    <TabPanel value="columns" className={STEP_PANEL}><ColumnsStep session={session} wiring={wiring} /></TabPanel>
    <TabPanel value="rows" className={STEP_PANEL}><RowsStep session={session} wiring={wiring} checked={checked} /></TabPanel>
    <TabPanel value="start" className={STEP_PANEL}><StartStepView session={session} /></TabPanel>
  </Tabs>;
}

function SessionStatus({ wiring }: Readonly<{ wiring: Wiring }>) {
  const { resource, session, problem, recovery, pending, reloading, reload } = wiring;
  return <>
    {resource.state === "loading" && session !== undefined && (
      <LoadingRegion label="Loading intake session" className="px-[var(--ds-space-loose)] pt-[var(--ds-space-cozy)]"><SkeletonText className="w-1/3 text-caption" /></LoadingRegion>
    )}
    <IntakeCommandStatus problem={problem} pending={pending} reloading={reloading || resource.state === "loading"} readFailed={resource.state === "failed"}
      checkPending={recovery?.waiting === true} onCheck={recovery?.retry} onReload={reload} />
  </>;
}

function useIntakeChoices(session: Session | undefined) {
  const [reviewedKey, setReviewedKey] = useState<string>();
  const [confirmedReview, setConfirmedReview] = useState<string>();
  const [dryRun, setDryRun] = useState(false);
  const review: RejectionReviewEligibility = session === undefined ? { kind: "not-required", rejectedRows: 0 } : rejectionReviewEligibility(session, reviewedKey);
  const confirmKey = session?.reviewBinding === undefined ? undefined : `${session.reviewBinding}:${String(dryRun)}`;
  return {
    review, dryRun, setDryRun,
    reviewed: { checked: review.kind === "required" && review.reviewed, onChange: (next: boolean) => setReviewedKey(next && review.kind === "required" ? review.reviewKey : undefined) },
    confirmed: { checked: confirmKey !== undefined && confirmedReview === confirmKey, onChange: (next: boolean) => setConfirmedReview(next ? confirmKey : undefined) },
  };
}

function useCheckedSession(session: Session | undefined): CheckedSession | undefined {
  const [previous, setPrevious] = useState<CheckedSession>();
  const checked = lastCheckedSession(session, previous);
  if (checked !== previous) setPrevious(checked);
  return checked;
}

type WorkspaceProps = Readonly<{
  workflowLabel: string; actorId: string; supportsDryRun: boolean; sessionId: string; onClose: () => void; onEnqueued: () => void;
}>;

export function IntakeWorkspace(props: WorkspaceProps) {
  return <IntakeSessionWorkspace key={props.sessionId} {...props} />;
}

function IntakeSessionWorkspace({ workflowLabel, supportsDryRun, sessionId, onClose, onEnqueued }: WorkspaceProps) {
  const client = useDashboardClient();
  const [chosenStep, setStep] = useState<IntakeStep>();
  const applied = useCallback((command: { type: string }) => {
    if (command.type === "validate-intake") setStep("rows");
    if (command.type === "enqueue-intake-manifest") setStep("start");
  }, []);
  const wiring = useIntakeWiringAdapter(client, sessionId, applied);
  const { resource, session, issue, pending, busy } = wiring;
  const checked = useCheckedSession(session);
  const { review, reviewed, confirmed, dryRun, setDryRun } = useIntakeChoices(session);
  const status = <SessionStatus wiring={wiring} />;
  const step = session === undefined ? "columns" : chosenStep ?? defaultIntakeStep(session, checked);
  const loading = resource.state === "loading" && wiring.recovery === null && session === undefined && wiring.problem === null;
  return <TakeoverFrame label="Spreadsheet intake">
    <PanelHeader headingLevel={2} icon={<FileSpreadsheet aria-hidden className={dsIcon.md} />}
      title={session === undefined ? "Spreadsheet intake" : sourceLabel(session)}
      meta={session === undefined ? workflowLabel : `${workflowLabel} · ${plural(session.rowCount, "row")}`}
      actions={<IconButton size="sm" label="Close" icon={<X aria-hidden className={dsIcon.md} />} onClick={onClose} />} />
    {loading ? <IntakeSkeleton /> : session === undefined ? status : <>
      <Steps session={session} wiring={wiring} checked={checked} step={step} onStep={setStep} review={review} status={status} />
      <StepFooter step={step} session={session} busy={busy} pending={pending} review={review} unchecked={checked === undefined ? 0 : uncheckedChanges(session, checked)}
        choices={{ reviewed, confirmed, dryRun: { supported: supportsDryRun, checked: dryRun, onChange: setDryRun } }}
        actions={{
          goTo: setStep, onEnqueued,
          onValidate: () => issue(session, { type: "validate-intake" }, "validate"),
          onRun: () => issue(session, { type: "enqueue-intake-manifest", payload: { dryRun, ...(session.reviewBinding === undefined ? {} : { reviewBinding: session.reviewBinding }) } }, "run"),
        }} />
    </>}
  </TakeoverFrame>;
}
