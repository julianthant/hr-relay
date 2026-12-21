import { IntakeOutcomeSkeleton, IntakeSkeleton, LoadingRegion, SkeletonText } from "../shared/loading/loading.js";
import { useIntakeWiringAdapter } from "../../state/intake-wiring-adapter.js";

import { CheckCircle2, GitCompare, X } from "lucide-react";
import { useCallback, useState } from "react";
import {
  Button,
  IconButton,
  PanelBody,
  PanelHeader,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  TakeoverFrame,
} from "../../ds/ui.js";
import { dsIcon } from "../../ds/theme/tokens.js";
import { useIntakeClient as useDashboardClient } from "./intake-client.js";
import type { IntakeRequest } from "./intake-command-model.js";
import { intakeTab, type IntakeTab } from "./intake-model.js";
import { rejectionReviewEligibility } from "./intake-review-model.js";
import { ManifestStageView } from "./manifest.js";
import { MappingGrid } from "./mapping.js";
import { IntakeCommandStatus, OutcomeBand } from "./outcome.js";
import { PriorImportComparison, RerunStageView } from "./rerun.js";
import { SourceBand } from "./source.js";
import { SavedRowDecisions, ValidationReview } from "./validation.js";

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
          kind: "not-sent",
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
    canDraftCorrection={wiring.canDraftCorrection}
    readConfirmed={!wiring.draftOnly}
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
    <TabPanel value="mapping" className="space-y-[var(--ds-space-loose)]">
      {session.validation.state === "none" && <SavedRowDecisions session={session} />}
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
  const { resource, session, busy, issue, problem, confirmation, recovery, pending, reloading, reload } = props.wiring;
  if (resource.state === "loading" && recovery === null && session === undefined && problem === null) {
    return <IntakeSkeleton />;
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-[var(--ds-space-loose)]">
      {session !== undefined && (
        <SourceBand
          session={session}
          busy={busy}
          onInspect={(selection) => issue(session, { type: "inspect-intake", payload: selection }, "inspect")}
        />
      )}
      {resource.state === "loading" && session !== undefined && (
        <LoadingRegion label="Loading intake session"><SkeletonText className="w-1/3 text-caption" /></LoadingRegion>
      )}
      <IntakeCommandStatus
        problem={problem}
        confirmation={confirmation}
        pending={pending}
        reloading={reloading || resource.state === "loading"}
        readFailed={resource.state === "failed"}
        checkPending={recovery?.waiting === true}
        onCheck={recovery?.retry}
        onReload={reload}
      />
      {session !== undefined && <StageTabs session={session} {...props} />}
    </div>
  );
}

export function IntakeWorkspace(props: Parameters<typeof IntakeSessionWorkspace>[0]) {
  return <IntakeSessionWorkspace key={props.sessionId} {...props} />;
}

function IntakeSessionWorkspace({
  workflowLabel,
  supportsDryRun,
  sessionId,
  onClose,
  onEnqueued,
}: {
  workflowLabel: string;
  actorId: string;
  supportsDryRun: boolean;
  sessionId: string;
  onClose: () => void;
  onEnqueued: () => void;
}) {
  const client = useDashboardClient();
  const [reviewedRejectionKey, setReviewedRejectionKey] = useState<string | undefined>(undefined);
  const [selectedTab, setSelectedTab] = useState<IntakeTab | undefined>(undefined);
  const [directStage, setDirectStage] = useState<{ tab: IntakeTab; version: number } | undefined>(undefined);
  const applied = useCallback((command: IntakeRequest) => {
    const version = command.target.expectedVersion + 1;
    if (command.type === "validate-intake") setDirectStage({ tab: "review", version });
    if (command.type === "enqueue-intake-manifest") setDirectStage({ tab: "manifest", version });
  }, []);
  const wiring = useIntakeWiringAdapter(client, sessionId, applied);
  const { resource, session, issue, pending, busy } = wiring;
  const [confirmedReview, setConfirmedReview] = useState<string | undefined>(undefined);
  const [dryRun, setDryRun] = useState(false);
  const tab = wiring.confirmation === null && directStage !== undefined && directStage.version === session?.expectedVersion
    ? directStage.tab
    : selectedTab;
  const rejectionReview = session === undefined ? undefined : rejectionReviewEligibility(session, reviewedRejectionKey);
  const review = { reviewed: rejectionReview?.kind === "required" && rejectionReview.reviewed, setKey: setReviewedRejectionKey };

  return (
    <TakeoverFrame label="Spreadsheet intake">
      <PanelHeader
        title="Spreadsheet intake"
        headingLevel={2}
        meta={`mapping onto ${workflowLabel}`}
        subtitle="Choose the header row, match columns to fields, then fix or exclude rejected rows. Only rows that pass become runs."
        actions={
          <span className="flex items-center gap-[var(--ds-space-tight)]">
            <IconButton size="sm" label="Close" icon={<X aria-hidden className={dsIcon.md} />} onClick={onClose} />
          </span>
        }
      />
      <PanelBody className="flex min-h-0 flex-1 flex-col gap-[var(--ds-space-loose)] overflow-y-auto p-[var(--ds-space-loose)]">
        <SessionBody wiring={wiring} tab={tab} setTab={next => {
          setSelectedTab(next);
          setDirectStage(undefined);
        }} review={review} onEnqueued={onEnqueued} />
      </PanelBody>
      {resource.state === "loading" && session === undefined && <IntakeOutcomeSkeleton />}
      {session !== undefined && rejectionReview !== undefined && (
        <OutcomeBand
          session={session}
          busy={busy}
          dryRun={{ supported: supportsDryRun, checked: dryRun, onChange: setDryRun }}
          confirmation={{
            confirmed: session.reviewBinding !== undefined && confirmedReview === `${session.reviewBinding}:${String(dryRun)}`,
            onConfirm: next => setConfirmedReview(next && session.reviewBinding !== undefined ? `${session.reviewBinding}:${String(dryRun)}` : undefined),
          }}
          pending={pending}
          rejectionReview={rejectionReview}
          onValidate={() => issue(session, { type: "validate-intake" }, "validate")}
          onRun={() => issue(session, { type: "enqueue-intake-manifest", payload: { dryRun, ...(session.reviewBinding === undefined ? {} : { reviewBinding: session.reviewBinding }) } }, "run")}
        />
      )}
    </TakeoverFrame>
  );
}
