import { IntakeOutcomeSkeleton, IntakeSkeleton } from "../shared/loading/loading.js";
import { useIntakeWiringAdapter } from "../../state/intake-wiring-adapter.js";

import { CheckCircle2, GitCompare, X } from "lucide-react";
import { useCallback, useState } from "react";
import type { LaunchModes } from "../../../models/dashboard/bootstrap.js";
import {
  Button,
  FailureNotice,
  IconButton,
  Notice,
  PanelBody,
  PanelHeader,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  TakeoverFrame,
} from "../../ds/ui.js";
import { dsIcon } from "../../ds/theme/tokens.js";
import { useDashboardReadOnlyReason } from "../../state/client-context-model.js";
import { useIntakeClient as useDashboardClient } from "./intake-client.js";
import type { CommandProblem } from "./intake-command-model.js";
import { intakeTab, type IntakeTab } from "./intake-model.js";
import { intakeLaunchChoice, rejectionReviewEligibility } from "./intake-review-model.js";
import { ManifestStageView } from "./manifest.js";
import { MappingGrid } from "./mapping.js";
import { OutcomeBand } from "./outcome.js";
import { PriorImportComparison, RerunStageView } from "./rerun.js";
import { SourceBand } from "./source.js";
import { ValidationReview } from "./validation.js";

function ProblemNotice({ problem }: { problem: CommandProblem }) {
  if (problem.kind === "rejected") return <FailureNotice sentence={problem.message} />;
  if (problem.kind === "confirmation-required") return <Notice tone="warning" title="Confirmation required" description={problem.message} />;
  if (problem.kind === "conflict") return <Notice tone="warning" title="Session changed" description={problem.message} />;
  return <FailureNotice sentence={problem.message} />;
}

type Wiring = ReturnType<typeof useIntakeWiringAdapter>;
type Session = Extract<Wiring["resource"], { state: "loaded" }>["session"];
type ReviewKey = Readonly<{ reviewed: boolean; setKey: (key: string | undefined) => void }>;

function MappingPanel({ session, wiring }: Readonly<{ session: Session; wiring: Wiring }>) {
  const { busy, pending, issue, setProblem } = wiring;
  return <MappingGrid
    session={session}
    busy={busy}
    pending={pending}
    onConfirm={(targetFieldId, sourceColumnId) => {
      const headerFingerprint = session.headerFingerprint;
      if (headerFingerprint === null) {
        setProblem({
          kind: "transport",
          message: "this file has no settled layout to confirm a binding against",
        });
        return;
      }
      issue(
        session,
        { type: "confirm-intake-mapping", payload: { targetFieldId, sourceColumnId, headerFingerprint } },
        `bind:${targetFieldId}`,
      );
    }}
  />;
}

function ReviewPanel({ session, wiring, review }: Readonly<{ session: Session; wiring: Wiring; review: ReviewKey }>) {
  const { busy, pending, issue } = wiring;
  return <ValidationReview
    session={session}
    busy={busy}
    pending={pending}
    reviewed={review.reviewed}
    onReviewed={(next) => {
      if (!next) {
        review.setKey(undefined);
        return;
      }
      const eligibility = rejectionReviewEligibility(session, undefined);
      if (eligibility.kind !== "required") {
        throw new Error(`intake session ${session.intakeSessionId} requested a rejection acknowledgement with no rejected rows`);
      }
      review.setKey(eligibility.reviewKey);
    }}
    onCorrect={(sourceRow, field, correctedValue) =>
      issue(
        session,
        { type: "correct-intake-row", payload: { sourceRow, field, correctedValue } },
        `fix:${String(sourceRow)}:${field}`,
      )}
    onExclude={(sourceRow, reason) =>
      issue(
        session,
        { type: "exclude-intake-row", payload: { sourceRow, reason } },
        `exclude:${String(sourceRow)}`,
      )}
  />;
}

type StageProps = Readonly<{ wiring: Wiring; tab: IntakeTab | undefined; setTab: (tab: IntakeTab) => void; review: ReviewKey; onEnqueued: () => void }>;

function StageTabs({ session, wiring, tab, setTab, review, onEnqueued }: StageProps & Readonly<{ session: Session }>) {
  return <Tabs
    value={tab ?? (session.validation.state === "validated" ? "review" : "mapping")}
    onValueChange={(next) => setTab(intakeTab(next))}
  >
    <TabList label="Intake stage">
      <Tab value="mapping" count={session.bindings.length}>
        Mapping
      </Tab>
      <Tab
        value="review"
        count={session.validation.state === "validated" ? session.validation.rejected.length : undefined}
      >
        Review
      </Tab>
      <Tab value="manifest" icon={<CheckCircle2 aria-hidden className={dsIcon.sm} />}>
        Manifest
      </Tab>
      <Tab value="rerun" icon={<GitCompare aria-hidden className={dsIcon.sm} />}>
        Rerun diff
      </Tab>
    </TabList>
    <TabPanel value="mapping">
      <MappingPanel session={session} wiring={wiring} />
    </TabPanel>
    <TabPanel value="review">
      <ReviewPanel session={session} wiring={wiring} review={review} />
    </TabPanel>
    <TabPanel value="manifest" className="p-[var(--ds-space-base)]">
      <ManifestStageView session={session} />
      {session.state === "enqueued" && (
        <div className="mt-[var(--ds-space-cozy)] flex">
          <Button size="sm" onClick={onEnqueued}>Show the runs</Button>
        </div>
      )}
    </TabPanel>
    <TabPanel value="rerun" className="p-[var(--ds-space-base)]">
      <PriorImportComparison session={session} busy={wiring.busy} onSelect={comparisonManifestId => wiring.issue(session, { type: "inspect-intake", payload: { comparisonManifestId } }, "comparison")} />
      <RerunStageView session={session} />
    </TabPanel>
  </Tabs>;
}

