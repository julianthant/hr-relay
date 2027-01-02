# Frontend and backend integration

The mounted dashboard uses a typed client facade for served data and commands. A client method or route can exist independently of its mounted control. The tables below name the mounted producers and their authority boundaries.

Run and item Pause/Resume, exact-membership Pause all, and confirmed Pause all and quit use the
canonical typed command facade. The application lifecycle query supplies runtime generation,
current target versions and update availability. Resume on a single top-level batch run also releases
the pauses that the same restart, sign-out or Pause all placed on its delegated runs. Resume on a
delegated run changes only that run. Its result lists the batch run and every delegated run
it resumed, and the dashboard confirms that each one is no longer paused before reporting success.
An Assistant Resume changes only the run it names. Bulk Resume applies to its submitted targets.
A Pause or Worker Pause applied directly to a delegated run stays in effect. When a child retry
requires operator Resume, the parent offers it after the replacement settles. An early Resume
returns `RUN_RESUME_AWAITS_RETRIED_MEMBERS`.
Application pause commands attempt to refresh every
affected Queue run before handing off a committed quit. The backend reports refresh faults and the
quit observer still checks the active quit hold and run readiness. Queue producers retain the
orthogonal pause state and available pause command. Rerun accepts done, failed, interrupted and cancelled sources.
An interrupted source opens the Rerun dialog with unfinished steps selected. The Start plan
authenticates the retained work and refuses uncertain writes. Readback verifies the new attempt.
The command journal can still read recorded Recover outcomes. Host updater installation has no
production dispatch; its absence remains explicit in the lifecycle query.

The dashboard cancels an old application status request when a newer one replaces it, such as when
the operator returns to the window, and when the dashboard closes. Hiding the window stops the next
scheduled request but lets a request already sent finish. While the window is visible and a run is
paused, the dashboard keeps requesting status every second after each answer, so the operator sees
when the run resumes or changes. Quit sends its own request, which also checks for a damaged save
record. Replacing a status request does not cancel that check.

When the dashboard opens, it reads Preflight once to show a notice about checks that need attention.
Closing the dashboard cancels that read and any retry still waiting. Run and Rerun request their
own checks for the selected workflow. Cancelling the startup read leaves those requests alone.

## Client facade and boundaries

`src/dashboard/client/index.ts` assembles `DashboardClient` from `queries.ts`, `commands.ts`,
`profile-client.ts`, `duo-setup-client.ts`, `resource-client.ts` and `subscriptions/subscription.ts`. `profile-session.ts`
owns the profile authority and its stored credentials. `transport.ts` builds the transport.
`transport-requests.ts` sends JSON and binary requests, selects read deadlines and reports failures.
`read-deadline.ts` starts and clears timers for those deadlines and the wait between attempts.
`transport-stream.ts` owns event streams. `errors.ts` owns
`DashboardClientError`. `subscriptions/day-stream-session.ts` runs the day stream's connection phases and
`subscriptions/day-stream-envelopes.ts` applies its envelopes. `subscriptions/day-stream-prestart.ts` opens the day stream for the
window's predicted day alongside the first bootstrap read. The first matching day subscription receives the
stream and the frames that arrived before it. The client discards unclaimed frames when the stream ends,
another stream opens, a new bootstrap starts, or the bootstrap request or schema validation fails.
The startup owner closes an unclaimed stream after the first settled screen has had a chance to
subscribe, including when an invalid link prevents the workspace from mounting. Cancelling the
startup request or reaching its 20-second deadline also closes an unclaimed stream. Once a
day subscription claims the stream, it owns the stream and its reconnects.
Feature code uses this facade rather than a second fetch,
stream, API, or schema layer. Responses are parsed through canonical `src/models/dashboard/**`
schemas. `src/rules/commands/commands.ts` defines command envelopes and exports the result schema
from `src/rules/commands/command-results.ts`.

`app/` owns composition, URL/history, and dispatch. `surfaces/<feature>/` owns components, models,
styles, and its producer. `state/` owns resource lifecycles, bootstrap/day hooks, and served time.
`ds/` owns the presentation primitives. Browser imports may reach browser-safe models, rules, and
workflow-kit leaves, never backend task implementations, registries, secrets, or Node modules.
`kit.html` is a separate design-system entry whose closure excludes app, surfaces, client, and state.

Components retain the approved mock presentation during wiring. Producers, model inputs, ports,
hooks, and callbacks receive actual data. A component changes only as needed to receive those
inputs. A changed or new presentation requires operator approval, a UI-only implementation with
mock data and references, then wiring. Workflow-varying counts, order, text, branches, and sources
use existing components. Served Explorer timelines come from registered backend definitions.

## Assistant setup and preference transport

`AssistantQueries` exposes the respond, turn queue, history, conversation, attachment and activity routes, plus the model catalog and
`GET /api/v1/assistant/model-preference`. The strict `AssistantModelPreferenceViewSchema` carries the actual
selected `profileId`, `epoch`, `revision` and canonical preference. The response uses `no-store`;
missing, corrupt or refused authority returns a coded unavailable response rather than a browser
default. The authenticated selected-profile composition owns the view.

`GET /api/v1/assistant/activity` accepts one optional `search` value of up to 200 characters. Repeated keys return HTTP 400 before Relay reads history.

Run proposals that require approval are confirmed by a typed answer to the current proposal. General controls whether the composer may use Full access to start supported dry runs.

The composer reads the model command from `src/models/dashboard/assistant.ts`, which exports
`ASSISTANT_MODEL_COMMAND` from `src/models/dashboard/assistant/preferences.ts`.
A model read uses that served view. A model set goes through the existing `CommandExecutor` and
`executeCommand` protocol, with `requestedBy` bound to `LOCAL_OPERATOR_ACTOR_ID`,
`source: dashboard-assistant-model-preference` and the view's exact profile, epoch and expected
revision. It is never an inference tool or a model-produced action. Normal command locks, receipt
validation, matching readback, refusal and UNKNOWN handling apply; a lost response does not cause an
automatic retry or invented success.

The model-preference setup command uses the normal assistant respond route without `subjectRef`. Surrounding pasted whitespace is normalized.
The backend recognizes the exact command before inference policy, private input projection, context,
subjects or tools. Recognized setup commands reject attachments before local file I/O or registration.
The composer is usable as soon as ChatGPT sign-in works. An unreadable plan-usage meter does not block it. An explicit verification settlement refreshes
the current served account binding once, without a polling or activation loop.

