import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { z } from "zod";
import { ASSISTANT_PLUGIN_MODULES } from "../assistant-tool-egress.js";
import { REPO_ROOT } from "../../../support/helpers/guard-files.js";

const SurfaceModuleDispositionSchema = z.strictObject({
  module: z.string().min(1),
  state: z.enum(["audited", "no-surface"]),
  reason: z.string().min(20),
});
type SurfaceModuleDisposition = z.infer<typeof SurfaceModuleDispositionSchema>;

const SURFACE_MODULE_ROOTS: readonly string[] = Object.freeze([
  "src/models/dashboard",
]);

const EXTRA_SURFACE_MODULES: readonly string[] = Object.freeze([
  "src/backend/assistant/service.ts",
  "src/backend/storage/maintenance/shutdown-markers.ts",
  ...ASSISTANT_PLUGIN_MODULES,
  "src/models/processing/workbooks/read-result.ts",
  "src/rules/runs/ledger.ts",
  "src/rules/notifications/notification-triggers.ts",
  "src/models/notifications/notifications.ts",
  "src/models/trust/diagnostic.ts",
  "src/models/trust/evidence.ts",
  "src/models/trust/failure.ts",
  "src/models/profiles/public-profile.ts",
]);

export function scannedSurfaceModules(): readonly string[] {
  const files: string[] = [];
  for (const root of SURFACE_MODULE_ROOTS) {
    const absolute = join(REPO_ROOT, root);
    for (const name of readdirSync(absolute)) {
      const path = join(absolute, name);
      if (!statSync(path).isFile() || !name.endsWith(".ts")) continue;
      files.push(relative(REPO_ROOT, path).replaceAll("\\", "/"));
    }
  }
  return Object.freeze([...files, ...EXTRA_SURFACE_MODULES].sort());
}

