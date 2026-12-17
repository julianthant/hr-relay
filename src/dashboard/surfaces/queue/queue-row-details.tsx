import { cn } from "../../lib/class-names.js";
import { dsText } from "../../ds/theme/tokens.js";
import { OutcomeActionButton } from "../shared/actions/actions.js";
import { StartedByLine } from "../run-detail/run-state-chips.js";
import { FactChip, LinkedRunChip, ParentBackChip } from "./queue-chips.js";
import { GroupMemberList } from "./queue-members.js";
import type { QueueRowProps, RowDerived } from "./queue-row.js";

function progress(row: QueueRowProps, derived: RowDerived) {
  const { surface, handlers } = row;
  const { onAction } = handlers;
  const { view, actions } = derived;
  const { steps, subline, badge: { status } } = view;
  const target = { runId: surface.runId, expectedVersion: surface.rowRevision };
  return (
    <>
      {steps.length > 0 && (
        <div
          data-queue-progress
          className="flex min-w-0 items-center gap-[var(--ds-space-tight)]"
          aria-label={`Steps: ${steps.map(step => step.title).join(", ")}`}
        >
          {steps.map((step) => (
            <span key={step.id} title={step.title} className={cn("h-1.5 min-w-0 flex-1 rounded-full", step.tone,
              step.moving && "relative overflow-hidden bg-ui-info/25")}>
              {step.moving && <span aria-hidden data-queue-step-running
                className="absolute inset-y-0 left-0 w-1/2 animate-pulse bg-ui-info motion-reduce:animate-none" />}
            </span>
          ))}
        </div>
      )}
      {(subline.text !== undefined || steps.length > 0) && (
        <div
          className={cn(
            dsText.meta,
            "flex min-w-0 flex-wrap items-center gap-x-[var(--ds-space-base)] gap-y-[var(--ds-space-tight)]",
            subline.tone,
          )}
        >
          <span className="line-clamp-2 min-w-0 flex-1 break-words" title={subline.text}>{subline.text}</span>
          {steps.length > 0 && <span className="shrink-0 text-[color:var(--ds-fg-muted)]">
            {view.stepsDone} / {steps.length} steps
          </span>}
          <OutcomeActionButton
            actions={actions}
            target={target}
            {...(onAction === undefined ? {} : { onAction })}
            className="ml-auto shrink-0"
            {...(status === "failed"
              ? { omitKeys: ["open-failure", "reupload"] }
              : status === "parked"
                ? { omitKeys: ["open-park"] }
                : status === "waiting"
                  ? { omitKeys: ["open-gate"] }
                  : {})}
          />
        </div>
      )}
      {view.parkedNote !== undefined && (
        <div data-queue-parked-note className={cn(dsText.meta, "text-[color:var(--ds-fg-muted)]")}>{view.parkedNote}</div>
      )}
    </>
  );
}

function redirects(row: QueueRowProps, derived: RowDerived) {
  const { surface, batch, handlers } = row;
  if (batch !== undefined) return null;
  const parent = surface.parent ?? undefined;
  const { linkedRuns } = derived.view;
  const facts = surface.facts;
  if (parent === undefined && linkedRuns.length === 0 && facts.state !== "present") return null;
  const hasRedirect = parent !== undefined || linkedRuns.length > 0;
  return (
    <div
      className={cn(
        "flex w-full min-w-0 flex-wrap items-center",
        "gap-x-[var(--ds-space-snug)] gap-y-[var(--ds-space-tight)]",
      )}
    >
      {linkedRuns.map((redirect) => (
        <LinkedRunChip key={redirect.link.runId} view={redirect} onOpen={() => handlers.onOpenLinked?.(redirect.link)} />
      ))}
      {parent !== undefined && (
        <ParentBackChip parent={parent} onOpen={() => handlers.onOpenParent?.(parent)} />
      )}
      {facts.state === "present"
        && facts.value.map((fact) => (
          <FactChip key={fact.label} fact={fact} grow={!hasRedirect} />
        ))}
    </div>
  );
}

export function RowDetails({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const { surface, batch, itemGroup, membersOf, state, handlers, workflowLabelOf } = row;
  const memberSurface = batch ?? (surface.surfaceKind === "operation" ? surface : undefined);
  return (
    <>
      {surface.surfaceKind === "operation" && !derived.membersVisible && surface.recordMembers === undefined
        && surface.memberPreview.state === "present" && (
        <div
          className={cn(dsText.meta, "truncate text-[color:var(--ds-fg-muted)]")}
          title={surface.memberPreview.value}
        >
          {surface.memberPreview.value}
        </div>
      )}
      {progress(row, derived)}
      {memberSurface !== undefined && (
        <div className="flex flex-col gap-[var(--ds-space-base)]">
          <GroupMemberList
            surface={memberSurface}
            itemKey={batch?.key ?? itemGroup?.key ?? String(surface.runId)}
            members={derived.members}
            membersOf={membersOf}
            state={state}
            handlers={handlers}
            workflowLabelOf={workflowLabelOf}
          />
        </div>
      )}
      {batch === undefined && <StartedByLine surface={surface} />}
      {redirects(row, derived)}
    </>
  );
}
