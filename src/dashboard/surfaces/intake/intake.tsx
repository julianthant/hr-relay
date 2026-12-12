import { IntakeOutcomeSkeleton, IntakeSkeleton } from "../shared/loading/loading.js";
import { useIntakeWiringAdapter } from "../../state/intake-wiring-adapter.js";
/** The spreadsheet intake workspace — ref data-intake-and-edit-data's upload → map → validate →
 * run, and ref dashboard-surfaces's surface contract . */

import { CheckCircle2, GitCompare, X } from "lucide-react";
import { useCallback, useState, type ReactNode } from "react";
import {
  Button,
  dsIcon,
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
import { useIntakeClient as useDashboardClient } from "./intake-client.js";
import type { CommandProblem } from "./intake-command-model.js";
import { intakeTab, type IntakeTab } from "./intake-model.js";
import { rejectionReviewEligibility } from "./intake-review-model.js";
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

/* ── the workspace ────────────────────────────────────────────────────────── */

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
  /** Name the target workflow above mapping; unlabeled bindings would be guesses. */
  workflowLabel: string;
  actorId: string;
  /** the descriptor's own dry-run boundary; the kernel refuses a claim it lacks */
  supportsDryRun: boolean;
  /** Routing here requires a real session created by the upload dialog. */
  sessionId: string;
  onClose: () => void;
  /** the fan-out landed — the queue now holds runs the operator should see */
  onEnqueued: () => void;
}) {
  const client = useDashboardClient();
  /** Acknowledgement belongs to the served rejection set. */
  const [reviewedRejectionKey, setReviewedRejectionKey] = useState<string | undefined>(undefined);
  const applied = useCallback((command: { type: string }) => {
    if (command.type === "validate-intake") setTab("review");
    if (command.type === "enqueue-intake-manifest") setTab("manifest");
  }, []);
  const { resource, issue, pending, problem, setProblem, recovery, busy } = useIntakeWiringAdapter(client, sessionId, applied);
  const [confirmedReview, setConfirmedReview] = useState<string | undefined>(undefined);
  /** Validated sessions open on rejection review until the operator selects another tab. */
  const [tab, setTab] = useState<IntakeTab | undefined>(undefined);
  const [dryRun, setDryRun] = useState(false);
  const rejectionReview = resource.state === "loaded"
    ? rejectionReviewEligibility(resource.session, reviewedRejectionKey)
    : undefined;

  const body = ((): ReactNode => {
    if (resource.state === "loading") {
      return <IntakeSkeleton />;
    }
    if (resource.state === "failed") {
      return (
        <FailureNotice sentence="Session not readable; reload and try again." />
      );
    }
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

        <Tabs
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
            <MappingGrid
              session={session}
              busy={busy}
              pending={pending}
              onConfirm={(targetFieldId, sourceColumnId) => {
                const headerFingerprint = session.headerFingerprint;
                // Header confirmation must use the exact layout fingerprint; stale basis refuses instead of guessing.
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
            />
          </TabPanel>
          <TabPanel value="review">
            <ValidationReview
              session={session}
              busy={busy}
              pending={pending}
              reviewed={rejectionReview?.kind === "required" && rejectionReview.reviewed}
              onReviewed={(next) => {
                if (!next) {
                  setReviewedRejectionKey(undefined);
                  return;
                }
                const review = rejectionReviewEligibility(session, undefined);
                if (review.kind !== "required") {
                  throw new Error(`intake session ${session.intakeSessionId} requested a rejection acknowledgement with no rejected rows`);
                }
                setReviewedRejectionKey(review.reviewKey);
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
            />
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
            <PriorImportComparison session={session} busy={busy} onSelect={comparisonManifestId => issue(session, { type: "inspect-intake", payload: { comparisonManifestId } }, "comparison")} />
              <RerunStageView session={session} />
          </TabPanel>
        </Tabs>
      </div>
    );
  })();

  return (

    <TakeoverFrame label="Spreadsheet intake">
      {/* Closing the workspace preserves its durable session; it cancels no uploaded file. */}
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
        {body}
      </PanelBody>
      {resource.state === "loading" && <IntakeOutcomeSkeleton />}
      {resource.state === "loaded" && (
        <OutcomeBand
          session={resource.session}
          busy={busy}
          supportsDryRun={supportsDryRun}
          dryRun={dryRun}
          onDryRun={setDryRun}
          confirmed={resource.session.reviewBinding !== undefined && confirmedReview === `${resource.session.reviewBinding}:${String(dryRun)}`}
          onConfirm={next => setConfirmedReview(next && resource.session.reviewBinding !== undefined ? `${resource.session.reviewBinding}:${String(dryRun)}` : undefined)}
          pending={pending}
          rejectionReview={rejectionReviewEligibility(resource.session, reviewedRejectionKey)}
          onValidate={() => issue(resource.session, { type: "validate-intake" }, "validate")}
          onRun={() => issue(resource.session, { type: "enqueue-intake-manifest", payload: { dryRun, ...(resource.session.reviewBinding === undefined ? {} : { reviewBinding: resource.session.reviewBinding }) } }, "run")}
        />
      )}
    </TakeoverFrame>
  );
}
