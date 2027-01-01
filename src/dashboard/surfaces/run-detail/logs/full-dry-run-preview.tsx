import { Badge, Banner, Panel } from "../../../ds/ui.js";
import { previewStageState, type DryRunPreviewStage } from "./dry-run-preview-model.js";
import type { DryRunPreview } from "./log-sample-model.js";

export function FullDryRunPreview({ stages, facts }: { stages: readonly DryRunPreviewStage[]; facts: readonly { label: string; value: string; sample?: boolean }[] }) {
  const skipped = stages.filter(stage => stage.state === "skipped").length;
  const unavailable = stages.filter(stage => stage.state === "unavailable").length;
  return <Panel variant="card" role="region" aria-label="Full dry-run preview" className="max-w-[560px] overflow-hidden">
    <header className="flex items-center justify-between gap-3 border-b border-ui-stroke px-4 py-3">
      <h4 className="m-0 text-control font-medium">Dry run result</h4>
      <span className="text-caption text-ui-muted">{stages.length - skipped - unavailable} exercised · {skipped} skipped
        {unavailable > 0 && ` · ${unavailable} unavailable`}</span></header>
    <dl className="m-0 divide-y divide-ui-stroke">
      {facts.map(fact => <div key={fact.label} role="group" aria-label={fact.label} className="flex items-center justify-between gap-4 px-3.5 py-2.5 text-body">
        <dt>{fact.label}</dt>
        <dd className="m-0 flex min-w-0 items-center gap-2 text-ui-muted">
          <span className="tabular-nums">{fact.value}</span>
          {fact.sample && <Badge tone="neutral" aria-label="Dry-run sample" className="border-dashed bg-transparent text-ui-info">Sample</Badge>}
        </dd>
      </div>)}
      {stages.filter(stage => stage.state !== "exercised").map(stage =>
        <div key={stage.id} role="group" aria-label={stage.label} className="flex items-center justify-between gap-4 px-3.5 py-2.5 text-body">
          <dt>{stage.label}<span className="block text-caption text-ui-muted">{stage.detail}</span></dt>
          <dd className="m-0 shrink-0 whitespace-nowrap"><span className="inline-flex items-center gap-1.5 text-caption text-ui-muted">
            <span aria-hidden className="size-1.5 rounded-full bg-current" />
            {stage.state === "not-clicked" ? "Not clicked" : stage.state === "done" ? "Done" : stage.state === "unavailable" ? "Unavailable" : "Skipped"}
          </span></dd>
        </div>)}
    </dl>
  </Panel>;
}

export function DryRunPreviewRegion({ preview }: { preview: DryRunPreview }) {
  if (preview.state === "available") return <FullDryRunPreview stages={preview.stages.map(stage => ({ ...stage, state: previewStageState(stage) }))}
    facts={preview.stages.flatMap<{ label: string; value: string; sample?: boolean }>(stage => stage.proposedDate ? [stage.proposedDate]
      : stage.sample === undefined ? [] : [{ label: stage.label, value: stage.sample.value, sample: true }])} />;
  if (preview.state === "unavailable" && preview.reason === "save-preview-unavailable") {
    return <div className="rounded-md border border-ui-stroke px-3 py-2 text-body text-ui-muted">Save preview unavailable</div>;
  }
  if (preview.state === "unavailable" && preview.reason !== "preview-not-completed") return <Banner tone="warning" title="Dry-run preview unavailable">{preview.reason === "preview-result-unreadable" ? "The result could not be read." : "Preview is unavailable."}</Banner>;
  return null;
}