function SessionBody(props: StageProps) {
  const { resource, busy, issue, problem, recovery, pending } = props.wiring;
  if (resource.state === "loading") return <IntakeSkeleton />;
  if (resource.state === "failed") return <FailureNotice sentence="Session not readable; reload and try again." />;
  const session = resource.session;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-[var(--ds-space-loose)]">
      <SourceBand
        session={session}
        busy={busy}
        onInspect={(selection) => issue(session, { type: "inspect-intake", payload: selection }, "inspect")}
      />
      {problem !== null && <ProblemNotice problem={problem} />}
      {recovery !== null && <Button variant="secondary" disabled={pending !== null} onClick={recovery.retry}>Retry the last step</Button>}
      <StageTabs session={session} {...props} />
    </div>
  );
}

export function IntakeWorkspace(props: Parameters<typeof IntakeSessionWorkspace>[0]) {
  return <IntakeSessionWorkspace key={props.sessionId} {...props} />;
}

function IntakeSessionWorkspace({
  workflowLabel,
  launchModes,
  sessionId,
  onClose,
  onEnqueued,
}: {
  workflowLabel: string;
  actorId: string;
  launchModes: (workflowId: string) => LaunchModes | undefined;
  sessionId: string;
  onClose: () => void;
  onEnqueued: () => void;
}) {
  const client = useDashboardClient();
  const readOnlyReason = useDashboardReadOnlyReason();
  const [reviewedRejectionKey, setReviewedRejectionKey] = useState<string | undefined>(undefined);
  const applied = useCallback((command: { type: string }) => {
    if (command.type === "validate-intake") setTab("review");
    if (command.type === "enqueue-intake-manifest") setTab("manifest");
  }, []);
  const wiring = useIntakeWiringAdapter(client, sessionId, applied);
  const { resource, issue, pending, busy } = wiring;
  const [confirmedReview, setConfirmedReview] = useState<string | undefined>(undefined);
  const [tab, setTab] = useState<IntakeTab | undefined>(undefined);
  const [dryRun, setDryRun] = useState(false);
  const choice = intakeLaunchChoice(resource.state === "loaded" ? launchModes(resource.session.workflow) : undefined, dryRun, readOnlyReason);
  const rejectionReview = resource.state === "loaded"
    ? rejectionReviewEligibility(resource.session, reviewedRejectionKey)
    : undefined;
  const review = { reviewed: rejectionReview?.kind === "required" && rejectionReview.reviewed, setKey: setReviewedRejectionKey };

  return (
    <TakeoverFrame label="Spreadsheet intake">
      <PanelHeader
        title="Spreadsheet intake"
        headingLevel={2}
        meta={`mapping onto ${workflowLabel}`}
        subtitle="A sheet becomes N runs only after a header row, an operator-built column mapping, and a per-cell accept-or-reject on every row."
        actions={
          <span className="flex items-center gap-[var(--ds-space-tight)]">
            <IconButton size="sm" label="Close" icon={<X aria-hidden className={dsIcon.md} />} onClick={onClose} />
          </span>
        }
      />
      <PanelBody className="flex min-h-0 flex-1 flex-col gap-[var(--ds-space-loose)] overflow-y-auto p-[var(--ds-space-loose)]">
        <SessionBody wiring={wiring} tab={tab} setTab={setTab} review={review} onEnqueued={onEnqueued} />
      </PanelBody>
      {resource.state === "loading" && <IntakeOutcomeSkeleton />}
      {resource.state === "loaded" && (
        <OutcomeBand
          session={resource.session}
          busy={busy}
          dryRun={{ ...choice, onChange: setDryRun }}
          confirmation={{
            confirmed: resource.session.reviewBinding !== undefined && confirmedReview === `${resource.session.reviewBinding}:${String(dryRun)}:${JSON.stringify(choice.modes)}`,
            onConfirm: next => setConfirmedReview(next && resource.session.reviewBinding !== undefined ? `${resource.session.reviewBinding}:${String(dryRun)}:${JSON.stringify(choice.modes)}` : undefined),
          }}
          pending={pending}
          rejectionReview={rejectionReviewEligibility(resource.session, reviewedRejectionKey)}
          onValidate={() => issue(resource.session, { type: "validate-intake" }, "validate")}
          onRun={() => {
            if (!choice.blocked) issue(resource.session, { type: "enqueue-intake-manifest",
              payload: { dryRun, ...(resource.session.reviewBinding === undefined ? {} : { reviewBinding: resource.session.reviewBinding }) } }, "run");
          }}
        />
      )}
    </TakeoverFrame>
  );
}