[Dashboard surfaces](dashboard-surfaces.md#assistant) owns operator setup behavior and a cancelled save question in Logs;
[Clock, configuration, and secrets](clock-config-secrets.md#assistant-model-choice)
owns durable preference and private account authority. Neither a mounted control nor source wiring
establishes live model or operator acceptance.

`src/models/dashboard/assistant.ts` exports the conversation and reply contracts. `src/models/dashboard/assistant/conversation-history.ts` validates history and `src/models/dashboard/assistant/reply-parts.ts` defines reply parts. `src/backend/assistant/replies.ts` resolves literal reply text and current tool bindings to server-authored parts. Run, Queue and workbook destinations carry stable identities. The dashboard validates destinations through the corresponding owner before opening them.

`src/backend/app/composition/dashboard/assistant.ts` installs the selected-profile service with native conversation history, proposal and session claims, applied edits, ordered chains and run watches. Acceptance records the operator message and can bind a typed answer to the latest rendered proposal. Settlement records structured reply parts and actual call usage. Duplicate messages authenticate their original content and return recorded delivery. Unknown delivery grants no automatic resubmission.

`src/models/dashboard/assistant-usage.ts` owns token accounting and aggregation. Missing call measurements remain unavailable. Assistant command attribution joins the accepted turn and its exact proposal-row or session claim to canonical command and audit evidence.

The assistant's selected subject reference is the visible served run. The service checks its current revision and issues an opaque, version-pinned run reference with a server-only label. Read tools resolve it through the admitted run owners.

Exact Employee ID queries read schema-bound canonical Person Lookup inputs on single and delegated member runs, including queued rows without name checkpoints. They exclude protected subjects, operation parents and previews. The read scans every canonical page within the existing 10,000-row corpus bound, refuses incomplete or stale scans, and orders matching candidates newest first. Multiple candidates stay explicit; the five-row tool limit reports more results. Labels use workflow, retained run number when present, Employee ID, enqueue time and attempt only on the server; the model receives reference tokens. Protected selected rows keep the existing protected-subject label.

Bootstrap projects the admitted person registry name as the actor label. Appearance uses that label with the existing person/epoch preference owner and claims saved state only after confirmed settings readback. The typed environment response identifies a read-only sample by its scenario. Sample workflow selection stays local to the mounted dashboard. Other person preference changes are unavailable with a read-only explanation. Sample Sessions expose retained cards without scheduling idle refreshes or sending worker commands. An unavailable environment read has a bounded deadline and offers Retry. Worker actions, preference changes, ordinary and protected Settings saves, and account and connection actions require a successful environment read identifying an installed profile. General does not initiate connection checks while the environment is unavailable or a sample. Preference commands in installed profiles use `source: person-preferences`; the ordinary editor recovers only its own `settings-surface` attempts, so simultaneous preference saves cannot become ordinary editor retries.

## Static workflow source policy

`app/workflow-sources.ts` parses `config/dashboard-workflow-sources.json` into `WORKFLOW_SOURCES`.
The declared values are `served`, `assistant-only` and `hidden`. `workflowSource` throws `WORKFLOW_SOURCE_UNDECLARED`
for an absent ID. `PRODUCT_WORKFLOW_COMPOSITION` supplies the static product policy;
`DashboardApp` receives `productWorkflowComposition` by default. The catalog uses the registered
workflows marked `served` in the source policy. UCPath Check is `assistant-only` and can serve assistant-started runs without a public launch entry. Workflows marked `hidden` support their registered parent flows without public catalog or assistant entries. The I-9 Check person child has no source entry.
Tests pass the sample composition from
[`tests/support/helpers/dashboard/mock-world/`](../../tests/support/helpers/dashboard/mock-world/).
The product uses the served producers.

Installed and sample bootstrap share the workflow catalog. Each entry requires `start.launchModes`.
It reports live support, preview only with the reason and stop point, or an unverified mode that
blocks both choices. A named live input mode applies only when every entry qualifies. Workbook
readiness and the sample restriction remain independent. Without an inquiry receipt reader, Oath Upload
reports preview only and stops before signer Save and inquiry submission. With a reader it supports
live and dry runs. Direct Oath Signature starts remain available in either case. The server checks
the requested mode again before starting work.

`WorkflowComposition.sources` controls workflow presentation. The test harness injects sample
Logs, inbox and search through `harness`, and sample Sessions through `sessionsHarness`.
Only a workflow's own wiring task changes its source policy after its accepted behavior is
implemented across Run, Rerun, Queue, Logs, Explorer, Records, notifications, and Analytics
where applicable.

The I-9 Check graph has no transaction node. Its dry run reads HR systems and stops before saving the results workbook. Ordinary execution publishes that workbook to the library and the configured local tracker.

<a id="current-frontend-mock-wiring-checklist"></a>

## Current frontend wiring checklist

The mounted owners live under `src/dashboard/`. The following table preserves each producer's
required data, transitions, and refusal boundaries. Bootstrap, served day support, Settings,
Preflight and storage use typed clients. Fixtures provide data in the design harness.

| Surface | Mounted producer and seam | Required data and transition contract |
| --- | --- | --- |
| Shell and workflow catalog | Typed bootstrap/day client; `workflow-catalog-model.ts` derives the served catalog from registered bootstrap authority and source policy | Stable workflow IDs, labels, start capability and availability remain distinct. Bootstrap carries actor, clock, descriptor/config identity and storage/readiness. Missing or invalid bootstrap fails visibly. |
| Queue and row commands | `useDashboardDay` consumes the served day snapshot and day events | Exact day, generation and cursor, run and item identity, attempt, containment, status, revision, rollup, and action descriptors. Reconnect resumes the last cursor; stale events cannot replace newer rows. Runtime commands retain CAS and command identity. Retry and delete use explicit command settlement and readback. Archive actions and row context menus are absent. Footer and outcome controls retain descriptor authority; keyboard preferences omit the absent menu binding. |
| Logs and OCR Records | `LogSample` reads served Logs. The Records renderer uses `useOcrReviewEditor`. | Ordered stable step/action IDs, timestamps, field observations, decisions, screenshot dimensions/availability and exact record/page identity. OCR correction and selection must survive navigation; approval needs one explicit matching result. An unknown write offers reconciliation, not a blind retry. |
| Start and Rerun | Shared launch and rerun models use the typed planner and client | Accepted inputs, required/omittable steps, resolved options, plan/source identity and matching command result. PDF plans display one selectable Read document step with OCR as its system label. Its checkbox maps to `ocrMode` and retains delegation and approval. The parent document type determines the fields. Served OCR remains child-only. I-9 Lookup and SharePoint Download are parent-only. Keep downstream outcomes pending until approval. Interactive work has queue priority over Bulk background batches; labels do not imply immediate execution or preemption. Preserve pending locks, refusal and exact-attempt recovery. Fresh dashboard launches start with Dry run off; it is an explicit operator choice. Sign-in steps stay included while a required form action on that system remains. A selectable catalog entry does not establish executable registration. |
| Settings, protected values and paths | Existing typed editor clients and revision/readback models | Workspace contains General and Account. General contains the ordinary settings and Account contains protected credentials. Effective/default/override values, field metadata, persisted/active revisions and protected authority state. Names follow field paths; credential autocomplete is scoped to UCPath. Display dimensions follow the canonical settings fields. Pending save locks controls; uncertain save checks the original attempt. Native path picking remains behind its existing client. |
| ChatGPT account in General | `ChatGptAccountContext` supplies `ChatGptAccountPort`; production mounts the served account adapter, the mock composition mounts synthetic account routes and an inert authorization opener | Continue with ChatGPT calls sign-in directly with plan use requested; no intermediate dashboard dialog. The adapter owns verified identity, real consent/eligibility, loading/expired/unavailable/usage-limit state and acknowledged sign-in/sign-out. OAuth and secure token persistence belong to the backend. The typed account client reads state, starts sign-in, reads its original bounded completion, cancels, signs out, and explicitly tests OCR through the existing fixed synthetic-page diagnostic; tokens never enter the browser. Known expired sessions retain Disconnect; unknown account state does not imply credentials. OCR test loading, completion, refusal and uncertainty stay separate from account identity; a lost response is not retried. Unknown completion reads current state once without retry. Confirmed local sign-out remains distinct from a remote-revocation warning. Identity alone does not enable plan use. Provider budget/model and API-key controls are absent; Connected snapshots retain expiry and read state again at expiry. |
| Preflight and storage | Typed Preflight/doctor query and rerun clients | Served checks, scope/fingerprints, checked time and explicit unavailable/history state. Rerun retains the completed report's nodes and geometry. Shared remedy mapping navigates to Credentials, Routes, Storage, Sessions or Settings; rendering performs no repair. Storage excludes run history. |
| Sessions and workers | `sessionsFromDay` and `createSessionPreviewPort` consume the shared Day/client; explicit mock composition uses `sessionsSample` and `createFixtureSessionPort` | Six actual phases, exact member/lifetime and physical sessions come from `workerAuthority`/`workerCards`. The worker command-result route reads immutable command, application and audit evidence. Check reads the original operation without dispatch. Authority failure shows unavailable. Workflow source switches remain independent of Sessions. |
| Notifications and shell search | `inbox-wiring-adapter.ts` reads the canonical inbox/status and consumes committed publications; `search-wiring-adapter.ts` materializes signed cross-date search pages. Explicit mock composition retains local previews. | Canonical target resolution precedes shared navigation. Historical run/failure targets validate fresh exact identity and open the generic served run panel, independently of the workflow preview source; storage opens Settings, while missing, archive and refused targets show catalog notices. Commands confirm exact actor/notification/version readback. Search preserves query, facets and snapshot identity and displays only authority `totalMatches`. Workflow-specific wiring remains separate. |
| Historical reports (unmounted) | Archive is absent from navigation and Queue actions | Legacy Archive URLs show a removal notice with a return to the dashboard. Cross-date run search uses the canonical search route. |
| Analytics | `activity-wiring-adapter.ts` feeds `ActivityView` from the active AP1 populations, Assistant summary and authoritative browse; explicit fixture composition retains `activitySample` | The complete ordered population supplies generic counts. Successful root runs alone enter workflow timing averages; duration tiles cover all terminal runs. Zero and unavailable timing remain distinct. Browse revalidates the exact snapshot and injects server paging once; pending filter reads retain controls and mark stale authority. Mock workflow detail never joins fictional logs to served IDs. The Export CSV control awaits the snapshot-bound AP1 download and reports refusal. AS1 retains distinct summary/XLSX export. |
| Explorer | `WorkflowExplorer` reads the served review spec through `useExplorerWiring` | Stable workflow/node/operation/field IDs, source metadata and ordered timeline. Public display conditions compare string, boolean and null values exactly; withheld/missing values are not guessed. |
| Spreadsheets | `SheetsV2` uses `spreadsheet-wiring-adapter.ts` and the workbook import worker | The served catalogue and worksheet reads bind the library, current content revision, and row and column identities. Settings passes its mounted view cancellation through list, catalog, compatibility, types and open requests. Command confirmation and download keep their own authority. Local Add to library sends the prepared workbook, tags and a draft-scoped import ID to `POST /api/v1/workbooks/import`. The service saves the workbook and tags atomically. A retry with the same ID and payload returns the original receipt. Mapping saves, copy, download and Sync stay under the corresponding library authority. Records uses `GET /api/v1/records/daily` for single or unfiltered reads and `POST /api/v1/records/daily/search` for grouped filters or search. It sends the calendar month, dates, filters and sort, with the digest and offset for paging. Explicit downloads use `POST /api/v1/records/daily/export` with the currently served selection and scope. [Dashboard surfaces](dashboard-surfaces.md#spreadsheets) describes the mounted page. A cancelled unresolved save carries “Save unclear”. |

In Spreadsheets, local Save refuses a header change that moves a row with an owned cell or a
recorded key witness outside the worksheet’s data range.

`QueueSurfaceWire.facts` carries up to three ordered label and value pairs or an absence reason.
The [workflow declaration](workflow-model.md) selects the fields. `groupable: true` marks a value the
Queue may group runs by. The day snapshot and row updates share the same projection, which reads the
facts from the run state already loaded for the row.

`QueueSurfaceWire.cardLine` is an optional short line of at most 42 characters.
It covers failed runs, waiting runs, and cancelled runs with an unclear save.
A cancelled run carries “Save unclear” until the save is resolved. The Queue row carries
`needsSaveAnswer: true` for an available workflow with one eligible parked save, from cancellation
through any answer check until settlement. An inconclusive check leaves the flag in place. The Status
menu and hidden decision count use this flag across the whole day, independently of the card text.
A cancelled group member with an unresolved save carries `statusLabel` “Save unclear” and keeps
status `cancelled`. A cancelled filing with an unresolved save is served as `verification`.
A failed run carries its failure's short title.
A waiting run carries what the operator must do, such as "Approve or reject the match", "Pick the roster row" or "Review the hire".
A failure without a short title reads "Open Logs for the cause", and a question without its own line reads "Answer in Logs".
It is absent for Duo and for a paused run, because the card shows Needs Duo or Paused itself.
`liveMessage` keeps the full sentence.

`QueueSurfaceWire.childrenReady` is `true` on a Running row whose children satisfy their join while the
parent is still queued for a worker. The day wire and Queue updates take it from the child join and the
parent's claim. It is absent while a child is pending, blocked or unproven, while a worker holds the parent,
when the parent is paused or cancelling, and after the handoff is consumed or the run ends. `pipeline` keeps the
child step `active`. The Queue card uses the field only to leave out that step's name. Canonical row
reads omit the field.

`QueueSurfaceWire.outcome` is an optional `{ label, tone }` value with tone `success`, `warning`, or `neutral`. The backend projects it only for a `done` run with a verified `completion.terminal-result` receipt. The receipt must match the Queue row's run, trace, attempt, workflow, descriptor, and config identities. A declared workflow outcome must match a satisfied, unredacted fact at the declared field path. A missing receipt, unverified result, or absent or unvalidated fact leaves the outcome unset. A mismatched identity or undeclared raw value throws a projection error. Served Queue wiring maps canonical outcomes by run ID to UI2's existing badge. Rows without an outcome keep the lifecycle badge.

## Component intent and wiring acceptance

Each replacement keeps the mounted view model and exact action semantics below. These are required
wiring checks, not declarations that a producer is connected. The evidence column names current
test owners; their presence does not establish a current pass or full coverage of each rule. A missing backend authority must be
resolved at its owning contract before workflow execution.

| Feature intent | Read data and action | Persistence / completion rule | Frontend acceptance evidence |
| --- | --- | --- | --- |
| Choose and follow a workflow | Catalog capability → day/run snapshot → ordered events. Select exact run/attempt; issue only served action descriptors. | Authoritative run identity, status and revision come from the service. Local overlays must settle against the original command; refused/unknown results cannot invent success. | `tests/dashboard/surfaces/workflows/workflow-catalog-model.test.ts`, `tests/dashboard/app/commands/command-dispatch.test.ts`, and `tests/dashboard/client/subscriptions/subscription.test.ts`. |
| Start or rerun work | Canonical inputs/options/steps → matching plan → reviewed start command. Rerun retains original lineage while creating a new attempt. | Persist accepted inputs and plan identity under the task contract. Cancellation creates no run; duplicate activation stays locked; a lost answer is looked up by command ID and never starts a second run. | `run-start-model.test.ts`, `start-plan-contract.test.ts`, and `run-start.lost-answer.integration.test.ts`. |
| Inspect a log or act on a decision | Ordered steps, observations and evidence → the Logs body holds run commands and decision cards. The header keeps navigation, search and More. OCR Review opens the Records dialog through the route owner. Logs retain native review status and invalidated changes. The decision control is the command. | Preserve exact step/entry/record/run identity and revision. Review approval requires explicit consent and matching acknowledgment; uncertain external writes remain Write parked with reconciliation. | `logs-model.test.ts`, `log-decision-model.test.ts`, `review-wiring-adapter.test.ts` and `review.test.ts`. |
| Correct OCR and match a person | Immutable source/page identity + editable extracted fields + included records → approve the reviewed input. Spreadsheet bindings supply canonical fields for matching; unresolved identity needs Person Lookup or operator resolution. | Bind approval to exact source, corrected record set and revision. Multiple/no matches remain explicit; never select a plausible identity silently. Approved inputs are immutable; parent/child joins and independent outcomes remain visible. Match policy belongs to the intake owner. | `spreadsheet-fields-model.test.ts`; OCR record/toolbar browser specs. |
| Replace extraction or a reading step with manual input | PDF `ocrMode` selects extraction or manual review and retains the delegated review gate. | Persist mode and declared manual values in the accepted plan with their schema and provenance. The review binds corrections and selected membership to its exact source and revision. | `start-plan-contract.test.ts`, `workflow.manual-entry.integration.test.ts` under `tests/workflows/emergency-contact/`, and `review.test.ts`. |
| Import, read and update a roster | File import → choose header/columns → optional canonical field bindings → register copy. SharePoint link import saves the original grid with prepared bindings. Explicit worksheet setup initializes missing bindings after a revision-bound save and readback. Workflow readers use field IDs, not display labels or column positions. | Preserve source/header/column provenance, mapping revision and stable row identity. File import persists only selected data. Preserve original linked data and leave competing link suggestions unmapped. Refuse duplicate bindings; show canonical value issues while retaining original library cells. Workflow execution validates rows through canonical coercers and the workflow schema; invalid typed patches refuse atomically. A workflow roster update needs the owning workflow's confirmed outcome and required approval; reconcile unknown outcomes before retry. Library changes and workflow writes use their respective backend owners. | `spreadsheet-mock-model.test.ts`, `spreadsheet-column-import-model.test.ts`, `spreadsheet-fields-model.test.ts`, `spreadsheet-editor-model.test.ts`. |
| Confirm a completed action | Matching review, launch, rerun and deletion outcomes → shared success toast. Refused actions return no success notification; messages contain no entered field values. | Success uses exact matching command acknowledgment and readback. Preserve pending, refused and uncertain arms; an optimistic click cannot certify success. | `review.test.ts`. |
| Save a setting | Effective/default/override metadata → typed edit → revision-bound save after typing settles (700 ms ordinary, 1200 ms credentials) or focus leaves the field → matching readback. Moving within a composite field does not flush; invalid drafts keep inline validation. Ordinary folders retain native pickers; app-data paths are read-only. | No Unsaved changes text. Only matching acknowledgment plus readback emits the shared value-free saved toast. A refusal, a conflict or a save that did not land is one row at the top of the page, or a toast once Settings is closed. Retain drafts and exact retry identity; blur never automatically retries a failed attempt. Persisted and active revisions stay distinct; save feedback survives toast expiry. Protected values follow existing backend authority. | `settings-feedback.test.ts`, `settings.editor-surface.test.ts`, `settings.editor-refresh.test.ts`, `settings-protected-model.integration.test.ts`, `index.settings-path-picker.test.ts`. |
| Connect ChatGPT | Continue invokes the account port directly; show verified account state and acknowledged sign-out. | OAuth, consent, eligibility and secure token persistence are backend responsibilities. A logged-in identity alone does not establish subscription-based OCR eligibility. Keep expired, unavailable and usage-limit states distinct. | `chatgpt-account.test.ts` and the ChatGPT account browser specs. |
| Manage a worker and keep an idle browser alive | Resource state → add/pause/resume/stop/remove command. A white five-minute ring requests refresh only while idle and every resource is ready. | Refresh the owned physical browser session, not the dashboard page. Backend checks session identity, ownership/generation and busy/replaced refusal. Rearm only after matching acknowledgment; use/unavailability/unmount cancels the timer. No uncertain/refused automatic resubmission. | `session-preview-command-model.served.test.ts`, `session-idle-model.test.ts`. Pending controls hydrate from native operations after remount; use, another control, replacement, unavailable authority or unmount cancels the ring. Only all exact physical acknowledgments rearm it. |
| Inspect readiness | Served Preflight/storage checks with scope/fingerprint/time → rerun → remedy navigation. | Retain completed geometry during rerun; acknowledge the checked identity/time. A remedy navigates, never repairs merely by rendering. Missing checks remain explicit. | `settings-preflight.integration.test.ts`; Preflight browser spec. |
| Find a run or open a notice | Complete authoritative search / canonical inbox event → validated exact destination. Wait for visibility before showing the destination or a failed lookup. A hidden discard confirmation keeps the Settings draft. Mark read after the selected target opens. | Signed `sc1` pages retain one query, facet set and snapshot through completion. Refused or expired cursors fail visibly. Read/unread/read-all and canonical snooze use the shared command executor and matching readback; Mark all read sends `notification-read-listed` with the ids and revisions on screen; uncertainty retains the original attempt without automatic retry. | `search-wiring-adapter.test.ts`, `inbox-wiring-adapter.test.ts`, `run-navigation.test.ts`, `dashboard-app.notifications.test.ts` and `dashboard-app.notification-reads.integration.test.ts`. App mocks retain the existing local fixtures and controls. |
| Undo an edit or discarded review | Settings text fields retain native typing undo without inline Undo buttons; unsaved date/folder selections revert within their field. A discarded OCR review restores with Ctrl+Z/Cmd+Z while focus remains in Records; approval cannot be reversed this way. | Preserve exact run identity and draft records through discard/restore. Do not turn text undo into a global run action or retry an uncertain write. | `settings-editor.test.ts`; `review.test.ts`. |
| Review OCR document fields | Roster and document-type choices share one row. Supported direct choices exclude Verify. Every current OCR shape omits Notes; valid manually entered Employee IDs show no provenance warning. | Preserve manual identity provenance separately from verified lookup evidence. Employee IDs must match `^10\d{6}$`; invalid IDs, unknown records and other required approval fields still refuse release. Parent document type controls predefined fields. | `review.test.ts`, `workflow-catalog-model.test.ts`. |
| Enter a date | Shared segmented date controls display MM/DD/YYYY, preserve month/day during year entry and retain partial segments during unrelated rerenders. A press on the month, day or year selects that part; a press elsewhere in the field opens its calendar. A field publishes the exact date its parts show; an empty part, a short year or a day such as 02/30 publishes an empty date at once. Settings shows the saved date again on leaving. | Keep ISO transport values separate from display formatting; the US-format parser and emitted four-digit year must round-trip. Invalid/incomplete edits remain editor state. Settings saves a date only while the field shows that date. | `date-format.test.ts`; `settings.date-saves.test.ts`; `primitives-date.shown-date.test.ts`; `primitives-date.test.ts` checks date bounds, invalid drafts, calendar selection and partial-year publication; `primitives-date.integration.test.ts` checks what a press opens. |
| Explain dashboard outcomes | Complete selected run population → period/status/workflow selection → matching population and exact Logs. Successful measured root runs alone supply workflow duration averages; all terminal runs supply duration tiles. | Count, export and drilldown must agree on one population. Missing duration differs from measured zero. Sorting/filtering precede paging; no labor-saving metric is implied. | `activity-drilldown.test.ts`, `activity-volume.test.ts`; Analytics filter browser spec. |
| Explain a workflow | Stable definition/node/operation/field IDs, display conditions and sources → Explorer disclosure or source destination. | Use compiler/catalog authority; do not turn a preview definition into executable availability. Missing/withheld source values remain explicit. | `explorer-spec-view.integration.test.ts` and Explorer browser specs. |

Served Sessions availability uses `SESSIONS_UNAVAILABLE`; a recorded crashed worker uses `WORKER_CRASHED`. The shared catalog owns fixed text with empty parameters. Command/context failures reuse `COMMAND_*` and `DASHBOARD_AUTHORITY_REPLACED`; original diagnostics remain nonrendered and never become message parameters. Operator stop and shutdown labels are informational. A Windows job closed to force a stop serves `stopReason: "forced"` even when the exit code is zero.

Sessions Add retains one native plan and once-assigned spawn requests for exactly the newly admitted members. It confirms only after the exact plan and every selected spawn application are audited. Partial or lost replies stay uncertain; Check never starts unsent spawns. The mounted adapter retains the compound across Day/catalog reconnects. Full-page/process loss does not retain this private compound envelope: native operations and exclusions remain durable, but Check cannot reconstruct or finish unsent child requests. No automatic completion or retry is implied.

## Canonical reads and routes

The route implementations live under `src/backend/transports/http/routes/`. Model schemas own
field membership and discriminated states. The client checks identity as well as parsing shape.

The dashboard rejects repeated or unknown query fields on day, Preflight
and cross-date search reads before calling the reader. The authenticated API returns HTTP 400
(`SCHEMA_INVALID`). Omit `selection` for general Preflight readiness or send one JSON selection
for a workflow. Malformed JSON never selects general readiness.

| Read or command | Client owner | Route owner and path |
| --- | --- | --- |
| Bootstrap | `queries/shell-queries.ts`, `queries/bootstrap-parse.ts` | `shell.ts`: `GET /api/v1/bootstrap` |
| Calendar | `queries/shell-queries.ts` | `shell.ts`: `GET /api/v1/calendar` |
| Cross-date search and exports | `queries/shell-queries.ts`, `commands/export-commands.ts` | `shell.ts`: `GET /api/v1/search`, `POST /api/v1/exports/search`, `POST /api/v1/exports/xlsx` |
| Day snapshot | `queries/queue-queries.ts` | `queue.ts` serves `GET /api/v1/dashboard?day=`. Opening a notice waits for a visible window before retrying a busy day read. Closing the notification panel cancels that wait. |
| Start and rerun planning | `commands/start-commands.ts` | `queue.ts`: `POST /api/v1/start-plans`, `POST /api/v1/rerun-warnings` |
| Run detail, attempts | `queries/detail-queries.ts` | `run-detail.ts`: `GET /api/v1/runs/:runId`, `/attempt-history` |
| Lazy run sections and rerun values | `queries/detail-queries.ts`, `queries/rerun-queries.ts` | `data.ts`, `trust.ts`: `GET /api/v1/runs/:runId/:section`; `data.ts`: `/rerun-values` |
| Verified diagnostic bytes | `queries/detail-queries.ts` | `diagnostic-bundles.ts` serves `GET /api/v1/diagnostic-bundles/:bundleId/manifest` and `/attachments/:artifactId` under the bundle path. `trust.ts` serves `GET /artifacts/v1/:artifactId` |
| ChatGPT account | `queries/chatgpt-account-queries.ts` | `chatgpt-account.ts`: `GET /api/v1/settings/chatgpt-account`, `/sign-in/:attemptId`; `POST /assistant-key`, `/check`, `/sign-in`, `/sign-in/:attemptId/cancel` under the account path |
| Settings | `queries/settings-queries.ts`, `commands/settings-commands.ts` | `settings.ts`: `GET /api/v1/settings/editable`, with `?view=launch` for runtime status and presence only; `POST /api/v1/settings/path-picker`; commands through `/api/v1/commands` |
| Preflight | `queries/preflight-queries.ts`, `queries/chatgpt-account-queries.ts` | `settings-preflight.ts`: `GET /api/v1/preflight`, `POST /api/v1/preflight/rerun`; explicit diagnostic through the existing `chatgpt-account.ts`: `POST /api/v1/settings/chatgpt-account/test-ocr` |
| Clear run history | `commands/settings-commands.ts` | `storage.ts`: confirmed `POST /api/v1/storage/run-history/clear`, result-only `POST /api/v1/storage/run-history/result` (never starts an unrecorded command); requires the selected-person `runHistory` service in composition; Clear/result carry the confirmed profile ID and session epoch, admitted before effects and stripped from the internal journal request |
| Notifications | `queries/notification-queries.ts` | `notifications.ts` serves `GET /api/v1/notifications` and `/:notificationId/target` under the notifications path. The target request follows the active notice click. Both model reads end when the request disconnects or the read deadline expires. |
| Analytics | `queries/activity-queries.ts` | `activity.ts`: `GET /api/v1/reports/activity`, `/api/v1/reports/activity/population`, `/api/v1/reports/activity/population.csv`, `POST /api/v1/reports/activity/population/selected` |
| Explorer | `queries/explorer-queries.ts` | `explorer.ts`: read-only `GET /api/v1/explorer` |
| Assistant | `queries/assistant-queries.ts` | `assistant.ts` under `/api/v1/assistant`. Reads models, model preference, history, conversations and activity. Posts respond, queued turns, history operations and conversation attachments. |
| Spreadsheets | `queries/workbook-library-queries.ts` | `workbooks.ts` serves the catalogue, compatibility, list and current content under `/api/v1/workbooks`, plus import, Clone, Save, mapping and library actions. Settings supplies its read lifetime to the client. |
| Commands | `commands/shared-commands.ts`, `resource-client.ts` (`workerCommandResult`, `startCommandResult`), `queries/detail-queries.ts` (`resumeCommandResult`) | `commands.ts`: `POST /api/v1/commands`, `/api/v1/commands/bulk`; read-only `GET /api/v1/worker-commands/:commandId`, `GET /api/v1/start-commands/:commandId` and `GET /api/v1/run-commands/:commandId/resume-result` |
| Day events | `subscriptions/subscription.ts`, `subscriptions/day-stream-session.ts`, `subscriptions/day-stream-envelopes.ts`, `subscriptions/month-counts.ts`, `subscriptions/day-stream-prestart.ts` | `shell.ts`: `GET /events/v1?topics=dashboard-day:<day>[,run:<runId>]&deferMonthCounts=true` |

`FrontendBootstrapWire` carries actor, server clock, descriptor/config identity, workflows,
storage, and readiness. `DashboardDayWire` carries the selected day's queue,
counts, workers and pools, and projection identity. Its optional `attemptHistory`
contains each queue run's `runId`, `startedAt`, and `endedAt` for that day, including runs in
progress. When present, `DashboardDayWireSchema` requires exact run membership and matching
timestamps with `queueSurfaces`. The Queue view model numbers each item's runs from 1 in ascending
`startedAt` order, then ascending `runId` for ties. The latest run has the highest number. The
attempts menu lists only runs on the selected day. Choosing a run changes the selected `runId`, not
the day. The day number is a display label. Queue selection and commands keep each run's canonical
`runId` and backend `attempt` identity. `RunDetailWire` and section models
bind the exact run and section revision. `StartPlanWire` binds descriptor/config/input identity,
accepted options, selected steps, and a plan token. A displayed preview does not certify these
backend paths are connected to that preview.

### Analytics

Runs and Workflows each keep one population active and share it for equal dates. Assistant
reuses a matching population. For distinct dates, Assistant reads only the summary and
refreshes it when Analytics reopens. Runs and Logs drilldowns keep only the originating
population and its selected browse active. On reopen, Analytics shows retained totals only
when the owner, run revision, invalidation counter and snapshot lifetime still match.
The server serves a cached tokenless population only with more than half its lifetime left.
The dashboard counts half the signed lifetime from the monotonic request start to allow for
cache age and clock skew. Gallery and sample reports follow each section’s selected dates.
A cancelled refresh or a failed replacement keeps stale figures and actions hidden.
During startup, an interval covering the requested day or the inbox fallback day waits for
the first day comparison when there is no kept frame. Other intervals can read immediately.
A stream refusal or a startup deadline that closes an unanswered stream releases the
overlapping read. That read has its own deadline, and the loader stays up until Analytics
shows the report or its failure notice.
Date checks, visibility and run changes apply to each requested interval. A refused interval clears its
own results. Retry refreshes the affected interval. CSV uses the Runs population token and
its exact bounds.

`POST /api/v1/reports/activity/population/selected` accepts up to 16 KiB of same-origin loopback JSON.
The body carries the report dates, snapshot token and optional browse selection. Search text stays out of request URLs, grouping keys and diagnostics.
The client makes one attempt with a 10-second deadline.

### Daily records

`POST /api/v1/records/daily/search` accepts same-origin loopback JSON with the same selection
and an optional `search` of at most 200 characters. Use this route when search, `workflowIds`
or `outcomes` is present; otherwise use `GET`. GET refuses search and both arrays, so employee
search text never enters an address. The server filters the rows it has already read and binds
search, filters and sort into the selection digest.

`GET /api/v1/records/daily` accepts a worksheet `month` and inclusive Pacific `from` and
`to` dates spanning up to 31 days. Omit each filter for All. Use singular `workflow` or `outcome`
for exactly one value. For two or more distinct values, use sorted `workflowIds` or `outcomes`
arrays instead of the corresponding singular field. Duplicate values, singleton arrays and
singular/array combinations are rejected. Values within a filter are ORed; workflow and result
filters are ANDed. Schemas sort arrays so click order cannot change selection identity.

Optional `sort` is one of `person-asc`, `person-desc`, `workflow-asc`, `workflow-desc`,
`result-asc`, `result-desc`, `time-asc` or `time-desc`. Omit the default newest-first sort;
explicit `time-desc` normalizes to omission. Person sorting uses the safe displayed identity label,
workflow sorting uses the served workflow label, result sorting uses the shared result label,
and time sorting compares enqueue instants. The default orders Pacific days and then enqueue
instants newest first. Other sorts break ties by newest enqueue instant and then ascending opaque
row ID. Sorting happens before pagination. Read requests, echoed selections and export digests
use the same normalized filters and sort. The Records menus send a singular filter for one checked
value and a group for several. The dashboard shows the sort arrow only with the matching rows.
The navigation field `workflows` includes every declared Records workbook with
its label each month. Workbooks with no runs that month have empty `days` lists. Label worksheet
day counts as **retained source runs**. The navigation field
`workflows[].days[].records` counts indexed runs by their displayed workflow and their own
Pacific enqueue date, before selection filters. It includes batch owners and eligible members,
and a run can project zero, one or several selected records. Coverage spans retained run
history through today. The selected range supplies the record total and the distinct identified people count. Some runs lack retained person or write
evidence.

The seeded dashboard serves this read from its sample runs and mounts no export route.

The dashboard client calls the read and the export through
`src/dashboard/client/queries/daily-records-queries.ts` and refuses a response that does not match
the requested selection. The shared `view` URL state holds the Spreadsheets view and Records
filters. The month must match the first date. Records writes the default dates with a history
replace. Personal data, selection digests and pagination stay outside the URL.

The route serves at most 100 rows per page. Omit unused filters and pagination options.
Reuse the authenticated `selectionDigest` with `nextOffset` to read more pages.
Refresh the visible selection if its digest is overtaken.
The profile admission applies to every read. The response includes opaque keys for counting
resolved people and links to retained Logs. Treat row `id` as opaque. A cross-run retry
has `retryOfRunId` and appears on its own Pacific enqueue day. Rows with a withheld
identity carry `identityRestricted: true` and a null person. An unresolved person
also has a null person. When older retained evidence cannot supply the person or OCR
records after an upgrade, the row carries `unavailableReason: "older-evidence-format"`
with a null person. A typed or corrected Employee ID requires a lookup before the
row can identify a person. Unverified identities carry `unavailableReason: "identity-not-verified"`
and a null person. Emergency Contact person labels come from the document or the operator's
correction. Totals count `identified`, `unidentified`, `restricted`, `olderFormat`
and `notVerified` as exclusive buckets that add up to `records`. `distinctPeople` counts
opaque keys of identified rows. The nullable `job` object has `kind` (`position-number` or
`employment-record-number`) and `number` (a digit string). Both export formats use separate
`Job kind` and `Job number` columns. Unreadable current evidence fails the day, range, month or
export with `DAILY_RECORDS_RUN_UNREADABLE` and names the run's ID and workflow when known. The
dashboard displays the short ID and workflow label so the operator can find its Logs.
A receipt can expose a `verified-submission`,
a `verified-recovery` (for any write verified by a `recovery-probe`) or an
`observed-existing` item. A write settled on the operator's word alone (`operator-attestation`)
is `unknown` in Records and its exports, because Relay did not verify it independently. When
Relay matches the record to its own attempt after a Saved answer, the write shows as `verified-recovery`.
For OnBase, an upload carries completion kind `upload-verify` from the same run and attempt's Import action.
OCR records discarded in review or unselected at approval are `rejected`. An unfinished OCR
record without a final outcome is `unknown` once its workflow has ended. A completed
OnBase run with missing filing evidence also carries `unknown`.

`POST /api/v1/records/daily/export` accepts same-origin loopback JSON under the active
profile admission. The envelope contains exactly `selection`, `scope` and `format`.
Pass the visible selection's `month`, `from`, `to`, required `workflow`, optional
`outcome` or `outcomes`, optional `sort`, optional `search` and `selectionDigest` inside `selection`.
Every export requires exactly one singular workflow and rejects `workflowIds`; multiple selected
results remain permitted. The digest covers `search` when present, so send the same search that
produced it. A change to the visible filters, search or sort requires a fresh digest.

- `scope: "day"` requires equal dates and exports that Pacific day.
- `scope: "range"` exports the inclusive Pacific date range.
- `scope: "workbook"` exports every retained matching day through today for the
  selected workflow and result subset, across months. An empty visible selection can export a workbook
  after the server checks its digest. An empty export scope returns `SECTION_UNAVAILABLE`.

Both formats use the Records population under a bounded read snapshot and include
every matching row in scope in the selected order, without widening the workflow or result filters.
XLSX uses one worksheet per matching Pacific day, named `YYYY-MM-DD`, with the newest day
first and the selected order inside each worksheet. CSV uses one table with a Pacific day column. Downloads use a fixed
attachment name and `Cache-Control: no-store`. They include the served workflow name, shared
result and action labels, attempt and timestamps. The Employee column uses the bounded
label from each visible Records row. Identity indicates when the label is unavailable or the
subject is unidentified, restricted, in an older evidence format, or not verified by a lookup.
Job preserves leading zeros. Document uses
the same source-page label as the grid, such as “Emergency Contact · page 1”.
Page numbers refer to the input PDF and can repeat across PDFs. When no approved
page label is available, Document is blank. Exports omit employee keys, artifact
references, run identifiers, tracking tokens, protected input and log content. CSV values pass through the
spreadsheet formula escape and XLSX text cells use the string type.

An empty export scope or a read that exceeds the 5,000 source run or row limit
returns a refusal without an attachment. An overtaken digest or a change during
collection also refuses the download. A run that cannot be read fails the day, range,
month or export and names that run's ID and workflow so the operator can open it.
Export collection reads the workflow's
indexed population separately from the monthly worksheet summary.

## Command outcomes and recovery

OCR correction, discard and restore use the `ocr-review` command family with an exact run and
expected review revision. Their immutable revision, command/audit history and canonical run-version
advance commit together, preserving the existing Queue and selected-detail replacement flow.
The `review` section includes full source-bound OCR data and approval snapshots. PDF uploads use
the guarded `/api/v1/ocr/files` byte route; source pages require run, revision and original page
coordinates. Read-only `/api/v1/runs/:runId/ocr/commands/:commandId` settlement returns the original
authenticated result for uncertainty checks without dispatching the command again.
If a later review revision supersedes an uncertain correction, that result still authenticates the
original historical effect. The executor settles that command; the editor retains its draft as a
conflict until explicit local discard reveals the current review. Missing or mismatched original
command evidence remains uncertain and cannot enable discard or another dispatch.

Read-only `/api/v1/worker-commands/:commandId` returns a local-operator worker command's journaled
request and audited result, or `unavailable` when no audit exists, without dispatching it again.
The Sessions panel reads it right after a worker control's reply is lost, on each later served day
and on Check outcome. A recorded rejection settles the attempt as refused, releases its lock and
toasts once. A recorded success still needs exact served readback. A command with no audit, or one
whose recorded request differs, stays uncertain.

Read-only `/api/v1/start-commands/:commandId` returns a local-operator Start's journaled request and
audited result, or `pending` while the command has no audit. A Start that Relay has accepted and not
journaled yet, because another Start of its workflow is still being prepared, is also `pending`. It
returns `unavailable` when Relay does not have such a Start for the local operator: the command never
arrived, it ended before it was journaled, or it belongs to another operator, another command family or a
workflow that is no longer registered.
The read pairs every audit, including a refusal, with the exact outcome on its settled command.
An applied audit must also agree with the consumed plan and the native receipts for that command.
The lookup checks the exact root IDs, recorded dry-run mode, superseded runs and recovered delegated
members. It checks each version against creation, supersession or a recorded parent hold in the
same Start. Each recovery names its continuation owner's issuance revision. The retained delegation
invocation must be from that owner's continuation sources. Each retry claims a distinct dependency
slot whose retained creation receipt names the original child run, even after earlier retries.
The invocation determines whether a parent hold was required. An exemption reserved for an operator
Retry cannot satisfy a Start receipt. The journal reads are batched by command identity and fetch
child creation receipts only for retried slots. A contradiction fails the read and never authorizes
a replay. A later rename, retry, supersession or run deletion leaves the original
receipt readable. Isolated history imports keep the consumed plan linked from a retained Start
session, including when every run in the session was deleted before import. If an earlier archive
omitted the plan, another import from the verified source restores the read-only historical receipt.
The Dashboard command result route uses the execution database. Archive-only commands remain
unavailable through that route, and the history reader grants no execution or replay authority.

The Start dialog reads it when the answer to Start run or Rerun is lost, and goes on through the
current client after a backend restart. A recorded start closes the dialog as an answered one does, and
a recorded refusal shows as an answered refusal does. The dialog stays locked, and can be closed, while
the record is `pending` or cannot be read. For that time it shows one line, "The run may have
started, check the Queue first". A one-click Rerun shows its dialog in the same state. The
line goes when the lookup ends. The dialog unlocks with its input and without a message only when the
last read after every wait is `unavailable`. Start with the same reviewed plan then sends the same
command ID. Before a changed plan for one of the same items is sent, the dialog reads the earlier start
again: if that start ran, the dialog closes with its result and sends nothing. The browser keeps nothing
of a start after the dialog closes or the page reloads. The Queue shows each recorded run.

After a reload, the operator can plan Rehire again in a fresh session. If the first run is still
queued, the planner returns `active-run-exists` for the same canonical email. The dialog shows
that the item already has a run in progress and offers **Go to queue**.

In a workflow that allows one active run per item, a Start is refused with `RUN_START_ITEM_RAN_AGAIN`
when a run of its item was created after the plan and has ended. An active run of the item refuses the
Start as before. A start request that arrives late therefore cannot add a second run. Workflows that
allow parallel runs have no such check.

After Pause, Resume, Rename, Run next or Cancel applies, the command service folds committed
changes into the Queue projection before replying. The day read waits for the read model to reach
that position, even when the open Queue has received no events. Delete checks attempt history.

Read-only `/api/v1/run-commands/:commandId/resume-result` returns a local-operator Resume's target
and the runs its audit changed, with each run's version before and after, or `unavailable`. Resume
readback confirms only when the reported runs equal those changes, the selected run's change starts
at the expected version, a nested run's Resume changed that run alone, and each changed run reads
back unpaused at or after its recorded version.

The BFF stamps `requestedAt` when it admits an operator command, so OCR review readback compares
every other field of the recorded request with the one sent, both after the reply and on Check
result. Shell command readback reads the served state again on the readback waits when a read is
overtaken by the projection, retryable or disconnected, and gives each read a 10-second deadline.
A read still unanswered at its deadline is aborted, so the BFF detaches it. Shell readback reads
and the OCR review readback's `review` section read go out without the `x-relay-tab` header, so
the BFF serves them outside the tab's latest-wins read slots: a readback read or retry never
replaces a foreground read, and a foreground read never replaces a readback read. Any other read
failure, a read past its deadline and a state that still does not match leave the command
uncertain.

Sessions, Account, Settings and person preferences give each command readback attempt three seconds.
The attempt passes its cancellation signal to the client request. When it expires, the request is
aborted and readback continues on its existing wait schedule. An expired read contributes no new
value. Sessions applies the same deadline to direct day and worker command result reads.

The review projection supplies edit availability and the current approval-gate target. The shared
Records renderer receives canonical form fields, raw local drafts, native inclusion state and source
artifact identities; an image URL refresh does not reset its zoom. Corrections re-admit changed
fields through the OCR model while preserving untouched answers and source evidence. Autosave sends
one revision-bound record change at a time. Emergency Contact corrections carry the complete
reviewed address choice when present, including during phone-only edits. Command settlement compares
the exact choice and all six fields in native readback, including Check result after a lost reply.
Controls remain locked until the displayed revision
reaches confirmed native readback. Approval binds the current gate version, review digest and exact
selected membership, then verifies the persisted snapshot. Readable child workflows appear in the
catalog for review without gaining public start authority. Served Add record uses the same revision-bound
client and uncertainty checks; [data intake](data-intake-and-edit-data.md#44-durable-extracted-records)
owns durable creation, operator provenance and source binding.

Run detail may mark one step in `timeline.steps` with `childWait: true` for the header attempt.
A marked active step on a running parent waits for children. A marked blocked step on a blocked
parent waits for a child issue to clear. One authority snapshot must link the waiting child
through current delegation groups to a single timeline step. Parallel members may share that step.
While retries span several steps, none gets the marker. Once only one step still waits, it gets the
marker even if another step started the refresh. A cancelled child that satisfies its join leaves
other waits visible. If its cancellation source is unavailable, the child blocks its own step.
Ready, cancelling or cancelled parents omit the marker, as do stale attempts, changed workflow
contracts and unconfirmed matches. Step state alone cannot establish a child wait. Older snapshots
may omit the marker.

Run detail includes `header.claimed: true` while a worker holds the run in the same snapshot.
This includes validation and the time before the first event. A claimed run is Running or
Cancelling and has no `childWait` marker. A queued run can also show Running, so status alone
cannot tell the dashboard that a worker has started the next step.

Ship the dashboard and backend together. Strict clients reject run details and run panels that
include either field, and Queue rows that include `childrenReady`, if the client does not recognize it.

Run detail may serve a `childRetry` action for the current failed OCR child while its unapproved
parent can join it or qualifies for an authenticated read-only refresh from review or completion.
Queue rows, linked-run chips and detail select the same panel kind from authenticated review availability.
The Logs body shows Retry and dispatches the existing `run/retry` command through the shared
executor. The action binds the exact child revision;
readback verifies the immutable source and the replacement's native `retryOf` and parent identities.
If the reply includes a parent target, it must match the parent named by both attempts. Concurrent
retries for different members each read their own attempt details.
After a lost reply, the retained exact command may be replayed after the action disappears if the
original failed child and revision still match. A root run or changed revision cannot use that path.
Successful, replaced, paused, approved and uncertain-write children have no retry action. The native
refresh holds the parent until all accepted replacements settle, then resumes the same run to
rebuild its review.

The command envelope carries `commandId`, `requestedAt`, `requestedBy`, `source`, and optional
`reason`. The request adds its exact `family`, `type`, target, and payload. Run targets use
`runId` and `expectedVersion`; pool targets use `workflowId` and a nonnegative `expectedVersion`
where zero means verified absence of a pool row. Live Stop requires exact `membershipRevision` and
`controlBasis`; its optional lease version is observed request evidence. Remove and Retry also bind
the pool version and workflow. Pause, Resume and browser controls retain their served basis; browser
commands bind the physical `browserSessionId`. Settings uses `expectedRevision`.
Do not substitute patch revisions, another attempt's identity, or current form values at settlement.

`app/commands/command-result.ts` is the shared settlement owner. `CommandExecutor.check` reconciles
a retained uncertain single command with read-only native application evidence, preserving the
original actor/client and the current authority/request scope. Missing or mismatched evidence keeps
the original reservation; it never dispatches or replays the command.

| Wire `state` | Settlement | UI obligation |
| --- | --- | --- |
| `applied` | `kind: applied`, `replayed: false` | Show acknowledgment, then authoritative readback/projection |
| `already-applied` | `kind: applied`, `replayed: true` | Show the original operation's result without duplicate execution |
| `confirmation-required` | `kind: refused` | Present the exact `message` and `warningDigest` for explicit confirmation |
| `conflict` | `kind: refused` | Show `currentVersion`; reload authority before a new decision |
| `rejected` | `kind: refused` | Show the closed `code` and mapped message; retain the relevant draft |

Applied results require nonempty `affectedTargets`, except a canonical notification collection with
`matchingCount: 0`: it returns `affectedTargets: []` and `noChange: 'no-matching-notifications'`.
The audit and client readback bind this marker to that exact collection request. Its audit records no
version changes, affected dependencies, or write resolution, and its result carries no settings fields.
Replay preserves the marker in `already-applied`. Unmarked empty results, tagged nonempty results,
and marker claims for other requests refuse validation.

A Start's applied result returns once its runs commit and never carries `workerStartup`; worker
startup runs after the reply. Confirmed readback closes the Start dialog
and shows the started toast. A startup that fails later shows on the workflow's worker
cards and in the sticky queued-run notice. A queueing Resume or Retry keeps its applied result
and run targets when worker startup fails; its `workerStartup` field distinguishes refused startup from
unknown startup without changing enqueue authority. Startup failure remains a terminal diagnostic.

A pre-dispatch validation failure can say Nothing was sent. A failure after dispatch is unknown:
the backend may have recorded the command. Retain the original request/command identity and check
that attempt before another submission. A Start follows its own read-only lookup above and blocks no
other start. Unknown external writes remain parked and offer
`recheck-write` or `resolve-write-absent` with exact intent identity. Recheck reads the real system;
the operator does not supply completion proof. A matching record settles
the write only with declared [attempt attribution](write-safety.md#attempt-attribution), including a cancelled run’s later answer, or, when the
contract declares none, with the exact termination transaction ID the operator entered or the
operator's Saved answer to a contract declaring complete and stable membership and a typed record identity.
The served `answer-parked-write` action is resolved by the server to `recheck-write` with
`operatorConfirmedSaved`. Direct authenticated commands carrying that marker attest the operator's answer
for the occurrence. Check again never settles. Otherwise the write stays parked. These commands never
auto-retry. Navigation shortcuts to Review, Resolve, or
failure evidence do not execute a command. Machine verification is not operator approval.

Start uses `start-run` with `workflowId`, `startPlanId`, `expectedVersion`, and matching descriptor,
config, ingress/canonical schema, and input fingerprints. Omission forms use the declaration's
schema and send parsed output. The raw-draft fingerprint invalidates plans even for incomplete
edits; each async settlement retains its dispatch fingerprint. Confirmed cancellation creates no
new run. Rerun creates a new attempt with explicit lineage, never overwrites the original.

The workbook catalogue serves rename, pin, tags, source and type changes, Sync, and removal.
Catalogue actions check both the catalogue and content revisions. The immutable action record
supports a read-only result check after a lost response. Removing a spreadsheet preserves captured run evidence.

Mapping Save and Use for all worksheets check the expected content version and share a held intent.
The queue checks the originating workbook visit, write access and exact draft before dispatch.
If a list refresh is pending, it waits for that read and checks the visit again. A list that
omits the workbook or disagrees with its creation time, version or save time holds the write.
Relay retains that evidence by library ID across delayed opens and save readbacks. A confirmed
save advances a matching list revision only if no list request intervened. Reload columns
and queued recovery use the list generation from the original dispatch. A later list must
match the successor before another write can start. A typed version conflict invalidates
the open revision for mapping saves and copies. Closing that workbook starts a fresh list
read and supersedes any pending list. The next edit checks the reopened revision against
that list. A successful save and ordinary close need no extra list read.
After a lost reply, a queued edit can
check the earlier intent by reading it back. Even an exact match leaves later edits unsaved.
For an unconfirmed write, Reload columns
reads the workbook and checks its library ID and creation timestamp. The expected next version
with an exact pending-content match confirms the saved content. Save requests and replies
carry no operation ID, so Relay cannot tell which request wrote an identical mapping. A version
above the original expected version prevents the earlier save from applying there. If that request arrives later, Relay refuses
it with a version conflict and records a separate refused receipt. Exact confirmation of an earlier write
retains subsequent draft edits as unsaved against the confirmed version. If the newly read
content differs from the earlier write and later edits are pending, Relay keeps the draft held.
Relay accepts the read only while the draft, write access, and read authority still apply.

At the original version, Reload requires the Save's HTTP 500 `WORKBOOK_STORAGE_FAILED` response
under the current read authority. It then uses `GET /api/v1/workbooks/:libraryId?saveState=1`,
an uncached read that returns strictly validated `libraryId`, `createdAt`, `version`, and
`hasQueuedOperation` from one snapshot. The identity and version must match the workbook read,
and `hasQueuedOperation` must be `false`. This releases the draft for later mapping edits
while leaving the earlier save unconfirmed. A lost or unreadable reply supplies no completion
proof, so the same version and an empty queue cannot release the draft. Reload only reads. The
preview separately checks cell continuity before retaining selection when it adopts a
saved version. The Spreadsheets link leaves the draft and its original save intent in the current
adapter. Reopening the workbook uses the retained draft and the same reconciliation evidence.
[Dashboard surfaces](dashboard-surfaces.md#spreadsheets), including the cancelled save question.

Runs read the current spreadsheet and bind its library ID, worksheet ID and content revision at
planning. Start confirmation and live row choices check that revision. Old run reference envelopes
keep their original bytes for historical evidence.

Runs with captured workbook references advertise the lazy `workbook-writes` section. Native receipt
events order its existing Logs decision rows. Their `order` is the cursor in `timeline.db`, the same
sequence as the run's Logs rows. An event that `timeline.db` does not hold follows every stored row. Row choices carry the original receipt digest and live
workbook revision; confirmations send only worksheet/row identity through `resolve-workbook-row`.
Readback requires both the resolved original receipt and the applied command-derived operation.
Refused live revalidation refreshes the served choices without changing the retained write values.
The same section's optional `referenceChoices` carries Onboarding read choices separately from write
operations. `resolve-workbook-reference-row` binds `referenceTarget` to the run, gate, exact reference
digest, type, key and live revision. Its payload contains only sheet and row identity. The server
rebuilds typed chosen values, records the canonical gate result and resumes once; it creates no write
receipt. An unavailable choice has zero candidates. Successful readback uses the resolved chosen
evidence and native run version. The Logs wiring dispatches the decision through the shared command executor.

Served Run and Rerun have no worker choice in the form, request, response or retained start plan. Starting
uses the workflow's live workers and starts exactly one when none is live. Only Sessions Add workers
adds more. The start command consumes the accepted plan without a worker field.
Pool admission and replay follow [execution and sessions](execution-and-sessions.md#113-capacity-for-a-submitted-start). A cancelled run stays cancelled after its save answer.

Bulk commands preserve a parent request and per-run child outcomes rather than claiming all-or-none
success. A refused or unknown child cannot become an applied count. Queue publication faults after
commit are reported separately and the response retains the recorded child outcome. Deletion uses
the actual parent boundary and exact target revision; confirmed deletion clears selection before readback.

Settings distinguishes persisted and active revisions. Ordinary saves debounce 700 ms, credentials
1200 ms, or flush when focus leaves the whole field. Pending attempts lock controls. Only matching
acknowledgment and readback create a saved toast. Conflict, refusal, and uncertainty preserve the
draft and original attempt, with explicit recovery rather than a blur-triggered retry.

Readiness reads during an active Run preflight await that check's settlement. The previous report
remains visible as checking, or the surface shows its checking state when there is no report.
Actual read failures and invalidated authority remain explicit. A 200 expired-readiness response
carries `PREFLIGHT_EVIDENCE_EXPIRED` with its last report; only that validated expected expiry is
excluded from generic failed-read diagnostics.

## Paging, events, and reload

`app/navigation/url-state.ts` and `ViewRouteSchema` own public page coordinates. Search typing
replaces history; selection, page, wizard, and breadcrumb navigation push it. Native Back/Forward
uses the same owner. Private values, uploaded bytes, pending commands, OCR edits, read receipts,
and workbook history never enter URLs. Drafts survive navigation within the mounted session, not
reload. Reloading a URL cannot recreate a locally created run or private draft. Unknown targets
remain unavailable. Workflow selection, appearance, and keyboard preferences have separate browser
preference owners.

Queue and Logs retain all loaded records in the DOM. Offscreen layout deferral and row reuse
reduce layout work without bounding memory. Backend cursor pages must preserve complete
search/copy/jump behavior and distinguish loaded rows from authoritative total counts. Analytics
serves snapshot-bound filtering and sorting before slicing 20-row pages; the browser consumes that page without slicing it again. The Spreadsheets grid searches the selected worksheet. Archive is unmounted.
Served shell search reads the backend cross-date index one signed `sc1` page at a time. Pages must
share query, facets, snapshot and authority total; the count of all runs uses `totalMatches`. A failed
page adds no rows, and its Retry sends the same cursor. Stale responses cannot replace a newer query. Historical evidence and stored
reports keep their identity and migration authority.

`useDashboardDay` opens one day subscription only when its composition needs served data. The
subscription states are `connecting`, `live`, `reconnecting`, `degraded`, and `stopped`.
`DashboardStreamEnvelopeSchema` names `hello`, `snapshot`, `change`, `reset-required`, `health`,
`notification-publication`, and `run-notes`.
The client holds projection generation and `pc:<number>` cursor. A generation change resets both
snapshot and cursor. A snapshot behind the held cursor is stale; a same-cursor snapshot replaces
the day. Each `snapshot` and `change` carries a cursor and a storage position.
A `change` names the previous cursor on the connection in `after`.

The dashboard pins the subscribed Queue day and optional run panel in the read model.
If the opening handoff fails, the hub closes the subscriber and releases any pins it acquired
before returning the error to the caller.
After the opening handoff, the stream takes the day and panel directly from each committed
model frame. A changed day arrives as a snapshot at the model sequence. A panel from the
same frame travels with it. A panel-only update arrives as a rows-only change.
The host applies each frame to its cache before notifying subscribers. A new connection
starts from the current model position and receives subsequent publications in order.
The stream holds delivery during model startup and rebuilds. Connections that open during
either hold receive the hello and wait for `generation-changed` when the model goes live.
The outbox stays bounded during the hold and waits for that reset even after overflow.
A degraded model refuses new connections and closes open ones with `DASHBOARD_READ_MODEL_UNAVAILABLE`.
The closing error carries the same lane failure cause that the model host records.
A frame applies a body or refusal only to pins whose current open request it acknowledges.
The acknowledgement covers the latest processed request across views, including releases.
A temporary opening read can release after the stream acquires its own panel pin.
The installed stream records panel selection order for opening, resume, pushed updates and
recovery. A retry records its selection when it takes the cached body or receives the requested
body. A tab can cancel a read without changing which stream owns the selection.
After delivering a panel, the stream omits queued panels selected earlier. It still sends their
Queue snapshots and cursors. Panels selected while capture completion is pending arrive in order.
The seeded dashboard keeps its projection-driven reads outside this ordering check.
A refusal closes those subscribers and leaves other topics and later opens live.
A reconnect across a day snapshot starts with a fresh snapshot. A resumed Queue takes its first
current pinned body. A fresh Queue compares its opening snapshot's worker revision with the first
pinned body. New worker facts can advance the Queue and open run panels at the same storage sequence.
When a Duo lease expires, subscribers to the same Queue day share one pending refresh. They wait
for its acknowledgement even if the lease expires during opening and the worker revision stays fixed.
A panel update waits for the frame that acknowledges the refreshed facts. When worker facts advance
during the opening handoff, the panel takes the first body acknowledged by its new pin. Once a pin
has its baseline, an unchanged body adds no envelope. An opening panel pin sends the cached panel's
sequence as its minimum position. When the host has no panel, it sends the model position observed
before the opening read. Panel recovery checks both the panel position and its acknowledged request.
The recovery open carries the minimum position to the model worker.
If the cached panel was built before that position, the worker renders it again even while another
subscriber holds a pin. This can complete recovery without another commit. If worker facts change
while a recovery read waits, that same read waits for a body that reflects the newer facts.

A change at or below the held cursor is ignored. A change whose `after` is above the held cursor is
a gap. Missing baseline, gaps, and invalid row application trigger a resnapshot. A reconnect is
resumable while every retained change above the presented cursor is still held; the server then
replays them and closes with a `change` that carries no day part. That change holds the open run's
panel and the notification and Settings rows already read. Rows still being read follow in a second
`change`, so a slow row does not hold the panel. Malformed envelopes and HTTP stream failures stop
with visible error, except a retryable 503 such as `STORAGE_SNAPSHOT_CHANGED`, which reconnects like network loss;
`GET /api/v1/dashboard` makes three attempts in total on the same refusal: the first and up to two retries, 250 ms apart.
`GET /api/v1/preflight`, `GET /api/v1/workbooks/**`, and the Start run checks' `GET /api/v1/settings/editable?view=launch` and
`GET /api/v1/bootstrap` make the same three attempts after a read deadline, a network failure (including a body cut off in delivery) or a retryable
503. Cancelling one of these reads between attempts clears the wait immediately. The cancellation
starts no further request and adds no failure report. A reported failure names its cause
(`read-deadline`, `network-failed`, `response-json-invalid`). A preflight 200
outside the readiness contract reports `response-contract-invalid`, `readiness-code-missing` or `readiness-report-missing`.
In the read-only sample dashboard, a registered workflow or dashboard readiness request returns
`unavailable` with `PREFLIGHT_SAMPLE_READ_ONLY`. This expected result blocks execution without
reporting a failed installation check or a transport error. Sample bootstrap omits its optional
preflight report because no installation checks were observed. Installed bootstrap retains its observed
report. Start and Rerun read readiness before requesting preparation or an OCR connection check,
including when a previous check offered retry. The workspace-bound Settings launch view serves
runtime status and protected-setting presence only. The backend authenticates and decrypts the protected record to
learn presence, then discards its values; an unavailable, invalid or conversion-held record is served as `unknown`. An unproved source
closure, a credential store of another owner or a superseded workspace fails the read. Account editing reads its own document. Missing readiness with deferred preparation holds
the OCR connection check until preparation starts. Both commands require a confirmed installed
environment, even when the readiness read returns an installed report. For the typed sample response,
Start and Rerun show the dashboard's own read-only sentence, never the served reason. An unknown workflow still fails the read.
One-click Rerun requires installed access from the original click through submission.
Losing access or opening Settings ends automatic launch. Returning to the dialog requires
an explicit Start and a fresh provider check when the run needs OCR.
An explicit Start without a usable command binding keeps the dialog and its inputs and shows the
`DASHBOARD_AUTHORITY_REPLACED` alert. It sends and retains no submission.
The environment also gates Start and Rerun submission, readiness preparation, queue and Logs mutations, decision commands, notification changes and Assistant commands. A refused environment never dispatches these writes or records a new command attempt. Assistant History reads saved conversations without importing, creating or selecting on the server. The displayed selection is local while the dashboard is read-only.

An access transition invalidates the Assistant History resource. After access returns, History waits for a fresh read. Run command and rename dialogs close when their command scope changes. Focus then moves to the dashboard main region. On an ordinary close, focus returns to the launching control if it can receive focus, or to the main region. After recovery the operator opens a new confirmation or rename dialog. An open inline queue rename also discards its draft on access loss, including blur during field removal, and requires a new edit after recovery.
Network loss resumes using `lastEventId` and `lastProjectionGeneration`.
Superseded stream completions cannot reconnect the new stream.
An overtaken snapshot 503 still reaches the reconnect handler. Overtaken snapshots and browser aborts send no failed-read report.
Other stream transport reports name the `dashboard-day` and optional `run` topic kinds, with the HTTP status when one arrived.

A day subscription can request `deferMonthCounts=true`. Its first snapshot sets
`monthCountsPending: true` and carries an empty `payload.monthCounts` while the counts are pending.
Reading past that snapshot starts the full month-count proof. The stream sends the result in a
later `change.monthCountResult` with `state: "available"` and the count array as `value`. A proof refusal
reports `state: "unavailable"` with code `DASHBOARD_READ_FAILED`. A resumed subscription requests
the counts again. The proof starts only once the connection has sent everything it holds. An opened run's
logs can still wait for a count read that is already running. Later full snapshots carry proved counts in
their payload. The ordinary day subscription supplies month counts in its first snapshot.

The dashboard client always requests `deferMonthCounts=true` and renders the day from the first snapshot.
`onDay` reports a `monthCounts` state: `pending` for a snapshot with `monthCountsPending`, `ready` once
`change.monthCountResult` is merged into the held day or when a snapshot carries counts, and `unavailable`
after a refused proof. The startup deadline client forwards that state unchanged, including on a stream
opened during startup that stays open afterwards. Run-data freshness reads counts only while the state is
`ready`. Counts cover only the month of the subscribed day, so `run-data-changes.ts` compares them with the
last ready counts of that same month. Moving the Queue to another month leaves reports on the first month fresh. An empty ready month still
reports its removed runs. The client keeps the last 12 months it served. If the first frame of a session
already carries its counts, they become the baseline and refresh no other day. If its counts were pending, the
first ready frame checks them against reports already loaded, including days that lost all runs. After that,
a first visit to another month checks days with runs in the frame or a retained report. Both checks include
the daily totals of a separate Assistant period while it is displayed. A report still being
read at that check is compared when it arrives, and only its days with different totals change. A cancelled or
superseded read is never compared. A refused read waits for Retry. An evicted baseline makes every day in the month count as changed.
If a report that includes a visited month is read while the Queue is on another month,
or its read is still open when the Queue leaves, the client drops that month's counts. The next ready frame
for the month then marks every day in it as changed. No surface renders month counts, so the pending state
has no visible placeholder.

Every `snapshot` and `change` also carries `rows`: whole read-model values for the connection's
topics, never patched. A Settings or notification list read still pending when the first day
snapshot is framed follows it in a rows-only `change`. A refused Settings read still delivers
an unavailable row and retries while the connection is owed the value.

If publications overtake all three opening day reads, the last attempt waits up to five seconds
for the inbox. The snapshot can advance to the latest publication cursor only if the inbox covers
the highest publication sequence in the same model generation. The pending subscription tracks
that sequence even after replay eviction. A fresh status read covers intervening status moves.
A missing proof, a newer snapshot boundary, or an intervening change the day and rows cannot
cover leaves the retryable `DASHBOARD_SNAPSHOT_OVERTAKEN` response in place.

Between snapshots, the outbox keeps only the newest queued change that carries notification
status alone. It keeps that change at its own cursor and preserves every live publication in
order. A full queue still resets the connection if the next entry cannot replace a queued status.
A `run:<runId>` topic adds that run's `run-panel` row: the run detail, the
whole log as one page, and the available captures, identity-gate, parked-write, failure and
workbook-writes sections, read by the same queries the run routes serve, or `refused` with the wire
error the route would have answered. Both the stream and the panel batch require `logs.rows`
and reject a separate `logs.notes` array. Each note travels in its row. The browser derives the
note list from those rows when it builds the Logs snapshot. Paged sections retain their note
list and `run-notes` still carries committed notes. Rows are never retained or replayed. The hub
verifies captures for each pushed panel and shares the result across connections to that run.
Each outbox hands envelopes out in cursor order once its
own rows are in, so one connection's slow read holds no other connection. The panel tracks its own
model body independently of the Queue position. An identical panel body advances its watermark
without queuing another row. A pushed panel's retry or a missing committed-note target recovers
from a body that acknowledges the run pin and worker-fact refresh. A read is cut off after
5 s and sent as a retryable refusal; a timed-out or failed read, or one refused with
`READ_LANE_RESTARTED`, is read again every 5 s while a connection still has the run open. A cut-off read's cause row names the phase
it was in and the time it spent preparing, waiting for pending timeline writes, on the read lane and finishing. A run read
waits for queued timeline work that affects its requested runs before opening the lane's log snapshot.
If that work is pending without a queued drain, the read asks the writer to flush the batch
and waits only for the relevant acknowledgments. An unrelated flush can remain queued while the read
serves. If the read is aborted, its commit wait ends and the writer continues processing its queue.
After one failed read, Logs keeps showing the run's last logs. After a second in a row it hides them until a
read works. `subscriptions/row-store.ts` records which runs failed twice, each `LOGS_IDENTITY_REFUSED` or
`TARGET_NOT_FOUND` refusal and each panel not yet checked, and the old logs stay hidden until a panel passes the identity check. These records outlive a run or day change.
The model lane pins active and open run details and panels. Each render records the run keys,
checkpoint items and SQLite tables it reads across native and history snapshots. A matching commit
refreshes pinned bodies at the committed sequence and drops unpinned copies. The model also refreshes
pinned bodies when the presentation log advances or worker facts change. A read waits for a live
model within its deadline or fails with `DASHBOARD_READ_MODEL_UNAVAILABLE`. Capture availability
is verified for each request. In one tab, a newer detail request for the same run or a panel batch
for the same set of runs supersedes the pending read with HTTP 409 and `READ_SUPERSEDED`.
Navigation serves lazy sections, log search and attempt history. Any other refusal the read
returned is not retried. Overflow, close and generation change empty the outbox and abort reads nobody else is owed.

Eligible native step notes ride a `run-notes` envelope directly from the timeline writer after commit.
It leaves the day cursor alone and can pass a pending panel read once the run's initial panel has
arrived. The browser applies notes above the full log's timeline position to the matching run
and keeps them until a full panel covers that position. The handoff reads the whole log on
reconnect. Action notes use the full panel path to reconcile recorded step membership and verify
captures through the existing queries. Confirmed-action and recovery notes also use that path.

Notification subjects use the registered title projection and the matching retained evidence receipt when a workflow declares one, through the same canonical title resolver as Queue. Unavailable or refused title authority withholds the subject without falling back to a checkpoint or guessed name; a readable linked run and descriptor still serve the workflow-only context. Other declared subject projections retain their checkpoint identity checks. Workflow-only previews omit the subject and retain the reason. A retained failed-row summary can supply that reason when the source publication is unavailable only if it exactly matches a current error-catalog sentence; other retained summaries leave the reason unavailable. Toast eligibility still requires the source-event policy. Run rows show the unavailable notice when their context or display reason cannot be read. This display context belongs only to the served inbox; durable notification summaries and OS delivery are unchanged.

A newly opened run renders and publishes in its own model step, ahead of the other waiting views.
The next step publishes those views even if more runs have opened. A run render discarded because the
authority moved goes first again.

The model worker indexes notification candidates by run and refreshes publications and inbox
state table-wide. The worker validates and serializes separate bodies for the inbox, each
destination and each collection operation. HTTP serves those strings directly. The observer
decodes only candidates and diagnostics. Stream refreshes decode only the inbox. During a rebuild, reads wait for a live view until their deadline and report
`DASHBOARD_READ_MODEL_UNAVAILABLE` if the view stays unavailable.

Opening a notice owns one destination read through target lookup, day verification, and the
required run detail. Closing the panel, replacing the click, or navigating elsewhere cancels the
dashboard's pending requests. The server stops a target model read when the request disconnects
or its deadline expires. While the window is hidden, the click waits before sending a new read or
retrying a busy day request. A refused lookup leaves the notice unread and you can select it again. Relay marks
the notice read only after the verified destination opens.
If a sample notice opens Settings and its discard confirmation is answered while hidden, Relay
keeps the draft and leaves the notice unread.

The stream hands off the inbox in a separate actor-keyed `notification-list` row with the same
list as `GET /api/v1/notifications`. Inbox refreshes carry that row independently of the queue
when read state, membership, snooze expiry or display evidence changes. Display context is reused
while the notice and linked run revisions and their display evidence still match.

An `assistant` row says which chats changed. It holds a server start ID, a change number and up to 20
recently changed chat IDs with their own numbers, and no text or person. Relay sends it at most 100 ms
after a stored message, reply, queue or chat change, a run notice, a new task, a task step or a stop.
A run that a chat started or watches also reports the chat within about a second of a state change. A saved draft or an expired chat does not send it. When the change number moves, the
dashboard reads the chat list with the attention count. A chat list or chat that was just loaded is not
read again while its number stays the same. When the number of the open chat changes, it
also reads that chat, even with the panel closed. A hidden window reads once on return. A new server ID
makes the dashboard read the list and the open chat again. When the row lists 20 chats and the open
one is not among them, the dashboard reads the open chat after every change, because a dropped chat has
no number to compare.

After each authority commit the stream opens the listed row and destination together at one
model position. It retains the original occurrence even if another arrival folds into the same
notice while the read waits. The stream assigns cursors in publication order and requests a
fresh snapshot if a read fails. A retained arrival
can replay on resume at its original cursor. Its listed row replaces the affected notice or
storage group in the inbox, and handoff reads never synthesize arrivals. The stream and client
validate actor, day, descriptor and generation,
and the mounted subscriber retains its request/client scope. Only eligible committed source events
can toast, once per source; snoozed rows and control revisions do not toast. The adapter applies the
eight source-event policies and shows catalog notices for missing source evidence or backfill gaps.
Snapshot/status reads remain the inbox authority. Read state does not resolve urgency.

Keep loaded rows during reconnect and show connection authority separately. A new day/request
cannot paint the previous request's result. Detail refresh follows the selected run's revision,
not a remembered timestamp. `state/served-clock.ts` derives elapsed time from the server instant
and monotonic browser time. Terminal durations stop at `endedAt`. Missing timing remains explicit.

### Recurring dashboard checks

- The clock, eligible five-minute idle refresh deadlines and pending pause, update or recovery
  checks run once a second while visible and immediately on return. A clock read is due after a
  measured gap between elapsed and wall time. A failed read can retry on visible return, on visible
  day-stream recovery, or from the date failure notice. Idle refresh waits for acknowledgment.
- While Analytics is hidden, day pushes can invalidate its active report. The visible report reads
  the latest population and its selected drilldown. Superseded requests close through the selected
  day and Logs reads.
- Assistant follows server revisions even with the panel closed. A visible conversation follows
  queued replies every two seconds and direct progress every 500 ms. Opening Chat History or closing
  the panel stops both timers. Failed reads retry after two seconds while the view is open.
  Missing run links get up to three checks. Hidden windows catch up on return.
- Sign-in keeps its own deadlines and one-second onboarding checks. Live streams reconnect on loss.
  Uncertain commands read back at 0, 250, 750 and 1,500 ms without repeating the write.
- Other timers handle request limits, bounded retries, delayed edits and temporary UI states.
  Frames handle focus, measurement and transitions. Subscriptions follow their mounted owner.

## Acceptance

The checklist's acceptance files live under `tests/dashboard/`, grouped by source owner.
`tests/dashboard/state/use-bootstrap.test.ts` checks session admission and cancellation of superseded requests.
`tests/dashboard/app/dashboard-screen.integration.test.ts` checks the predicted stream handoff and invalid-link recovery.
`tests/dashboard/client/subscriptions/subscription.test.ts` checks cursor idempotence, stream failure
classification and reconnect/resume. `tests/dashboard/app/dashboard-app.command-refusals.test.ts`
checks refused commands through the mounted app. These checks do not establish live service admission.

Boundary checks in `tests/architecture/dashboard/` cover wire connectivity, browser import closure,
Fast Refresh exports, Settings vocabulary, and the absence of phone capture. Performance fixtures under
`tests/perf/frontend/` prove complete search/copy/selection, interaction, and heap cleanup against
Queue and Logs without HR services. Visual wiring is checked against the approved mock with `/verify`. No source schema, assertion, membership, timeout,
or coverage floor changes merely to make wiring pass.

[Dashboard surfaces](dashboard-surfaces.md) describes mounted behavior, including Logs after Cancel.
[Data intake and Edit Data](data-intake-and-edit-data.md), [write safety](write-safety.md) including Cancel of a waiting save,
[execution and sessions](execution-and-sessions.md) including startup close of an interrupted cancelled-save read, and [clock, configuration, and secrets](clock-config-secrets.md)
own their backend policies.

## Launch-time person storage upgrade

On Windows, `relay.cmd` runs the production bootstrap with portable Node and opens a dedicated
Edge app profile. Its parent owns the backend child and a random IPv4-loopback stop broker.
`relay.cmd stop` reads a private capability under `%LOCALAPPDATA%\Relay\launcher`; nonce-bound
HMACs authenticate both the stop request and its receipt. The capability is never transmitted.
The broker forwards only the exact IPC stop message, keeps repeated requests waiting through the
same drain, and reports success after a post-bootstrap receipt and the child's actual `close`.
It never escalates to process termination. A bare, uncaused Windows backup-custody refusal after
resource closure is a normal stop with an explicit backups-unavailable notice. Other failures
remain failures. The Windows backend is detached and hidden with no inherited console IO;
launcher death disconnects IPC and requests the same drain. A second launch authenticates with
the existing parent to reopen the app window. Failed commands print public reasons and keep the
command window open. The operator closes the Edge window separately.

The broker record is written and flushed to a unique private stage before publication. Windows
uses same-directory `MoveFileExW` without replacement; POSIX uses exclusive link publication and
removes the stage, admitting its two-link transition only for this ephemeral control record.
An interrupted stage cannot become a partial `broker.json`, and a second publisher cannot replace
an existing owner. `scripts/dev/relay-broker.ts` writes and reads the launcher record.

Dashboard bootstrap upgrades supported registered READY person databases before shared runtime
admission, HTTP listeners, notification producers or account providers. The same lifetime listener
retains stopped exclusive custody through source inspection, verified backup, migration and current
readback. A person-specific upgrade refusal holds that profile while boot continues for other people. Unproved native closure or unavailable machine maintenance custody can stop startup.

The application listener serves the installed public reads `GET /api/v1/environment` and
`GET /api/v1/profile/state`. The seeded dashboard binds the same two reads on its own listener.
Both use the shared local request guard. It requires a loopback Host on the bound backend port
or the configured frontend port when one is registered, and an absent Origin or one that matches
the Host's HTTP origin, including the port. The environment read reports the runtime profile
and includes the scenario for seeded launches. It opens no workspace and issues no session
credential.

The dashboard reads `/api/v1/profile/state` on its own origin. An installed opening issues
`x-relay-session` for protected requests. A reloaded tab checks its saved session and any saved
draft credential before trying an uncredentialed read. Only a successful signed-out reply without pending settlement
permits the next read. Ambiguous results preserve recovery evidence. The tab never repeats
Finish, Cancel or Erase automatically.

A state read without a credential opens the sole ready workspace. A genuinely empty installation
creates a workspace with a bound database and empty encrypted credential records under the
profile lock. The fresh response has `duoState: "not-set-up"`. Bootstrap identifies the configured
operator. An existing workspace retains its identity and attribution.
Settings → Account stores UCSD credentials through the protected Settings command. Missing
credentials, Duo and timekeeper details still block workflows that require them. The Account screen
uses the same Duo endpoints for first-key setup and replacement. First-key Begin binds the
operation to the active workspace, session epoch and protected Settings revision. The installed
provider binds the browser document, tab, origin and relying party. Its binding carries no
vendor-authenticated UCSD principal for the registration challenge. The first-key guard returns
`refused/scope` before granting enrollment custody, so the attempt cannot stage or publish a key.
A provider refusal can surface as `PROFILE_SETUP_REFUSED`. Synthetic fixtures exercise settlement
using test-only proof and establish no live vendor compatibility.

An explicit Set up Duo action sends Begin with an empty body. Only the current session for the
same workspace can rediscover a first-key draft. An older epoch or a changed protected Settings
revision permits cancellation only, with a verified empty key list. When Begin returns
`cancelOnly: true`, the separate screen offers Cancel setup with the returned operation ID as its
sole action. The dashboard sends no status poll, browser or ceremony request for this draft.
Account offers a fresh Begin only after successful cancellation and readback of the same active
workspace and epoch, with `duoState: "not-set-up"` and a verified empty key list. A refusal, lost
reply or failed readback holds the cancellation screen and directs the operator to reload.
While held, the current Duo setup operation rejects further actions and sends no polling requests.
Opening settles interrupted cancellation when safe. Each new Begin requires an operator action.
Commit and cancellation use profile state and the key list for readback. A lost reply leaves
the outcome uncertain until readback.

Concurrent reads share the opening result. Unavailable authority keeps the workspace closed.
More than one ready person returns `PROFILE_MULTIPLE_PEOPLE` with the count, including on
uncredentialed reads while a workspace is mounted. Foreign origins and stale credentials
cannot acquire access. Startup settles interrupted session closure before opening.

**Erase Relay data** requires explicit confirmation, the issued credential, the selected
profile and its epoch. The tab preserves its continuation credential while erasure is unresolved.
Only an HTTP 200 signed-out acknowledgment without pending logout or resume clears the
credential and triggers one uncredentialed state read for a fresh workspace. Refused, nonfinal
and lost replies keep erasure locked across Settings navigation. The dashboard waits for an
independent recovery check without automatically opening a workspace or resending the command.
When startup withdraws an unfinished erasure, the active profile state carries `deletionNotice` with
the reason and Assistant result. Dismissing it posts its `noticeId` and removes the stored notice.

`POST /api/v1/profile/account/details`
`{name?: {firstName, lastName}, initials?, timekeeperName?, timekeeperInitials?}` changes the current
session's Name, Initials, Timekeeper name or Timekeeper initials in its registry row. It needs at
least one value and returns `{state: "changed", account}` or `{state: "refused", code}`; `account`
carries `timekeeperInitials` beside `timekeeper`. Every value is checked before anything is written,
so one refused value changes nothing: `PROFILE_DISPLAY_NAME_REFUSED` for a name the profile rules
refuse, `PROFILE_INITIALS_REFUSED` unless the initials or timekeeper initials are 1 to 8 letters A
to Z, and `PROFILE_NAME_REFUSED` for a timekeeper name that is padded, has a control character, is
longer than 129 characters or has a word that does not start with a letter. The timekeeper initials
are a stored value of their own: changing the
timekeeper name leaves them as they are. `/profile/state`, bootstrap's actor label, the admitted
profile identity (`displayName` and `initials`) and the next run's timekeeper name and initials read
the new values. Separations signs its Kuali and date-change comments with the stored timekeeper
initials, admitted with the name from one identity read. A run already planned or started keeps the
timekeeper name and initials it captured.

### Workspace startup and legacy setup recovery

An active workspace opens before Duo enrollment. A headerless opening can show the seeded
dashboard after the typed environment read confirms a sample. Installed openings require the
profile credential. Settings keeps editing and Duo actions disabled until installed access is
confirmed. Account shows UCSD credentials, Duo, and optional workflow timekeeper fields. Existing
profile identity remains available for attribution.

Requests for retired local authentication operations, including `POST /api/v1/profile/account/password`,
receive the unknown-route response, HTTP 401 with `PROFILE_SESSION_STALE`. Account details remains an
active mutation. Its ingress requires an allowed Origin and JSON content type before parsing the body.

Startup migrates a supported pre-profile flat store into an empty profile installation before
composing the profile runtime. Stopped initialization can settle an authenticated recorded
Finish before upgrading the registered workspace. The first eligible state read opens the
workspace and issues its active credential. A saved draft credential gives the tab no authority
to select the legacy operation for Cancel, Finish or browser actions.

Before binding the dashboard listener, application composition checks remaining legacy drafts
and settles only operations with proved custody. A draft with neither a recorded Finish nor an
abort intent and no owned browser root refuses startup with `BROWSER_CLOSURE_UNPROVED` and retains
its recovery evidence. Proven whole-draft cancellation uses canonical erasure. Removing a local
key leaves a device already registered at Duo intact. The stopped storage and backup contracts
are in [Clock, configuration, and secrets](clock-config-secrets.md).

The typed profile client parses defined wire errors into public refusal codes. An expired startup
read reports `DASHBOARD_READ_FAILED`. An invalid response shape refuses authority. The read is
cancelled when its owner unmounts. See the [startup recovery actions](dashboard-surfaces.md#workspace-startup-and-duo). A cancelled run’s parked save stays in Logs.
For an admitted Duo setup operation, Show focuses the owned extension tab or recreates that tab
once in the same live context. Unknown method outcomes stay unknown. A closed
window is replaced only after the exact context close event, all tracked pages, the observed process,
and startup, tab, portal and pump callbacks prove closure. A lost worker-stop acknowledgment during
window shutdown is superseded only by that complete proof and validated owned-profile deletion;
otherwise its cause and the closure failure remain uncertain and replacement is refused. Show never
starts enrollment or submits SSO. Each successful Show or Open also focuses the owned browser
window, including its initial opening and a replacement after proved closure. A rejected attempt
initialization is awaited to settlement during cleanup; its Unknown result and refusal fences remain.
Explicit Open Duo reuses a successful opening within its context and retries a failed opening in
the same tab. A direct HTTPS `duosecurity.com` landing acquires no credentials and establishes no
enrollment proof. The bounded sign-in wait requires the sign-in landing.

Settings Preflight owns the OCR diagnostic presentation and request lifecycle in
`surfaces/settings/preflight/preflight-ocr-model.ts`. The profile-scoped shell composes it with the
existing account port for freshness and plan eligibility and the existing `testChatGptOcr` typed
client method for inference. The endpoint and canonical `ChatGptOcrTestResultSchema` remain under
the account transport; there is no second API or preflight-admission result type. A diagnostic is
never dispatched by readiness reads, reruns or scope refreshes. The shell disposes the diagnostic
before the account owner when the active profile changes or the page closes.

### Run reference and output plans

`WorkflowStartWire.requiredWorkbookFields` and `workbookReference` declare the required fields,
logical capture ID, key, mode and writable outputs. The dashboard sends one explicit
`workbookReferences: [{entry, libraryId, sheetId, expectedVersion, selectedRow?}]` selection
per entry. The browser cannot supply lookup keys, fields or write authority. Keyed workflows
declare `referenceKeys(input)`; planning derives the captured request from that callback and the
frozen static declaration. Each selected worksheet must map every required field exactly once.
Start refuses a missing mapping with `WORKBOOK_FIELDS_MISSING` and a repeated mapping with
`WORKBOOK_FIELDS_DUPLICATE`.

`selectedRow` binds to the selected spreadsheet, worksheet and content revision. It must match exactly one derived key.
The descriptor's `inputRun.workbookRows` must declare that logical capture ID, and its input field must equal
the derived key. The selected sheet/row pair must occur exactly once among that key's retained matches.
Expected unavailable selections produce entry refusals. Captured references bind canonical input before
identity, display and output planning. [Onboarding binding](workflow-model.md#11-shape) owns its typed values and execution authentication.

Each selected physical row remains an ordered ordinary submission with its entry-scoped reference.
Duplicate normalized emails and active identities remain explicit per-entry refusals. Accepted entries
become independent runs with `shape: single` through the existing fanout under one reviewed command. Selection never silently
deduplicates entries. Public `planned[].workbookReferences[].selectedRow` comes from the retained request.
The client verifies unique, in-range refusal indices, complete entry coverage and matching references for
each accepted entry before confirmation.

Interrupted Rerun submits the source run ID, revision and step selection with no submissions or
workbook picks. Planning and Start authenticate the retained input, manual values and workbook
references against that run. These plans describe one subject.

A workflow declares `plannedOutputs(input, references)` to project output facts from parsed input and captured references. These become `planned[].outputs` in the retained plan and public response and are bound into its input fingerprint. `src/models/dashboard/run-outputs.ts` owns the closed vocabulary: `workbook` with a known row count or `after-review`, a concrete `worksheet-archive` with its worksheet/row membership, or `worksheet-archives` with `after-row-choice` when packaging membership is unresolved. Confirm renders those served facts; absence never creates an output placeholder. A plan describes intended output, not a produced artifact.

## Local debug events

`src/models/failures/error-origins.ts` owns the closed cause vocabulary. Each trusted error class binds
its exact constructor to one row of static name, catalog or transport code and reason; runtime
`name`, `code` or message text never selects a row, and subclasses are not inherited. Unbound errors
keep their constructor name and a well-formed own `code` (else `INTERNAL_FAILURE`). An own safe integer
`errcode` gives the reason `sqlite-errcode-<number>`. Other unbound errors use `cause-unavailable`.
Non-errors become `UnknownCause`. The serializer visits distinct causes breadth-first, including aggregate
members, and reserves the sixteenth row for truncation. Startup token lookup stops at a repeated error.
Frames keep only build-relative `src/`, `scripts/`, `node_modules/` or `assets/` positions.
Unexpected inner API failures emit one event per cause row with one correlation id for that failure,
after the request's outcome event. Each `request-cause` row's `code` names its cause: the error's own code,
else its closed reason, else its constructor name; message text never reaches it.
The first row of a failure adds its refusal detail to the row's `message`: `TimeoutError`, `AbortError` or the read
model's value-free refusal text.
On a copy that serves imported history, a dashboard read pins the native store first and reads history only at
that same commit, starting over when a worker commits between the two; after five tries it answers 503 `STORAGE_SNAPSHOT_CHANGED`.
Screenshot verification exceptions share `sessionId`. Worker supervisor and transfer faults emit one
event per cause row with one correlation id, and their stderr lines carry the same name, code and
reason. Profile-request rows go through `appendEmergencyFault` and do not carry a correlation id.
Exception messages,
request values and private file paths are omitted. HTTP responses retain the catalogued public code.
A request whose client disconnected records `request-disconnected` and its cause rows without an
HTTP status, so a cancelled transfer is never logged as a delivered 500.

`logs/debug-events.ts` is the debug event writer. Debug events live in their own `debug_events` table with their own cursor, outside the timeline and the change log, so a debug write wakes no timeline or run reader. Severity is derived from the persisted phase, reason and HTTP status for terminal output and diagnostics reads; no level is stored. Events retain redacted text and per-category size caps. Cleanup skips pinned events and checks unpinned events for expiry after 7 days (`DEBUG_EVENT_RETENTION_DAYS`). Development backend and worker launches mirror inserted events to stderr with time, level, category, phase, code, area, reason and structural IDs. HTTP events also retain method, registered route template and status in that mirror. Client routes, messages, stacks and request values stay out of the mirror. Production builds do not mirror.

Cleanup processes the timeline and debug logs in separate transactions, in that order.
For run-scoped events, each sidecar stages deletions only when the read-only state connection confirms the run is terminal.
Before committing any such deletions, a separate connection reserves the `state.db` writer with `BEGIN IMMEDIATE`.
It verifies the file and profile binding, then rechecks both the stored state and lifecycle of every affected run.
The reservation blocks competing writers through the sidecar commit.
If a retry requeues a run between the two checks, the sidecar rolls back its pending deletions.
For a run with an expired timeline note and debug event, a requeue before timeline cleanup preserves both.
A requeue between the timeline commit and debug cleanup preserves only the debug event, even after replay.

The shared HTTP response observer records returned refusals, failures and uncertain outcomes, including HTTP 200 envelopes, and failures mapped by the thrown-error handler. It records the registered route template and approved codes, never body values. Asynchronous ChatGPT authorization, worker process/transfer faults and provider failures use the same writer at their terminal owner. A logging failure remains a named unavailable response or retained runtime failure. Asynchronous authorization retains its original completion separately from a diagnostic fault; completion readback shows the catalogued `LOGGING_UNAVAILABLE` error without an unobserved rejection or authorization retry.

HTTP read and stream row refusals record outcomes and causes under shared correlation IDs. A common selector gives schema errors precedence anywhere in the cause chain and uses the first catalogued cause code otherwise, taken from each error's own code or its origin binding. Unknown codes use the fixed undescribed-refusal code. A generic read refusal keeps one row per cause. Other request failures code each row with its approved code or closed reason. Read lanes carry that diagnosis alongside their existing refusal classification. A malformed HTTP JSON response records a schema cause under the request's correlation ID. If a stream diagnostic append fails, the BFF records `LOGGING_UNAVAILABLE` under the same correlation ID in its emergency log. The stream still sends the refusal and keeps its retry policy.
When the read model refuses a view or degrades, the stream cause event also carries a message. It names the error classes, stable codes, source locations and, for schema errors, the issue codes with known notification field names, or a fixed reason. Other path segments appear as `*`, and observed values never appear.

The product client reports handled HTTP, network, binary, stream, schema and protocol failures through `/api/v1/debug/errors`, using the current surface, a value-free route, approved code and static reason. An unhandled `DashboardClientError` sends its first closed cause row; any other unhandled browser error sends `DASHBOARD_UNHANDLED_ERROR` with its message and stack. The server accepts a report only with `DASHBOARD_UNHANDLED_ERROR`, the fixed request-failure message and no stack, or a browser cause row whose name, code, reason and normalized frames match the closed vocabulary. The development mirror revalidates each payload before writing. Reports require an observed active profile session; signed-out, logout and stale-session paths send none. A caller cancellation before the JSON transport settles suppresses the report even when a client method wraps the cancellation. A JSON request reports an enclosing read deadline once as `read-deadline` when that deadline cancels the fetch or body read. A failure that settles before caller cancellation keeps its original classification. A complete response that fails its schema still reports once. Reporting never retries an operation or changes its result. Report delivery failures use the existing browser error channel with the catalogued `DASHBOARD_ERROR_REPORT_UNAVAILABLE` error; the app excludes that error from recursive reporting. The terminal-failures architecture guard protects request catches and the production terminal sinks; the secret-values guard also covers debug emissions and client reports.

In a staging or development checkout, `npm run backend` starts the BFF and `npm run web` starts Vite. `npm run dashboard` owns both and waits for BFF readiness without a time limit before starting Vite. Development launches set `RELAY_DEV_DEBUG_MIRROR=1` for backend descendants, including pool workers, so mirroring survives a fresh Node argument list. Production worker environments omit that flag; production entrypoints and Electron suppress mirroring.

`src/backend/storage/sqlite/assistant-history.ts` stores accepted-turn metadata, structured replies and per-call usage. It binds live settlement to the accepted-turn identity and database profile. After-commit hooks publish capability changes only after the authority transaction commits. Interrupted delivery remains unknown. Imported text remains display-only.

Creating or selecting a chat advances the profile's private selection timestamp past every retained selection, including expired chats. The history list opens the most recently selected unexpired chat and lists chats in creation order. Chat creation and expiry use wall time.

`src/backend/storage/sqlite/assistant-proposals.ts` stores rendered proposal bindings, answer claims, row results and session claims. It binds a typed answer to the rendered message and digest, holds each effect to one claim, and preserves unknown settlement. The conversation read derives its `proposals` marks from these records: the reply, the first part that belongs to the proposal, and whether it is open, answered or superseded. An answered mark also names the answering message and its time. The mark of a start, rerun, pause, resume or cancel proposal also carries its plan: for each step the title, the values it runs with as label and value, and the message sentence each value replaces. The plan carries a short request only when the message ends with Relay's own request; otherwise the message keeps its last sentence. The values are stored with the proposal and are part of its digest. A proposal stored without values keeps all its sentences on screen. A worksheet check has no proposal record, so `src/backend/assistant/worksheet-check-plan.ts` derives its mark from the saved request and reply; it is open only while the running service still holds it. The dashboard frames a proposal only from that mark, never from wording. The current schema registers the history and proposal stores and their conversions under `src/backend/storage/sqlite/migrations.ts`.