export const SURFACE_MODULE_DISPOSITIONS: readonly SurfaceModuleDisposition[] = Object.freeze(
  SurfaceModuleDispositionSchema.array().parse([
    { module: "src/backend/storage/maintenance/shutdown-markers.ts", state: "no-surface", reason: "Private local shutdown debt contains validated person UUIDs and an optional literal stopping mark; no captured HR text, credentials, diagnostic publication or remote egress." },
    { module: "src/models/profiles/public-profile.ts", state: "audited", reason: "Signup completion serves its existing local startup report and exact profile epoch only on loopback; detector summaries may name local storage basenames, never credentials or remote diagnostics." },
    { module: "src/models/dashboard/assistant.ts", state: "audited", reason: "Operator request and response stay on loopback: authored questions, reference-substituted answer text, confirmation proposals built from served plans, and the served chat history with its titles, drafts and display rows. Inference transport is a separate account boundary." },
    { module: "src/backend/assistant/service.ts", state: "audited", reason: "The process-egress leaves of the agent loop: the masked user message it sends to ChatGPT (decision D1) and the replayed answers and fixed captions of earlier turns (decision D3)." },
    ...ASSISTANT_PLUGIN_MODULES.map(module => ({ module, state: "audited" as const, reason: "Assistant tool outputs sent to ChatGPT carry declared origins and require a written decision for each captured HR leaf." })),
    { module: "src/models/dashboard/chatgpt-account.ts", state: "audited", reason: "Local account identity and registered fixed failures only; OAuth start URL contains public PKCE, state and nonce, never tokens or verifier." },
    { module: "src/models/dashboard/assistant-usage.ts", state: "no-surface", reason: "Numeric token counts and closed unavailable reasons only; the assistant wire and debug event audit them where they ride." },
    { module: "src/models/dashboard/dashboard-frontend-owner.ts", state: "no-surface", reason: "Declares a closed launch nonce and probe pathname; no wire or durable free-text schema." },
    { module: "src/models/dashboard/environment.ts", state: "no-surface", reason: "Declares a closed environment wire of profile and scenario enums and the page build stamp; no wire or durable free-text schema." },
    { module: "src/models/dashboard/failure-display.ts", state: "audited", reason: "Failure captions are repository-authored; the separate value strip is captured HR data and retry has closed literal text." },
    { module: "src/models/dashboard/actions.ts", state: "audited", reason: "the action descriptor and its confirmation copy ride the queue row" },
    { module: "src/models/dashboard/run-decision.ts", state: "audited", reason: "Served run decisions carry catalog and workflow-declared option text, served action keys, candidate rows (names, last-4 EIDs, workbook cells) and the answer actor's profile name; loopback only." },
    { module: "src/models/dashboard/run-history.ts", state: "audited", reason: "Loopback request/status/result surfaces carry UUID command identity, nonnegative counts and closed states/refusals; no HR text or protected values." },
    { module: "src/models/dashboard/application-lifecycle.ts", state: "audited", reason: "the queue projection embeds only closed application/update states, runtime generation and opaque run/version targets; no free text or HR values" },
    { module: "src/models/dashboard/activity-breakdown-checks.ts", state: "no-surface", reason: "Checks category and day totals without publishing data." },
    { module: "src/models/dashboard/activity-run-checks.ts", state: "no-surface", reason: "Checks report summaries without publishing data." },
    { module: "src/models/dashboard/activity-totals.ts", state: "audited", reason: "Activity reports embed the outcome, people and timing totals." },
    { module: "src/models/dashboard/activity-usage.ts", state: "audited", reason: "Activity reports embed assistant usage and volume buckets." },
    { module: "src/models/dashboard/activity-workflows.ts", state: "audited", reason: "Activity reports embed workflow, category and failure totals." },
    { module: "src/models/dashboard/explorer-node.ts", state: "audited", reason: "Explorer carries node shapes, prose and edges from workflow declarations." },
    { module: "src/models/dashboard/explorer-task.ts", state: "audited", reason: "Explorer carries task bindings and repository source links." },
    { module: "src/models/dashboard/explorer-workflow.ts", state: "audited", reason: "Explorer carries the workflow definition and ordered review steps." },
    { module: "src/models/dashboard/notification-row.ts", state: "audited", reason: "The notification stream carries listed rows and their source events." },
    { module: "src/models/dashboard/queue-fields.ts", state: "audited", reason: "Queue rows embed run facts, links, sessions and warnings." },
    { module: "src/models/dashboard/queue-members.ts", state: "audited", reason: "Queue rows embed member identities and filing links." },
    { module: "src/models/dashboard/queue-surface.ts", state: "audited", reason: "The dashboard day and stream publish these queue rows on loopback." },
    { module: "src/models/dashboard/worker-card.ts", state: "audited", reason: "The dashboard day embeds worker cards and worker pool state." },
    { module: "src/models/dashboard/activity.ts", state: "audited", reason: "The Activity report aggregates runs into counts and durations with validated host-zone boundaries and a signed snapshot token. Loopback Analytics population, selected browse and CSV export retain captured run titles, operator-authored query text and nested report origins under exact snapshot identity." },
    { module: "src/models/dashboard/activity-browse.ts", state: "audited", reason: "Activity population browse carries operator-authored query text and a run identity, audited through the Activity surfaces that embed it." },
    { module: "src/models/dashboard/artifacts.ts", state: "audited", reason: "artifact resources point at downloadable run output" },
    { module: "src/models/dashboard/bootstrap.ts", state: "audited", reason: "bootstrap carries the actor, the workflow registry and feature availability" },
    { module: "src/models/dashboard/diagnostic-bundle.ts", state: "audited", reason: "Diagnostic-bundle readback carries only verified attachment metadata and capture-time redaction facts" },
    { module: "src/models/dashboard/explorer.ts", state: "audited", reason: "the explorer projects descriptors, contracts and semantic UI task links" },
    { module: "src/models/dashboard/explorer-task-policy.ts", state: "audited", reason: "Declared subject, freshness and provenance policy carried by the workflow explorer surface; its text is repository-authored." },
    { module: "src/models/dashboard/explorer-review-spec.ts", state: "audited", reason: "Embedded in the Explorer loopback surface; page, source, option and outcome text comes only from repository declarations and fictional examples." },
    { module: "src/models/dashboard/item-attempt-history.ts", state: "audited", reason: "the attempt-history wire serves retained per-item status and dates" },
    { module: "src/models/dashboard/native-path-picker.ts", state: "audited", reason: "the local native picker returns an operator-selected absolute pathname, never file contents" },
    { module: "src/models/dashboard/notification-wire.ts", state: "audited", reason: "Listed notification rows and source events are audited through their embedding publication and stream surfaces on operator loopback." }, { module: "src/models/dashboard/primitives.ts", state: "audited", reason: "shared wire primitives are carried by the surfaces that embed them" },
    { module: "src/models/dashboard/notification-display-context.ts", state: "audited", reason: "Notification rows carry the workflow, captured subject and storage concern, audited through the embedding notification surfaces on loopback." },
    { module: "src/models/dashboard/queue-parent.ts", state: "no-surface", reason: "Only opaque run identity and closed visibility; complete Queue text leaves are audited through projection.ts." },
    { module: "src/models/dashboard/queue-revision.ts", state: "no-surface", reason: "Only a row revision and update instant applied to a Queue row audited through projection.ts." },
    { module: "src/models/dashboard/projection.ts", state: "audited", reason: "the queue row and day projection are the operator's main surface" },
    { module: "src/models/dashboard/run-review.ts", state: "audited", reason: "Review pages carry OCR records and member labels in Run Detail." },
    { module: "src/models/dashboard/run-context.ts", state: "audited", reason: "Run Detail carries checkpoint values, redacted observations and receipts." },
    { module: "src/models/dashboard/run-failure.ts", state: "audited", reason: "Run Detail carries failure explanations and permitted correction fields." },
    { module: "src/models/dashboard/run-workbook-writes.ts", state: "audited", reason: "Run Detail carries operation receipts and row choices." },
    { module: "src/models/dashboard/editable-workbook.ts", state: "audited", reason: "Workbook requests and responses carry editable cells." },
    { module: "src/models/dashboard/workbook-compatibility.ts", state: "audited", reason: "Library compatibility reports carry workbook and sheet names and field mappings." },
    { module: "src/models/dashboard/xlsx-documents.ts", state: "audited", reason: "Export documents carry the selected search or Activity snapshot." },
    { module: "src/models/dashboard/run-detail.ts", state: "audited", reason: "run detail and its sections carry everything one run touched" },
    { module: "src/models/dashboard/run-panel-batch.ts", state: "audited", reason: "A bounded list of run IDs selects the existing audited Run Detail panel leaves on operator loopback." },
    { module: "src/models/dashboard/ucpath-findings.ts", state: "no-surface", reason: "Retained findings are audited through their containing run-detail section on operator loopback." },
    { module: "src/models/dashboard/daily-records.ts", state: "audited",
      reason: "Records reads and exports carry employee names, job numbers and kinds, document page labels, action facts and closed outcomes. Only the read carries run IDs and opaque person keys." },
    { module: "src/models/dashboard/calendar.ts", state: "audited", reason: "bounded dates, counts and generation only; no run or person data" },
    { module: "src/models/dashboard/search-calendar.ts", state: "audited", reason: "Pure local-day arithmetic with no new wire or stored values." },
    { module: "src/models/dashboard/search-export.ts", state: "audited", reason: "The request reuses the strict reviewed XLSX selection; diagnostic and CSV producers explicitly omit values and identifiers." },
    { module: "src/models/dashboard/search-index.ts", state: "audited", reason: "Private durable metadata, declared subject projection addresses, grams and authentic actor links; only approved public projection values are indexed." },
    { module: "src/models/dashboard/search.ts", state: "audited", reason: "cross-date search serves redacted run authority and an opaque continuation" },
    { module: "src/models/dashboard/settings.ts", state: "no-surface", reason: "the Settings navigation section identifier is a constant" },
    { module: "src/models/dashboard/settings-catalog.ts", state: "audited", reason: "catalog-derived Settings controls and classifications are embedded by the audited editable Settings wire" },
    { module: "src/models/dashboard/settings-editor.ts", state: "audited", reason: "the server-listed editable Settings inventory carries strict values, provenance and runtime identity" },
    { module: "src/models/dashboard/status-vocabulary.ts", state: "audited", reason: "the closed status vocabulary is operator-visible prose and pill copy" },
    { module: "src/models/dashboard/storage.ts", state: "audited", reason: "the storage doctor reports on backups, files and health causes" },
    { module: "src/models/dashboard/subscription.ts", state: "audited", reason: "the stream envelope carries every live patch of the surfaces above" },
    { module: "src/models/dashboard/xlsx-export.ts", state: "audited", reason: "the XLSX evidence retains one exact redacted query or Activity snapshot and attachment identity" },
    { module: "src/models/dashboard/rerun-values.ts", state: "audited", reason: "the read-only Rerun response carries explicit descriptor coordinates and target-valid captured values; the reader withholds protected content and never grants repeat consent" },
    { module: "src/models/dashboard/rerun-warning.ts", state: "audited", reason: "Steps preview serves the same protected public Rerun plan as start-plan, without new input values or execution authority" },
    { module: "src/models/dashboard/start-plan.ts", state: "audited", reason: "the start-plan wire answers a plan with planned-row titles, match keys and refusal messages; the request and its omission facts never echo back" },
    { module: "src/models/dashboard/worker-browser.ts", state: "no-surface", reason: "Worker browser shapes are audited through the worker cards that embed them in projection.ts." },
    { module: "src/models/dashboard/resume-command-result.ts", state: "audited", reason: "A Resume command's recorded run identities and version changes are served only on operator loopback; nothing is retained beyond the command journal and audit." },
    { module: "src/models/dashboard/start-command-result.ts", state: "audited", reason: "A start command receipt (request and its audited result) is served only on operator loopback; nothing is retained beyond the command journal and audit." },
    { module: "src/models/dashboard/worker-command-result.ts", state: "audited", reason: "An actual worker command receipt (request and its audited result) is served only on operator loopback; nothing is retained beyond the command journal and audit." },
    { module: "src/models/dashboard/workbooks-historical.ts", state: "no-surface", reason: "predecessor decoders verify retained workbook evidence and do not declare a new wire surface or durable owner" },
    { module: "src/models/dashboard/workbooks.ts", state: "audited", reason: "Workbook values and source metadata stay on operator loopback. Local storage retains revisions." },
    { module: "src/models/dashboard/workbook-vocabulary.ts", state: "audited", reason: "Shared workbook identifiers, names and states carried by the workbook surfaces that embed them." },
    { module: "src/models/dashboard/workbook-library.ts", state: "audited", reason: "the operator library serves retained workbook bytes and explicit version and source identities on loopback; named versions and action receipts remain in local authority" },
    { module: "src/models/dashboard/run-outputs.ts", state: "audited", reason: "workflow-authored output plans describe captured worksheet and person membership only to the local operator; the plan does not itself produce files" },
    { module: "src/models/processing/workbooks/read-result.ts", state: "audited", reason: "A captured reference write names the library field and the cell value on operator loopback." },
    { module: "src/rules/runs/ledger.ts", state: "audited", reason: "the ledger entry is the permanent on-disk record of a filed transaction" },
    { module: "src/rules/notifications/notification-triggers.ts", state: "audited", reason: "the trigger event and its projection become OS-delivered text" },
    { module: "src/models/notifications/notifications.ts", state: "audited", reason: "the durable inbox row retains the delivered title and summary" },
    { module: "src/models/trust/diagnostic.ts", state: "audited", reason: "the diagnostic bundle row indexes captured attachments" },
    { module: "src/models/trust/evidence.ts", state: "audited", reason: "the evidence receipt is the durable answer to what a run read and wrote" },
    { module: "src/models/trust/failure.ts", state: "audited", reason: "the failure record is the durable answer to why a run stopped" },
  ]),
);
