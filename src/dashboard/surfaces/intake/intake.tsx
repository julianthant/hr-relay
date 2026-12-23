import { useCallback, useState } from "react";
import { Button, ConfirmDialog, Dialog, DialogBody, DialogContent, DialogFooter } from "../../ds/ui.js";
import { useIntakeWiringAdapter } from "../../state/intake-wiring-adapter.js";
import "../run-start/launch-presentation.css";
import { LaunchStageBar } from "../run-start/run-launch-layout.js";
import { IntakeSkeleton, LoadingRegion, SkeletonText } from "../shared/loading/loading.js";
import { plural } from "../shared/status/format.js";
import { useIntakeClient as useDashboardClient } from "./intake-client.js";
import { returnToEditor } from "./intake-focus-model.js";
import { sourceLabel } from "./intake-model.js";
import { useIntakeChoices } from "./intake-review-model.js";
import { useRowDraft, type RowDraft } from "./intake-row-draft-model.js";
import { defaultIntakeStep, intakeRowLines, intakeStep, uncheckedChanges, useCheckedSession, type CheckedSession, type IntakeStep } from "./intake-stage-model.js";
import { StartStepView } from "./manifest.js";
import { MappingGrid, SheetPlaceholder } from "./mapping.js";
import { IntakeCommandStatus, StepFooter } from "./outcome.js";
import { LayoutPickers } from "./source.js";
import { ValidationReview } from "./validation.js";

type Wiring = ReturnType<typeof useIntakeWiringAdapter>;
type Session = NonNullable<Wiring["session"]>;
type StepProps = Readonly<{ session: Session; wiring: Wiring }>;
type Ask = Readonly<{ ask: Wiring["issue"] }>;

const STAGE_LABEL = { columns: "Columns", rows: "Rows", start: "Start" } as const satisfies Record<IntakeStep, string>;
const STAGES = ["columns", "rows", "start"] as const satisfies readonly IntakeStep[];

function ColumnsStep({ session, wiring, ask }: StepProps & Ask) {
  const { busy, pending, setProblem } = wiring;
  return <DialogBody><div className="launch-sections">
    <LayoutPickers session={session} busy={busy} onInspect={selection => ask(session, { type: "inspect-intake", payload: selection }, "inspect")} />
    <MappingGrid session={session} busy={busy} pending={pending} onConfirm={(targetFieldId, sourceColumnId) => {
      const { headerFingerprint } = session;
      if (headerFingerprint === null) {
        setProblem({ kind: "not-sent", message: "this file has no settled layout to confirm a binding against" });
        return;
      }
      ask(session, { type: "confirm-intake-mapping", payload: { targetFieldId, sourceColumnId, headerFingerprint } }, `bind:${targetFieldId}`);
    }} />
  </div></DialogBody>;
}

function RowsStep({ session, wiring, checked, draft, onValidate }: StepProps & Readonly<{ checked: CheckedSession | undefined; draft: RowDraft; onValidate: () => void }>) {
  const { busy, pending, issue, canDraftCorrection, draftOnly } = wiring;
  return <DialogBody className="flex flex-col gap-[var(--ds-space-cozy)] overflow-hidden">
    <ValidationReview session={session} checked={checked} draft={draft} busy={busy} canDraftCorrection={canDraftCorrection} readConfirmed={!draftOnly} pending={pending}
      recheck={session.state === "validated" ? onValidate : undefined}
      onCorrect={(sourceRow, field, correctedValue) =>
        issue(session, { type: "correct-intake-row", payload: { sourceRow, field, correctedValue } }, `fix:${String(sourceRow)}:${field}`)}
      onExclude={(sourceRow, reason) => issue(session, { type: "exclude-intake-row", payload: { sourceRow, reason } }, `exclude:${String(sourceRow)}`)} />
  </DialogBody>;
}

function stepsDone(session: Session, checked: CheckedSession | undefined): Record<IntakeStep, boolean> {
  const started = session.state === "enqueued";
  const { validation } = session;
  const settled = validation.state === "validated" && validation.unresolvedRows.length === 0 && validation.validRows > 0;
  return { columns: started || checked !== undefined, rows: started || settled, start: started };
}

function lineEditable(session: Session | undefined, checked: CheckedSession | undefined, key: string): boolean {
  if (session === undefined || checked === undefined) return false;
  return intakeRowLines(session, checked, "all").some(line => line.key === key && line.editable);
}

function SessionStatus({ wiring }: Readonly<{ wiring: Wiring }>) {
  const { resource, session, problem, recovery, pending, reloading, reload } = wiring;
  return <>
    {resource.state === "loading" && session !== undefined && (
      <LoadingRegion label="Loading intake session" className="shrink-0 border-b border-ui-stroke px-5 py-3"><SkeletonText className="w-1/3 text-caption" /></LoadingRegion>
    )}
    <IntakeCommandStatus problem={problem} pending={pending} reloading={reloading || resource.state === "loading"} readFailed={resource.state === "failed"}
      checkPending={recovery?.waiting === true} onCheck={recovery?.retry} onReload={reload} />
  </>;
}

type WorkspaceProps = Readonly<{
  workflowLabel: string; actorId: string; supportsDryRun: boolean; sessionId: string; onClose: () => void; onEnqueued: () => void;
}>;
type ViewProps = StepProps & Ask & Readonly<{ step: IntakeStep; checked: CheckedSession | undefined; choices: ReturnType<typeof useIntakeChoices> }>;

function StageBar({ session, step, checked, onStep }: Readonly<{
  session: Session | undefined; step: IntakeStep; checked: CheckedSession | undefined; onStep: (step: IntakeStep) => void;
}>) {
  const done = session === undefined ? undefined : stepsDone(session, checked);
  return <LaunchStageBar label="Intake steps" current={STAGE_LABEL[step]} onGo={label => onStep(intakeStep(label.toLowerCase()))}
    stages={STAGES.map(stage => ({ label: STAGE_LABEL[stage], done: done?.[stage] === true, locked: done === undefined }))} />;
}

const validate = ({ session, ask }: Pick<StepProps, "session"> & Ask) => () => ask(session, { type: "validate-intake" }, "validate");

function StepBody({ step, draft, supportsDryRun, ...props }: ViewProps & Readonly<{ draft: RowDraft; supportsDryRun: boolean }>) {
  const { session, wiring, checked, choices: { dryRun, setDryRun } } = props;
  if (step === "columns") return <ColumnsStep session={session} wiring={wiring} ask={props.ask} />;
  if (step === "rows") return <RowsStep session={session} wiring={wiring} checked={checked} draft={draft} onValidate={validate(props)} />;
  return <DialogBody><div className="launch-sections [--ds-w-body-content:100%]">
    <StartStepView session={session} dryRun={{ supported: supportsDryRun, checked: dryRun, locked: wiring.busy, onChange: setDryRun }} />
  </div></DialogBody>;
}

function SessionFooter({ step, onStep, onClose, onEnqueued, ...props }: ViewProps & Readonly<{ onStep: (step: IntakeStep) => void; onClose: () => void; onEnqueued: () => void }>) {
  const { session, wiring: { busy, pending, issue }, checked, choices: { confirmed, dryRun } } = props;
  const { reviewBinding } = session;
  return <StepFooter step={step} session={session} busy={busy} pending={pending} unchecked={checked === undefined ? 0 : uncheckedChanges(session, checked)}
    confirmed={confirmed}
    actions={{
      goTo: onStep, onEnqueued, onClose, onValidate: validate(props),
      onRun: () => issue(session, { type: "enqueue-intake-manifest", payload: { dryRun, ...(reviewBinding === undefined ? {} : { reviewBinding }) } }, "run"),
    }} />;
}

function focusDialog(event: Event): void {
  event.preventDefault();
  if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus({ preventScroll: true });
}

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
  const { resource, session, problem, recovery } = wiring;
  const checked = useCheckedSession(session);
  const choices = useIntakeChoices(session);
  const draft = useRowDraft(session, line => lineEditable(session, checked, line));
  const step = session === undefined ? "columns" : chosenStep ?? defaultIntakeStep(session, checked);
  const loading = resource.state === "loading" && recovery === null && session === undefined && problem === null;
  const close = (open: boolean) => {
    if (open) return;
    if (draft.unsaved) draft.setLeaving("window");
    else onClose();
  };
  const ask: Wiring["issue"] = (before, command, pendingKey) => {
    if (draft.unsaved) draft.setLeaving({ command, pendingKey });
    else wiring.issue(before, command, pendingKey);
  };
  const discard = () => {
    const { leaving } = draft;
    draft.setLeaving(null);
    if (leaving === "window") onClose();
    else if (leaving === null || "line" in leaving) draft.edit(leaving);
    else if (session !== undefined) {
      draft.edit(null);
      wiring.issue(session, leaving.command, leaving.pendingKey);
    }
  };
  return <Dialog open onOpenChange={close}>
    <DialogContent size="lg" title="Spreadsheet intake" description={session === undefined ? workflowLabel : `${workflowLabel} · ${sourceLabel(session)} · ${plural(session.rowCount, "row")}`}
      className="launch-design launch-dialog launch-rerun" onOpenAutoFocus={focusDialog} onCloseAutoFocus={event => event.preventDefault()}
      onEscapeKeyDown={event => {
        if (step !== "rows" || draft.editing === null || draft.unsaved) return;
        event.preventDefault();
        draft.cancel();
      }}>
      <div className="flex min-h-0 min-w-0 flex-col">
        <StageBar session={session} step={step} checked={checked} onStep={setStep} />
        {loading ? <DialogBody><IntakeSkeleton /></DialogBody> : <SessionStatus wiring={wiring} />}
        {session === undefined && !loading && <DialogBody><SheetPlaceholder title="File not loaded" /></DialogBody>}
        {session !== undefined && <StepBody session={session} wiring={wiring} ask={ask} step={step} checked={checked} choices={choices} draft={draft} supportsDryRun={supportsDryRun} />}
      </div>
      {session === undefined
        ? <DialogFooter meta={workflowLabel}><Button variant="primary" disabled>Next</Button></DialogFooter>
        : <SessionFooter session={session} wiring={wiring} ask={ask} step={step} checked={checked} choices={choices} onStep={setStep} onClose={() => close(false)} onEnqueued={onEnqueued} />}
      <ConfirmDialog open={draft.leaving !== null} onOpenChange={() => draft.setLeaving(null)} onCloseAutoFocus={returnToEditor} title="Discard changes?"
        description={`What you typed for row ${String(draft.editing?.sourceRow)} will be lost.`} confirmLabel="Discard changes" destructive onConfirm={discard} />
    </DialogContent>
  </Dialog>;
}
