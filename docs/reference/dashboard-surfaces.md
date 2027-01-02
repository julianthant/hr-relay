# Dashboard surfaces

The dashboard is a browser app for one local operator. `src/dashboard/app/main.tsx` imports the module graph in
stages, yielding a task after each, so no single task evaluates it all. `app/boot.tsx` then mounts `DashboardApp`; `app/dashboard-screen.tsx` picks startup, setup recovery or the workspace and loads the sign-in and Duo setup screens after the first screen, and `app/loaded-app.tsx` composes the workspace, Queue, Logs, launcher, Settings,
and Sessions from `app/workspace-model.ts`. `app/dashboard-takeovers.tsx` mounts Settings, Records, Analytics, and Explorer.
When the first screen is an invalid navigation link, Relay releases the predicted day stream.
Open dashboard opens the Queue on its own stream.
The product workflow policy declares each configured source as `served` or `hidden` in
[`config/dashboard-workflow-sources.json`](../../config/dashboard-workflow-sources.json).
The design harness supplies its own fixtures. Bootstrap, Settings, Preflight, and storage use the typed client. Retained backend
capabilities do not imply that the corresponding product producer is mounted.

## Surface map

Paths under `app/`, `state/`, `surfaces/` and `kit/` are relative to `src/dashboard/`.

| Surface | Mounted owner | Producer |
| --- | --- | --- |
| Startup | `app/dashboard-session-model.ts` selects the workspace, recovery or a startup refusal. Its startup route handoff retires an unclaimed day stream after the first settled screen | Public profile state and request ownership in `state/use-bootstrap.ts` |
| Workspace and workflow rail | `surfaces/shell/workspace-rail.tsx`, `surfaces/shell/workflow-rail.tsx` | Shared workflow catalog and current run counts |
| Search | `surfaces/shell/search/navbar-view.tsx` | Served cross-date search; the harness may supply sample results |
| Action panel and date | `surfaces/queue/queue-focus.tsx`, app composition | Selected workflow/day, filters, and shared served clock |
| Queue | `surfaces/queue/queue.tsx` | Served day projection and row action descriptors; `queue-focus.tsx` shows a cut title in full on keyboard focus. `surfaces/shell/permanent-shell.css` controls when [group member actions](../../DESIGN.md#queue) replace the status and which marks hide with it. |
| Logs | `surfaces/run-detail/log-panel.tsx`, `surfaces/run-detail/logs/log-sample.tsx` | Served ordered logs and first-fresh-snapshot opening anchor. A log of more than 200 entries draws only those near the view and names each undrawn block for screen readers. It also draws the entries with the next, the previous and the last screenshot, so Tab and Shift+Tab reach every one. Search logs and Copy log reach all of them, and End and Home go to the last and the first; the harness injects sample logs through `DashboardHarness.LogPreview` from `tests/support/fixtures/dashboard/log-preview/` |
| OCR Records | `surfaces/run-detail/review/review.tsx` | Authenticated review revisions, edit/gate authority and source-page manifest; explicit previews supply local records |
| Run and Rerun | `surfaces/run-start/run-launch.tsx` | Catalog and planner/client for served launches |
| Notifications | `surfaces/notifications/notifications-popover.tsx`, opened from the workspace rail bell | Served inbox, persisted read state and canonical destinations |
| Sessions | `surfaces/sessions/session-panel.tsx`, `surfaces/sessions/sessions-view.tsx` | The served day through `createSessionPreviewPort`; the harness supplies `sessionsSampleHarness` |
| Settings | `surfaces/settings/settings.tsx` | Typed editor, protected authority, readiness, storage, and local preferences |
| ChatGPT account | `surfaces/settings/general/chatgpt-account.tsx` | `ChatGptAccountContext` with the served account port |
| Spreadsheets | `surfaces/spreadsheets/design/sheets-v2.tsx` | Visibility-bound library reads, revision-bound mapping saves and explicit setup of missing worksheet bindings through `state/spreadsheet-wiring-adapter.ts`; the mock library lives in `tests/support/fixtures/dashboard/spreadsheet-mock-model.ts` |
| Records | `surfaces/spreadsheets/design/daily-records.tsx` | Read-only workflow records, search and exports through `client/queries/daily-records-queries.ts`; the search text stays in memory and never enters the route |
| Analytics | `surfaces/activity/activity.tsx`, `surfaces/activity/activity-view.tsx` | Runs and Workflows populations, Assistant usage and selected browse through `state/activity-wiring-adapter.ts`. The Runs chart inspects dates within the displayed population. The harness supplies `useActivitySampleReport`. |
| Explorer | `surfaces/explorer/explorer.tsx`, `surfaces/explorer/explorer-spec-view.tsx` | The served review spec, options and source drawer |
| Design-system specimen | `kit/main.tsx`, `kit/kit-page.tsx` | Real `ds/` primitives, no service data |

## Startup and persistent shell

Page render failures show Page unavailable with Open dashboard recovery. The page boundary keeps
workflow navigation and Sessions mounted; an outer boundary also catches shell construction failures.
Navigation clears the failed page state, and recovery replaces the failing URL.

The outer app root applies theme and the 1024×720 CSS-pixel minimum canvas above Tooltip and Toast
providers. Before bootstrap, `StartupLoading` presents the startup state. A failed
bootstrap shows The dashboard could not start and the client's error. Invalid view parameters
show Invalid navigation link with Open dashboard. Missing destinations show Destination unavailable.

The workspace rail contains the product heading, notification bell, search entry, and workflow
rail. The bell opens notifications in a popover anchored to it; the rail keeps the workflow list. The main region has
`id="dashboard-main-region"` and programmatic focus; Skip to content bypasses navigation.
In a browser, hiding the sidebar frees its width. The controls sit above Queue or above the first workspace notice.
In the Mac app `surfaces/shell/mac-window.tsx` puts the sidebar toggle, the bell, Back and Forward beside the window buttons at the
top of the rail. Back and Forward step through the window's own history. Page headers stay in their pages. Settings shows
only the window buttons, above its section list. Collapsing hides the whole sidebar there: `useSidebarPeek` floats it from the
window edge, `visibleFocusTarget` sends focus meant for a control in it to the sidebar toggle, and the same row stands above the Queue panel.
The shell includes `StorageNotice` above the main content on dashboard and takeover views. It
appears for unavailable authority and links to Settings rather than performing repair.

Sessions stays at the bottom across views. Its Settings gear opens the guarded Settings page.
Toasts sit top centre, 12px from the top. Command recovery, bulk feedback,
and the result feed sit above the Queue/Logs region and retain results when a target changes.

The bottom-right corner label names what is running. The build stamps the branch and short commit
into the page; a build with `--ref` takes the branch from that ref. The backend serves
`GET /api/v1/environment`: an installed runtime returns its profile, and a seeded launch also returns
the scenario recorded in its store marker. Staging, development and branch copies show
`<branch> · <commit>`. Production shows `Production · <commit>`. A seeded dashboard shows `<branch> · <commit> · Seeded · <scenario>`, so only
seeded data carries the `Seeded` tag. A missing branch or commit shows Unknown environment. A failed read
shows the failure notice in place of the label.

The desktop canvas never changes into a phone layout. Queue stays beside Logs; below the minimum,
the document scrolls. Theme/keyboard preferences are browser-owned, while served actor, clock,
identity, status, and command results remain service facts.

## Workflow rail and catalog

The sidebar marks the selected workflow with `aria-current="page"` and a neutral fill. The workflow
button keeps its full accessible name when the label is cut short. The adjacent Start run button
has its own space even while hidden. See [Shell and rail](../../DESIGN.md#shell-and-rail).

`workflow-catalog-model.ts` builds one catalog for rail, launcher, workers, and other consumers.
It keeps stable ID, label, category, start capability, availability, and source selection separate.
Preview capability does not establish executable registration. An unknown workflow source throws
rather than picking a default.

`app/workflow-sources.ts` parses `config/dashboard-workflow-sources.json`. Person Lookup,
Search Smart HR Transactions, Separations, Onboarding, Work-Study, Emergency Contact, Oath Signature,
Oath Upload, OnBase Document Lookup, I-9 Check, CRM Document Download and Process EID are
`served`. UCPath Check is `assistant-only`. OCR, I-9 Lookup, OnBase import and the Process EID
row and results workflows are `hidden`. Emergency Contact members start OnBase to file each
person's page. The I-9 Check person child has no source entry. Workflow
selection determines Queue heading, visible rows, launcher target, and Logs context. Exact run
selection may identify its own workflow. Counts come from the producer corresponding to the
rows rather than a second browser status authority.

Start explains when a workflow has no dry run and omits the switch. CRM Document Download
accepts employee IDs and email addresses in one batch and requires a compatible saved roster.
For a completed download, Logs shows **Archive path in Documents** under **Package worksheet
archives**. It matches each observed path to the run's acknowledged collection. A missing or
mismatched publication shows **Destination unavailable**. Cancelled runs show no archive path.

The public catalog includes only registered workflows marked `served`. Explicit fixtures retain
their mock definitions.
I-9 Check launches through its served PDF input. Its graph has no transaction dry-run support. Ordinary execution publishes local results and a tracker.
OnBase Document Lookup accepts one or more employee IDs in Run. With the input empty, pick one
mapped roster spreadsheet and its worksheets to start one lookup per unique nonblank text employee
ID. Rows with duplicate IDs are skipped. Entered IDs can also be checked against selected worksheets.
Presence search matches the employee and Emergency Contact document type. Exact-page comparison also
requires Document Name EMERGENCY CONTACT INFORMATION and a PDF page digest.
The lookup step reports the comparison mode, document or exact-page outcome, match count when
available, and any reason proof is unavailable.
A catalog label is presentation; backend admission still requires registered capability.

## Search, dates, and navigation

[`state/search-wiring-adapter.ts`](../../src/dashboard/state/search-wiring-adapter.ts) pages
`searchRuns` across the served search corpus on demand and checks each later page for the same
snapshot, result count and order before adding its rows. Each result carries workflow, subject, status, and an exact run/day
destination. Missing destinations refuse with a message.

Search shows run loading and paging only under All and Runs. Each filter shows failures for
its own sources. All reports both run and spreadsheet failures when both reads fail. A failed
read does not count as No matches. While results are listed, a failure or refusal takes its own row above
them. Without a message that row takes no space.
When a later page of runs fails, the loaded runs stay and the row says Could not load more runs, with Retry.
The All tab hides Show all while Retry is available.
Retry asks for the same page once and returns focus to the search field. Scrolling never retries a failed page.
Enter on a filter selects it and returns focus to the search field.
A refused run also returns focus there. Escape clears a query first, then closes Search and restores
focus to its opener. In the search field, Enter opens the selected result. A spreadsheet result opens that exact sheet after the Settings leave check.
Keeping edits preserves the draft and Search selection. With no selection, the field has no active descendant.
Enter or Space on Clear search clears the field and returns focus to it.

The action panel provides sort, status filters, Start Run, and Dashboard date. The date picker
shows `MM/DD/YYYY`, includes Today, and is capped at the served local Today. In the Queue calendar,
Today is chosen from its day in the grid. A future or invalid
date produces Choose a valid date. Date changes clear the served run selection. Live elapsed
values use `state/served-clock.ts`, calibrated from the bootstrap server instant with monotonic
browser time. A completed duration uses its terminal bound rather than advancing with now.
The clock stops ticking while hidden. On return it immediately adds elapsed monotonic time.
A gap of at least five seconds between monotonic elapsed time and the wall clock triggers one check of
the server instant. During the check, Queue and Logs keep their mounted state and wait to show implicit
Today. Queue shortcuts wait with them, and any open Queue calendar closes. A refusal offers Retry. The next visible focus, return, or restored
day stream can also retry. An explicitly selected day remains available under its date.

`app/navigation/url-state.ts` is the single public route owner. Top-level coordinates include
`day`, `run`, `section`, `start`, `explore`, `activity`, and `settings`. `view` serializes
bounded `ViewRouteSchema` coordinates for filters, chosen workflow, selected run and Records, launcher
stages, notification filters, Settings search, Explorer choices, and spreadsheet pages/disclosures.
Search typing replaces history; selection, pages, and stages push history. A push names the
workflow on screen in the entry it leaves, and in the new entry unless that names its own. Back and Forward
return to the workflow each entry names. Native Back/Forward and breadcrumbs use the same owner.

Private input values, document bytes, OCR edits, credentials, read state, pending commands, and
workbook history remain outside URLs. They survive navigation within the mounted session, not
reload. A reloaded URL cannot recreate a private draft. Unknown run,
source, and sheet targets show explicit unavailable states.

## Queue

If Relay registers a Start and an unexpected failure prevents it from creating a run, the Queue
shows the planned people under Failed for that workflow and day. The card has no Logs or run
actions. Startup records the same failure for an interrupted Start. Resending its command ID
returns the recorded refusal. A request that never registered leaves no card.
If the database is busy or locked, or Relay cannot save the failure, the registered Start stays
pending. The same command can still run before restart. A recorded failure leaves the plan
unused, so a new Start can use it while it remains valid.
If the workflow is no longer available, its failed starts stay in the Queue under Unavailable
workflow, even on a day with no runs. Failed and Needs you or failed include them in their counts.

Queue rows, worker cards, run summaries, search source rows and notification display use confirmed run state.
The run-state facts store keeps the admission title and actor, claims and step executions. Queue day
rebuilds and notification evidence checks read this store alongside lifecycle, checkpoints and gate results.
Queue and Logs credit a node when a native replay event for the displayed run and claim matches
its stored checkpoint, or when the displayed run’s retained terminal dependencies record that
replay. If a retained result is invalid, Queue shows a warning on that row and withholds its
checklist. Run Detail refuses the run.
Logs read the timeline independently. A step with passed and skipped substeps completes, and a
step with only recorded skips is skipped. Logs retain each durable skip and any recorded reason.
A node without execution evidence remains pending unless a review, authenticated replay, or retained
terminal dependency record for the displayed run accounts for it. After a recorded step failure,
Logs marks later categories and later members of the failed category with no recorded activity
as Not reached, including gaps before later recorded activity. On ended runs, Logs shows an open
step or unresolved wait with incomplete evidence as Partly recorded or Not recorded. Logs uses the
selected attempt's activity to place those labels. Starts without finishes and gate openings from
earlier attempts stay in the feed with historical labels and their links. Each saved start keeps
its own line, including repeated starts for the same task. Only the selected attempt's
gate events establish a current wait or approval. Logs places a gate card at its recorded opening
or resolution, and places an interruption in the selected attempt. Recorded and replayed outcomes
keep their status.
A finished dry run can label an exact substep Previewed or Already present when its served preview
establishes that result. Missing or conflicting preview evidence cannot establish a save. A blocked run whose served `parked-write` section has no answer shows the step of that write
as Parked, whatever its submission recorded. That step is the current step. Its open substep for the write
reads Parked and that substep's last log line ends with Write parked. Finished substeps and earlier attempts keep
their recorded outcomes. A cancelled, answered or resumed run shows no Parked step.
A parent whose children have finished reads Running until a worker claims it. Until then its Queue card does not
name the finished child step as current. With no live message the card line reads Running, and the step count,
member count and actions stay the same. If a worker has already claimed it
after a verified child retry or continuation, and an answer then queues it again, its Queue card, the links to it
and Run detail read Queued. They do not show the earlier child step as current. This affects only the display.
Actions and reports keep their own rules.
While a run without a parked step has not ended, Logs show at most one step In progress. The first match below is
the current step. On a Running or Queued row, a match also needs a worker, a child wait or a running substep, as
described below:

1. The step served with `childWait: true`. A blocked one reads Waiting, and then no step is In progress.
2. The step with the newest event of the current attempt, when that event is still running or the step is Waiting.
3. The last step served In progress, from the step with that event onward. Without an event in the attempt, all steps count.

Historical steps come last whatever order their nodes ran in. Their events do not count, and that group is
current only when no other step is served In progress. Every other step served In progress reads Partly recorded,
or Not recorded when none of its substeps has a record, whether it comes before or after the current step. Its open
substeps read Not recorded, or Partly recorded when a start or an earlier execution in that attempt was recorded.
A step served Upcoming stays Upcoming, except in the claimed run described below. Recorded
outcomes and open reviews keep their state, and Logs never infer Done, Skipped, Failed or Interrupted.

Logs take a child wait only from the [served marker](frontend-backend-integration.md#command-outcomes-and-recovery), never from a step's state.
The marker belongs to the header attempt and is read again from every snapshot, so a snapshot without it
clears the wait. Without a marker, only rules 2 and 3 apply.

`header.claimed: true` means that a worker holds the run in that snapshot. If no rule matches, the first
Upcoming step of a claimed Running run is In progress. A Running status alone does not show a claim: a parent
keeps it while retries span several steps, and while it is ready but no worker has claimed it again.
Without a claim or a marker, a Running or Queued run's next step stays Upcoming, and a step served In progress
reads Upcoming unless one of its substeps is running. Waits, reviews and cancellations keep their state.

The server omits `childWait` while a run is cancelling, while retries span several steps and when it
cannot confirm the wait. Older snapshots can omit it too.
Until the next event, claim or marker, these cases can show the wrong step In progress, or none:

- An unmarked wait. A step before the newest event reads Partly recorded or Not recorded, and no step reads In progress unless a substep is running.
- A step that is between two substeps, when a later step is Partly recorded.
- A step whose newest substep lost its finish, when the run is already past it.
- An attempt without an event, when a step before the last partly recorded one runs first.
- An unfinished Historical step, when the run is between two other steps.

The Queue displays selected workflow/day rows with title, status, outcome/warnings, timing,
identity disclosure, and available actions. The row and its open button announce Needs Duo or
Starting when the badge shows that state. The focus toolbar sorts and filters the same row
population. In Options, the Status menu lists Interrupted under Failed with its own count.
Focus mode and expanded wells are view coordinates; the queue has no bulk selection.
A Queue row can carry up to three [workflow facts](workflow-model.md):

| Workflow | Facts in order |
| --- | --- |
| Person Lookup | EID, HR status, Department |
| Separations | EID, Separation date, Transaction status |
| Onboarding | EID, Start date, Transaction status |
| I-9 Lookup | I-9 Status, Authorized Official Signer |
| I-9 Check person | EID, Retention action, Separation date |
| I-9 Check batch | People |
| Oath Signature, Work-Study | EID |
| CRM document download | People, PDF documents |

A Person Lookup in Match mode shows only the EID, and only when UCPath confirmed exactly one person, because Match reads no HR status or department.
HR status is left out when the operator typed the employment status. Emergency Contact people declare none, because the evidence rules drop the employee ID UCPath shows there.
Work-Study leaves out its effective date, because the operator types it. Other workflows declare none, because their status or outcome badge already gives the answer. Facts appear
as steps finish and stay after a failure. The Assistant and notifications do not receive them.

Confirmed person titles read `Last, First · EID #`, including operation members. The title resolver
joins only a declared same-checkpoint identity or verified same-run result fields; unresolved searches
keep their known input title. Operator names remain separate from the system subject.
Escape exits selection. A row's `#N` footer is its attempt, followed by plain trace text and duration.
The footer is one line. Delete confirms with the title, selected run, buttons, and the footer’s short run ID plus revision, without a description. Creation provenance belongs in the information disclosure.

A run released into delegation keeps the same row, attempt, position and elapsed-time origin. It
reads Running at its current step while children execute, including when a child owns an approval
gate. Only that child reads Review. A `block-parent` hold reads Blocked on every waiting ancestor.
Waiting parents are excluded from queued-work filters and counts. Manual child retry uses the
parent's existing Paused/Resume control after the current retry has settled. Until then a paused or
pausing parent serves no Resume, and its row, including an operation row with inline members, reads
"Retried members are still running. Resume when they finish." A stopping parent does not show this
message.

`QueuePanel` accepts `QueueSurfaceWire[]`, `QueueViewState`, `QueueHandlers`, action descriptors,
workflow labels, a `listing` group (sort, order, sort instant and filter scope) and a `panel` group (label, day, whether
it is today and the Start run handler). Wire surfaces are single, preview or operation. Each carries one
nullable `parent`: null for a physical root, otherwise its authenticated run, visibility and complete
back-chip route, title and status. Inline children appear under the immediate operation presentation;
linked children have their own rows and linked-run chips; hidden-unless-failed children appear only
as failed member lines. Queue groups attempts of the same item under their immediate operation
and expands only the latest attempt. Served records cover the run IDs they replace. The group
counts known current members, including nested members, plus one slot for each uncovered run ID
still missing. A parent supplies direct run IDs and aggregate counts. Only loading a child can
reveal that it retries another item or has members of its own, which can change the total.
While members are missing, the card says **ended** and counts only endings supported by the
loaded rows and group counts. It lists known failed records separately until all members load.
The open list shows **1 not loaded yet** for one missing member. An empty list shows only
**Members not loaded**. When a roster destination is available, both open views offer
**View full list** if the served group total while loading or the number of known current
members exceeds five. Rows shown only for context do not count.

Queue counts each current item and record once. An operation whose children succeeded still
shows its own warnings and actions. A failure or partial result counts separately when no child
shows that outcome. Selecting an earlier attempt shows its warning and actions for that run and
revision. The group counts stay current even when the list has only one item.
Native operation/member scheduling shapes do not change. A delegating
single or member can present an operation without changing its stored shape.

A nondelegated Person Lookup start with served `groupInQueue` appears as one presentation batch.
The native Queue projection serves session `itemScope` and presentation `layout` facts from queue
capabilities declared by the owning workflow registration. The browser consumes these facts without
choosing workflow eligibility.
Its session ID, revision, origin and enqueue time identify the group; it has no native parent run,
trace, run number or representative command. The existing Name/Status well shows one logical person
per start, attention first with source order retained within tiers. Each person uses its latest attempt
and served outcome, including successful Inactive and Not found results. Its attempt selector keeps
prior attempts reachable at their exact Logs and timeline. Different starts stay separate even when
they contain the same person. Single starts and other workflows keep their ordinary item rows.

A failed Person Lookup batch member may serve one Retry icon in its own Logs header. It targets
that native root run and revision through the existing command executor. Admission requires the
current descriptor and runtime authority, open run admission, no reserved reset and no active attempt
for that person. A source may retain older saved configuration when native root Retry can select the
current saved configuration. A confirmed replacement keeps the same item and start session; siblings
stay unchanged. Fresh Retry disappears while a replacement is active. Pending and uncertain commands
stay disabled; exact replay retains the original command identity and never creates a fresh request.
Readback authenticates the immutable failed source and one native replacement independently of the
action still being served.

Logs can serve Retry for an eligible failed Emergency Contact member while the parent is waiting,
paused or settled. A settled mixed-outcome EC parent still admits Retry of each eligible failed
member. Confirming it requeues the parent, clears completion and mints a replacement while the old
settlement and receipt stay. UNKNOWN and a committed or unresolved Save still refuse. OCR page and
lookup child Retry remain separate.

Lookup status filters admit a batch when one of its attempts matches and retain its canonical
selected-day cohort. The well labels its population as people on this day: the wire does not claim
complete cross-day session membership. Group status and end time derive from current member facts;
a missing terminal end stays duration unknown. A finished batch with done and cancelled members
shows Done with "2 of 2 ended · 1 cancelled". A member
with warnings still makes the finished batch count under "with warnings". Selection and well expansion
use stable session keys.
The focus toolbar adds no selection toggle. The batch footer keeps stable session identity and timing.
Its single footer also uses `FooterActions` for the explicitly selected person's exact attempt and
served revision. An accessible person/attempt name and tooltip identify the action scope. With no
person selected it exposes no run action; it never chooses a representative or claims a batch mutation. Cancel,
Pause/Resume, Rerun and Delete use their existing dialogs and command paths when
served. An ended run with a parked save keeps Rerun where available. A submission still in progress hides Rerun. Retry and Delete stay hidden in both cases.
Delete on a run that links to another run's unresolved save is refused.
Group by in Options offers Status, Run type, Started by, a groupable fact or None. The Status menu,
headings and sidebar count cards. A batch has one heading and counts once in All and once in every
matching option, even when several members or attempts match. A button beside Options counts
hidden cards waiting for a decision and opens Needs you or failed. Both include a cancelled run
with an available workflow and one parked save that needs an answer. It stays under Cancelled
during the check. A closed batch shows “Save unclear” once on its count line. Settling the save
removes the card from the filter only if no other member or attempt matches.
Calendar and Analytics retain their run counts. A status
filter also lists a group when one of its record members has that status and still runs, waits or failed.

An operation can carry record-member presentation separately from native member counts. Each record
is identified by its review-owner run and stable record ID; child histories can serve several records.
Covered native children do not draw duplicate lines. OCR uses the existing Name/Status well for
Reading, Looking up, Verified, Needs lookup and failed-page lines. A parent waiting for OCR approval
keeps its page-count Reading line while OCR reads pages. Once OCR offers its review, the parent shows
OCR's record lines, which open that review. After OCR
releases its approved result, the parent exposes its record lines in source order within the existing
status tiers. The native approved snapshot and member binding determine Saving, Saved, Not approved and failure states; dry-run members
show Previewing or Previewed, and read-only completions remain Verified. Interrupted lookups and filings show Interrupted
and link to the stopped run. Line clicks and the name button select the exact
record; keyboard traversal follows the rendered order. Person Lookup members use their served outcome
words. Open the failed child’s Logs to retry it. Retry uses the served action and
revision, preserving pending and uncertain command recovery. The canonical OCR Review opens at
the selected stable record through a lazy read. Its authority is the OCR run: the review is editable
only while its served editing version matches the OCR run's own row revision in the loaded day, and
every edit, discard and approval targets that run. The batch and the OCR row share one draft and
command state for the run, so an unresolved save shows Check result in either place and blocks other
mutations until it settles.

Retained approved trees authenticate their recorded review, snapshot, member inputs and checkpoints
without requiring today's execution fingerprint or a previously omitted optional record-ID association.
A member whose current descriptor does not match its retained version and fingerprint shows Done
for an ordinary completion, Running while active, or Previewed when its native terminal result proves
a preview. These labels do not infer historical read or write effects from today's graph. Current
execution, retry and snapshot freshness checks remain unchanged.

Top-level Queue, calendar, notifications and Activity populations include roots and linked children.
Visibility filtering precedes bounded pagination. An unloaded inline or hidden child never becomes a
standalone row. Cross-workflow members stay under their parent; parent and linked chips retain exact
workflow and day coordinates. Native parent authority still governs actions and deletion eligibility.
Linked Queue navigation rechecks the destination day, run detail and workflow identity. Native child
rows can open Logs and existing gate review without public catalog selection or a source-policy switch.
Served OCR Records uses the authenticated review section and revision-bound command paths.

On a failed standalone run, Retry step in Logs opens the same Rerun review as Queue when the
failure shows no write attempt and both actions match the current run revision. Opening the
review sends no command. Child retries, batch retries and value corrections keep their own controls.
When another run's unresolved save stopped the run, the failure links that run if it still exists. While
the save waits for an answer there, eligible retries stay available. If that run ends with the save
unresolved, the failure card, Queue and Logs header stop offering Retry, including for batch and OCR
members already on screen. The failure names the system in which to finish the record and says that
Relay cannot save it again. A run stopped because its source was deleted asks for a new run and offers no Retry
in the failure card, Queue or Logs header.
A parked save links another run whose unresolved save also blocks it. If another
change was already saved, the failure says so separately.
Deletion clears the deleted run's Logs and Records selection after acknowledgment.

The served branch uses `useDashboardDay` only when the composition has served data sources.
Loading has a Queue skeleton; invalid date, failed read, empty workflow catalog, and unavailable
workflow retain distinct messages. A loaded row does not authorize a command by itself. Served
`ActionDescriptorWire` controls and exact run revision bind mutations. Bulk outcomes retain
per-child results; partial refusal or uncertainty cannot be summarized as universal success.

Queue keeps loaded rows in the DOM. Offscreen layout deferral reduces layout work but does not
bound memory. Search, copy, jump, keyboard selection, and authoritative totals remain complete
when a later producer introduces paging.

## Logs and timeline

When a live timeline is supplied and the workflow version or contract fingerprint differs from the retained run, Run Detail uses the current step names where recorded nodes have a current category. Removed nodes appear under Historical steps. A recorded reference check stays with its current source step when that source still exists. When the source was removed, the check appears under Historical steps in Run Detail and contributes to a Historical steps entry in Queue. Contiguous generated reference checks fold into one Check reference spreadsheets substep when every check has no not-run reason. A single check, a check that sits apart from the others, or a check in a group with a not-run reason keeps that name plus its source step label, or the owning step label when the check has no source. Ambiguous recorded node IDs and missing live category keys refuse as `LOGS_IDENTITY_REFUSED`.

Notification subject display requires a unique declared category for each recorded node. Incompatibility withholds the subject while retaining the linked run’s registered workflow label. A missing run or workflow descriptor leaves the notification context unavailable. Matching version and fingerprint skip this structural evidence check. Notification subject projection still reads its declared checkpoint. Run Detail skips timeline reads when the fold has no task spans or gates, except that an older run with a live timeline reads it once for structural compatibility. Frozen action evidence and every write, gate-resolution, resume, rerun and checkpoint-replay fingerprint check remain exact.

Served Logs combines action notes, declared operator observations, fences and decisions in native ingestion order. Contiguous actions nest under their registered timeline group and system; helper completions do not create their own headings. Unknown field paths remain in Run data instead of becoming operator labels. Browser action labels come from exact frozen declarations; gestures labelled only by the UI registry stay in Run data and are not shown. Values appear only through declared fields and existing frozen classification; legacy unbound gesture values remain explicitly unavailable. Captures join exact bundle, artifact, node, attempt and physical session metadata while their labels stay operator text. Within each displayed step, identical declared field labels and values render once at their first observation time; different values stay separate. Run data retains all source observations, and repeated-field captures remain visible.

The run header ends with Search, then a View logs button while Data shows or a View data button while Logs shows, then More. Tab follows that order. More starts with the same action. Both are disabled while a failed refresh covers the run. A run opens on Data, which lists the Queue key facts and then the fields each step recorded, from the same redacted steps the feed renders. The screenshots a step captured sit under its fields in the same card and open the same viewer as Logs. Each recorded capture shows once, at the first step that holds it, and loads when its card comes near the visible area. Logs starts no screenshot read while Data covers it. A hidden dashboard window suspends unfinished screenshot requests for Logs, Data and the capture viewer. Loaded images stay in place. Requests for still-visible captures resume when the window becomes visible. Captures of an unchanged page stay separate, each with its own step, label and time. While an Onboarding run waits on conflicting roster rows, that step's card also compares them: each saved row's name, its legal name and every other value that differs, masked as in Logs. The comparison has no controls and goes away once the choice is no longer offered. The choice itself and the full rows stay in Logs. A step with no fields, comparison or screenshots has no card. Notes, clicks, computed values and the reason a screenshot is unavailable stay in Logs.

Data separates key facts Relay cannot serve from key facts that are absent. When the row marks its workflow unavailable and serves no key facts, Data says "Key facts unavailable", or shows the Key facts card with "Unavailable" above the values the steps recorded. When a recorded screenshot cannot be read and Data has nothing else to list, it says "Screenshot unavailable", or "Key facts and screenshot unavailable" when Relay cannot serve the key facts either. Otherwise a run without key facts, recorded values or screenshots says "No data to show", or "No data to show yet" until it ends.

Logs opens instead when a dry-run preview is all the run has, and for a linked step, a timeline step, a log search or an unresolved decision, including a parked write and a decision that arrives while Data shows. An operator's own pause does not count. The chosen view then stays through updates and answered decisions until another run is selected. While Data shows, the feed stays mounted and hidden, so drafts, scroll and streaming continue. While Logs shows, Data keeps its scroll position and loaded screenshots. It releases a screenshot when the run no longer lists it, and all of them when another run is selected or the panel closes. View logs, in the header or in More, returns to the same place in Logs. While a decision waits, it brings the newest waiting step into view and moves focus there. A failed refresh covers both views.

When the day stream resets, the selected run's region stays mounted and shows the loading skeleton.
The old row, log content and actions disappear. When the same run returns, the panel restores the
chosen view. A new decision can still open Logs. A different day, run, attempt, failure link or
workspace session starts a fresh panel. A failed day read or a missing run shows its own message.

Selecting a run opens its panel beside Queue. An explicit step link takes priority. Otherwise, Logs
opens at the latest unanswered decision with available choices in the first fresh snapshot, or the
latest unanswered failure with screenshots when no such decision exists. This initial scroll leaves focus alone. Scrolling, jumping, or searching the retained logs takes priority,
and refreshes and list remounts do not repeat the initial scroll. No selection shows Select a run, or No run open when the queue is empty. A run missing from the
loaded day shows Run unavailable. The served branch mounts `LogSample`, which reads exact run detail, immutable log pages and capture
sections through the dashboard client. Failed served reads retain their unavailable or refused state.

While the first Logs snapshot is loading, the timeline skeleton has one cell per step in the selected
run's served Queue pipeline. With no matching row or an empty pipeline, it has four placeholder cells.

A new note on its own leaves keyboard focus in place. Decision cards and required screenshot
failures stay rendered when their log blocks scroll out of view.

The loader beside a running note spins while the live timeline shows In progress or Cancelling.
It stays still during waits, pauses, refreshes and historical review, and when motion is reduced or turned off.

`LogPanel` receives selected-run header data, ordered `LogStep[]`, timeline stages, status,
and decision callbacks. The header shows the row’s status, navigation, search, the view button and More.
More offers the other view, log exports and, when available, opens Rerun or Records. Opening either dialog leaves the run unchanged.
The header also holds member Pause and Stop and Retry. An answer that is pending or refused says so beside the buttons
of its own decision card, and the header holds a pending answer whose card is gone. An unconfirmed answer says "Answer
not confirmed yet" with the repeat icon "Send the same answer again" in the row between the timeline strip and the log
lines, which stays in view while the lines scroll. While the replay is being sent, that row says "Pending" without a button. Every refusal is also a toast. A finished check says what it found,
or "Checked. Still unclear." when it could not tell. A screenshot that cannot be read is said on its log line, and in the card
of an identity review that offers no answers because of it.
A run that cannot start says why under its title.
Decision cards hold the actions for their steps. Opening a decision never approves it.
When an Onboarding run waits on conflicting roster rows, its card lists each saved row as one choice with the values that differ, lined up from choice to choice.
Details opens the captured row and shows an Employee ID or transaction number only as Filled. A changed roster revision clears the pick, and a pick never carries to another run.
The server reads a failed log panel again every 5 seconds, so Logs has no Retry button. When one read fails after a good one,
the loaded lines stay with decisions off. When the next read fails too, or when the server will not read again by itself,
`LogPanel` covers the timeline strip and the log lines, which come from the same read, and shows only "Could not load logs"
under its icon, in the middle of the panel below the header. The covered `LogFeed` stays mounted, so the next good read brings back the reading
position and every typed or chosen value. A run whose last two reads failed shows the message at once when it is opened again,
also from another day, until a read works. Search and log exports are off while it is covered. An unconfirmed answer keeps its row.
Note searches stop while Logs is covered, while Data shows and while the window is hidden. When Logs shows again, a stopped search runs once for the current text.
A completed search keeps its matches and position until the text or the notes change. A failed search runs again when the cover lifts or Logs opens again from Data.
The failed-refresh cover also suspends unfinished screenshot previews in Data and Logs. Loaded previews stay in place.
When the cover lifts, the visible view reads its current previews. An already open capture viewer remains usable.
When no read has succeeded, the first failure shows the same words in the same place.

`LogFeed` displays steps and chronological `fields`, `click`, `note`, and `decision` entries.
A field has `id`, `time`, `kind` (`read`, `fill`, or `compute`), `label`, and `value`.
`visualLogSteps` removes compute fields and entries/steps left without visible content. Field and
click entries may carry screenshots; captures are not a separate entry kind. Step headings carry
system context; read/fill rows retain their labels and complete values. Search, copy, disclosures,
and jump targets retain full identities and text even when paint is clipped. Local log decisions
append a result note and may continue a preview timeline; those transitions are not external receipts.

`LogTimelineStage` has stable ID, label, state, optional time/duration/step target, and substeps.
States are `completed`, `active`, `waiting`, `parked`, `interrupted`, `cancelling`, `failed`, `pending`, `unrecorded`, `skipped`, and `cancelled`.
The timeline strip sits under the Logs header: one equal-width bar per planned step, the waiting bar hatched in the warning colour. A run served with `header.claimed` shows it with the first step's heading before any step logs; a Duo wait shows "Duo" and the wait time under the step's time. A paused run marks the step it stopped in, or the last finished step, "Paused". While it is paused, no step reads In progress, also when a parent run stays Running because of its children. A requested pause keeps the current step.

While the first run read is pending, the timeline placeholder reserves a label, a progress bar and a status line. The loaded strip shows status text only where the step has a caption. Pending steps have no status line.

Search logs opens on click as a field that floats over the timeline inside the Logs panel. The rest of the panel stays usable. The field takes focus,
Enter and Shift+Enter move between matches, and Tab reaches it after the More actions button. Escape, Close search or a second click on Search logs clears the text, closes the field
and returns focus to the Search logs button. While the logs are covered, the button and the open field are disabled. Another run starts with search closed.

The screenshot workspace retains selected image, dimensions, availability, zoom, and navigation.
The image returns to its top left corner when its source or size mode changes. Zoom and rotation do not reset its scroll position.
Screenshot buttons use the displayed capture time. When captures share that time in a run view, their
names also use the existing system and capture label or kind. Captures that still share a name get
numbers in display order. The viewer uses the same numbers in its title, thumbnails and comparison.
Loading, unavailable bytes, and a verified image are different states. Controls stay clear of
reading content. Refresh keeps the selected and comparison pages and their viewports while the captures
are still available. Closing the viewer returns focus to the screenshot that opened it. If that screenshot
is gone, focus goes to the Run logs or Run data region it was in, or to the run panel when that region is gone. Diagnostic
capture bytes are evidence, separate from uploaded OCR documents and the removed phone capture UI.

Served wiring requires stable ordered step/action IDs, exact run/attempt joins, timestamps,
observations, decisions, and verified captures. Run refresh follows `rowRevision`; stale detail
cannot be paired with a new row merely because a timestamp looks current.

## Decisions, failures, and unknown writes

Decision entries show their packet, choices, refusal/recovery state, and explicit result.
Machine-verified identity is not an approval ceremony. Operator approval binds the exact gate,
record/source set, corrected values, and revision. A completed command requires a matching result;
an optimistic click or navigation cannot certify it.

A reference spreadsheet review names the differing field or the number of mismatches. The card
shows every mismatch from `spreadsheetDifferences`. Each group names its workbook, worksheet and
row, then compares the run and spreadsheet values field by field. An empty spreadsheet value reads
Blank. Continue anyway answers the review. Cancel run uses the served queue action.
After Relay confirms Cancel, the open Queue waits for a newer version of that run. If the same
day still shows the old version after five seconds, Relay reloads the day once. It never resends
Cancel or offers Rerun on the strength of the click alone.

An interrupted run is served as a line without options. Logs end with Run interrupted and its
time. The run header and the Queue row offer Rerun from the served row actions.

The read-only sample shows an unanswered parked question as a preview: its title, context, findings and
earlier-run link, without an answer form or buttons.

A served parked decision asks `Did the <record> save in <system>?` with the record, system and
next step declared per write task in the decision catalog. Check again appears only when the held
`check-parked-write` read is served. Saved sends `answer-parked-write`; the server validates the
served choice and derives `operatorConfirmedSaved` on `recheck-write`. Relay checks for one matching
record and records the operator's confirmation when the contract declares complete stable membership.
A declared attempt attribution must also confirm the write, and a write that takes a transaction ID
needs the exact ID. Any other result keeps the write parked. Check again never settles a write.
The Saved choice for an ineligible contract says that Relay cannot confirm it and that it stays parked.
A write parked by an earlier build also stays parked. Logs shows every answered decision from
`settledSaveDecisions` in settlement order with who answered, when and the served hint. See
[attempt attribution](write-safety.md#attempt-attribution), including a cancelled run’s later answer. When the server's `acceptsTransactionId`
(the completion-contract predicate the runtime probe uses) is true, Saved requires the transaction
number and sends it with the recheck. Not saved composes `resolve-write-absent`
and is not offered for a step that declares `onAbsence: "stay-parked"`. When a cascading
ancestor is stopped, the choice reads only "Not saved" and says that it files nothing. No answer settles a
write from the operator's statement alone. Every choice uses its served command confirmation and
binds the run version, intent, generation, write attempt, binding proof digest and occurrence key
digest. Superseded choices refuse before dispatch.

Cancel run ends a run waiting for a save answer. The cancelled row carries “Save unclear” in
`cardLine` until the save is settled. A cancelled group member with an unresolved save carries
`statusLabel` “Save unclear” and stays `cancelled`. When the record targets a run with
`needsSaveAnswer`, Queue keeps that person visible even in a folded group. Sharing a Logs
target leaves each record’s own status in effect. For run members, an older unanswered save
stays visible across attempts. The group counts each person once. While the newest attempt
is open, the person stays open in the count. Once it ends, the unanswered cancellation counts
once. The group shows “Save unclear” alongside any distinct parent message and warning count,
even when the parent has no short line. A solo run row opens the parent and its separate link
opens the unanswered attempt. The person shows “Unclear save” and opens that run’s Logs
until the answer settles. A filing for that person then follows its usual status and destination
rules. A cancelled filing with an unresolved save is
served as `verification`, the same filing state as a parked Import. Logs keep the question beside
the cancellation. Answering it never restarts the run. The [save rules](write-safety.md#attempt-attribution)
govern later runs.

Run Detail includes `cancelledSaveSettlement` after Relay authenticates the cancelled answer
and its proof. Match `runId`, `commandId`, the original `writeAttemptId`, `requestedBy`
(`local-operator`) and `optionId` (`saved` or `not-saved`) to the submitted answer.
The run version can stay the same. A pending answer can appear in the parked question
before the worker finishes checking the save. Until the settlement matches, confirmation
remains unresolved. When the matching settlement reaches the open Logs panel in the original
session and day, Relay clears “Answer not confirmed yet”, “Send the same answer again”
and the recovery notice for that answer in place. Saved and Not saved leave the answer visible
in Logs, with View data in the header. Other unresolved commands keep their notices.

Mark as failed is the last choice while the run is open and is never recommended. It sends
`fail-read-back`, and its confirmation says that Relay cannot save the record again and names the system
in which to finish it. It is not served while a worker holds the run or an answer is queued.
If the recorded ending is damaged, the Queue lists the run under Needs you with “Mark as failed record is damaged”.
For an Emergency Contact filing, the contact row shows the same message and opens the filing.
Neither the card nor the damaged filing offers Cancel. The filing also offers no Retry.
Stop and a Cancel from an older card leave the run and its unresolved save in place.
A failure after a write the run settled offers Mark as failed, which sends `annotate-failure`
with the served resolution version and never runs, retries or files anything. Failure resolution
commands accept no note; stored notes remain readable.
Pending, refused, uncertain with exact replay, and settled feedback use the existing command
executor. Local result copy describes the request, without claiming verification or continuation.

Never retry an unknown submit automatically. Served failure wiring keeps write state, remediation,
and both permanence meanings visible while diagnosis can be disclosed. Missing evidence stays
unavailable rather than looking like a successful receipt.

## Run and Rerun

`RunLaunchHost` mounts the common launcher. Its picker uses the catalog's capability/availability
and current workflow. When a route restores Start for a selected workflow, the initial draft uses
that workflow’s defaults. Reopening an edited Start draft for the same workflow keeps its edits and
shows **Draft kept**. Rerun loads the earlier run’s inputs and clears the pending Start notice.
Served launches use the canonical planner and typed client. Pending locks prevent duplicate
activation, and a refusal stays visible inside the launcher.

When a reference needs several fields, the References heading lists them once. The picker
explains why a spreadsheet has no compatible worksheet. For a single required field, it names
the field in that explanation. Unavailable spreadsheets cannot be selected.

The shared layouts provide Input or Values, Options, and Checks. The stage rail
contains only reachable stages. If a saved stage is unavailable, the dialog shows the first
stage on the current path without adding a history entry. The same live region announces Checking and the result.
Each check has its own line with its mark at the right. While Relay checks, UCSD sign-in, Browser tools,
Relay settings and Other checks each show a spinner; the one answer replaces them all together.
Problems come first, then the sign-in, browser and settings checks that passed, then Other checks for
every other passed check. When every check passes the region announces All checks passed.
After Check again on a failed check, focus moves from the dialog to that check's new result.
When a workflow check fails for UCSD sign-in or Duo, Start and Rerun open Settings → Account
once at review for confirmed missing setup. A failed Duo check uses current workspace-bound key
inventory, including verified empty inventory after removal of the last key. The first missing username, password or Duo control
receives focus. After a page reload at review, only the failed check’s button opens Account. A direct link that already
carries the Start stage counts as a reload. A new Start, a one-click Rerun and a workflow or source change each get their own first opening.
A pending launch, its Account return and its focus target belong to one person’s workspace session. Relay clears them
when the person or session changes, including after a page reload and from earlier Back entries. Each history entry names
its owner only by profile ID and session epoch. An entry without an owner, such as a direct link, keeps its launch through sign-in. Closing Settings keeps the draft in the mounted workspace and reads readiness
again. Even a one-click rerun now waits for an explicit launch. If setup is still missing, use
the failed check’s button to return to Account. Failed or unverified sign-in and key checks without
confirmed missing setup keep Start blocked and offer Check again. They do not offer an Account fix.

Sample readiness shows Not checked in Start and Rerun with no repair or Check again action. Both live and dry-run Start remain disabled.
Where the sample blocks Start or Next, the footer says “Sample dashboard is read-only.” It never shows the server's reason. Input, a Rerun's Steps,
loading access and confirmed installed access with real readiness do not show it. An unavailable environment, a Retry, a failed check, an unfinished choice or, on the final stage,
an expired plan keeps its own message.

Start and Rerun read `workflows[].start.launchModes`. For a preview-only workflow, Input and Steps show the reason and stop point once.
At Start the same line sits beside Dry run and describes the switch to screen readers. New Hire stops before saving an I-9 profile or submitting a hire. Onboarding can start live
when every submitted row is a Rehire. Without an inquiry receipt reader, Oath Upload stops before signer Save and inquiry submission.
Dry run stays off until the operator turns it on. A blocked action reads Start run. A Rerun keeps the original mode, including in one click.
On the installed dashboard, a held Start says “Turn on Dry run to start” in the footer until Dry run is on.
A held live Rerun says “Use Start run for a dry run” there. Input, step and expired-plan messages take priority.
An unverified workflow shows only its reason and blocks both modes. Workflows with live support keep their defaults, including those with no transactions.

The dialog checks the hold before requesting a plan, rebuilding an expired plan and sending a start after looking up an earlier attempt.
Retry shows the server's policy refusal when it matches a served launch reason. The sample, PDF and spreadsheet notices stay separate.

The Rerun subtitle shows the workflow and the name on the matching Queue row, and the link carries neither that name nor any other row title.
Rerun shows source outcomes and retains lineage while creating a
new attempt. Input methods follow declared workflow capability: typed identifiers, saved workbook rows,
PDF documents or parent-only delegation.

`inputRun.workbookRows: {typeId, inputField}` declares saved-row selection in Input. The field must be
emitted by the surface's parser. For new runs the launcher picks the current source for the spreadsheet and lists saved rows
from every selected worksheet in workbook order. A malformed saved row stays visible with its own
problem, including when two worksheets share a row label, and the remaining valid rows still start.
Closing Start or changing the row source cancels a pending saved-row read and its retries. Reopening Start reads the rows again.
The final Start stage repeats the skipped count with each skipped row's label and reason at the end of the form.
The Start request attaches each physical row to its owning worksheet. `typedInput.initialMode: null` leaves the mode unchosen
until the operator selects one. Fresh Onboarding uses saved rows and one common **New hire** or **Rehire**
choice, with no fresh text-entry alternative. [Run reference planning](frontend-backend-integration.md#run-reference-and-output-plans) owns
entry admission, partial refusals and independent run creation. A cancelled run’s save answer does not start a new run.

Start and Rerun show one notice at a time in the dialog footer, in place of the step summary. An unanswered
start comes first, then a command error, a step difference, a plan refusal, a source problem, a typed input
refusal, the failed check count, the reason the page is blocked, a rebuilt plan and Draft kept. A source
problem is an earlier input or dry run that is gone, spreadsheets that cannot be checked, a refused PDF or
unavailable access. It wraps and scrolls in place when it is long. A command error, a step difference, a typed
input refusal and a plan refusal that names no entry are cut to one line and open their full text when
pressed. A plan refusal that names an entry cuts only the name and shows it whole in a tooltip.

When the effective request fingerprint changes, Start and Rerun clear the displayed plan and request
error during render. Restoring the earlier input leaves both cleared. A submission or expiry re-preview
holds the fingerprint until it settles.

While dashboard access or the command binding is read-only, the PDF input in Start run opens no file picker and
reads or uploads no chosen or dropped file. A sample says “Sample dashboard is read-only.” once inside that input, where
“Drop PDFs here” otherwise stands. Loading access shows no notice, and an unavailable environment keeps its footer notice.
Add PDFs carries the reason as its accessible description. The References menu stays usable. A change of access replaces
the command scope, so it stops a file read or upload and clears its Retry, the chosen PDFs and their launch choices.

The Start run text editor links its refusal in the footer to the field and marks it invalid until the entry is
corrected or removed. Employee ID and Kuali document number guidance comes from the declared
entry pattern. In a mixed list, the preview marks each refused identifier row and keeps the other
rows visible. A date refusal stays with the date field.

The Add spreadsheet menu focuses its search field on keyboard opening. ArrowDown moves into results.
ArrowUp from the first result returns to search. Unavailable results remain in arrow-key order
so their explanations can be read. Worksheet menus also return to search from their first result.
A single Escape from populated spreadsheet or worksheet search closes the menu and restores focus
to its trigger while leaving the Run or Rerun dialog open. Enter selects the focused spreadsheet.
In a Start run menu with checkboxes, the last selected worksheet stays checked and disabled. That menu
explains how to clear the selection: choose another worksheet first or remove the spreadsheet from the run.

Rerun prefills safe source identity fields in Values, using the declared input parser. Protected
values and identities that no longer satisfy the current input stay uncopied. Interrupted Rerun
uses the source run's retained input and workbook references. Ordinary Rerun preselects the source
spreadsheet and worksheets when they are still available. The operator inspects them in Steps and
confirms a new capture of their current content. Ordinary Onboarding Rerun keeps the source input
identity. Its
[trusted input projection](workflow-model.md#56-recovery-and-rerun) removes server-owned roster data.

A Rerun whose source read fails outside the error contract says "Could not load the earlier run" with Retry, which reads the source again. A failure that carries the contract keeps its own sentence and shows Retry only when the server marks it retryable. A reply outside the contract reads "The dashboard could not read the server's reply." everywhere else.

Parsed identifier entries trim and collapse whitespace, follow the declared separators, and deduplicate identities. The two-column preview retains the total count; each remove button updates the textbox and planned population. Normalization on blur preserves typing, while protected Match tuples retain their raw editor values and masked preview.

Options show Priority as Interactive or Bulk, Browser mode as Headed or Headless, Dry run where
declared, a required-screenshots notice, and workflow-specific fields. New/reset dashboard
launches start with Dry run off and Headed browser mode. Workflow captures cannot be turned off. The operator explicitly
chooses other values. Interactive work has priority over Bulk background batches; this is not a
promise of immediate execution or preemption. Options omit the policy/version footer. A workflow with no flags has no empty flag group.

Workflow steps keep required form actions and required sign-in included. Reading steps can accept declared manual values. The PDF plan binds extraction or manual review through `ocrMode` while retaining OCR delegation and approval. The parent document type determines the predefined fields.

Manual values bind workflow, step, field, operator provenance, and accepted schema/revision.
Missing required values and invalid page/identity bindings refuse. Manual assertions do not supply
permission or a submit receipt. Existing served declarations remain their own authority; preview
keys are not automatically backend DTOs.

Checks show the exact accepted input/options/step plan and number of runs. Start requires the
matching token and fingerprints. Raw-draft changes clear a settled plan; late settlements are
ignored when their request identity moved. Omissions use the declaration's schema and parsed
output, not copied validators. A server omission set mismatch disables Start and names both sets
using the Steps row label or the current workflow’s step label. An unknown key appears as “an unavailable step”.
Catalog, named-version, client or profile identity changes invalidate unissued row plans. Stale rows stay
visible and disabled. Cancellation creates no new run. An UNKNOWN dispatch retains its issued command
envelope and checks that original attempt before any exact replay.

Served Run and Rerun offer no worker choice. They use the workflow's live workers and start one when none
is live. Only Sessions Add workers adds more.

## OCR Records

Records opens in a dialog over Logs. Each record card pairs its source PDF page with
included/excluded state and grouped fields. The page stays in view while the record's fields scroll,
and a field that blocks approval or could not be read says so below its control. Source page selection, zoom out/in, and Fit page keep
actual page identity. Missing or failed source images say so. Aspect ratio comes from loaded image
dimensions. The record heading receives arrival focus. Served Add record creates a blank, unselected
operator-added record through a revision-bound command and focuses its Employee ID. Approval freezes
the exact selected records; uncertain creation checks the original command without redispatch.
[Data intake](data-intake-and-edit-data.md#44-durable-extracted-records) owns provenance, source bindings
and authority details.

The parent form type controls the fields. Manual mode starts with blank predefined records.
Every current OCR shape omits Notes. Employee IDs must match `^10\d{6}$`; invalid IDs, unknown
records, and missing required fields block approval. A valid manually entered ID has no provenance
warning, but manual provenance remains distinct from verified lookup evidence. I-9 page selections
bind their section pages. Relationship and boolean controls retain their closed choices.
Emergency Contact Records includes a reviewed contact address group for manual and extracted records.
Select Use employee address or Separate contact address, then review all six address fields, including
Address 2 and country. Changing modes fills the street, city, state and postal code from the new
mode's form section. Address 2 and country start blank. Switching back before saving restores the
saved address. If you change the mode while a save is in progress, the address shown for the new mode
is kept and saved next. Enter the country as UCPath displays it, for example United States. A missing or
contradictory address choice requires explicit selection. An address with no street, city, state or
postal code blocks approval.
When repairing a conflicting address, edits stay local until you select the mode and resolve the
conflicting fields. You can do either first. The notice identifies the waiting record by the number
shown on its card. While the notice shows, each card's caption says Selected or Not selected in place
of its checkbox. The disabled checkbox returns while you type and until the next save attempt. Cards
keep their place and height.
Keyboard focus on the record stays there when a repair starts or ends.
If the review cannot refresh during a repair, Refresh failed appears beside the notice.
Discard changes restores that record's last saved choice and lets other records' edits save.
Focus returns to the record heading unless the operator has already moved focus elsewhere.
Saving normalizes spacing and recognized US state
names. A blank Address 2 stays explicitly blank.
Approval remains blocked until the selected records have consistent, complete address evidence.
Review uses the workflow's contact selection rule. Selected records for one employee block approval
if they specify different contact changes, including different address modes with identical address
fields. The footer names each blocking record by position and opens it at its name when the identity or address
reason stands below it, and otherwise at the first field that needs review. The reason stays on the record. The affected cards stay editable. Deselect a conflicting record or save a correction to resolve the conflict. Draft
corrections keep approval blocked until saved and confirmed.

Selected valid records contribute to the approval count. Delegated OCR requires explicit approval
before downstream outcomes. Approved inputs become read-only and immutable. Standalone OCR has no
downstream approval; its existing Records remain editable after completion when current authority
permits corrections. Discarded review can restore with Ctrl+Z/Cmd+Z while
focus remains in Records; typing fields keep native undo. Approval cannot be undone this way.

Roster and document-type choices share one row. Direct document choices exclude Verify. Field
matching must use canonical spreadsheet bindings; no match or multiple matches remains explicit.
OCR lookup and roster matching are described in [Data intake](data-intake-and-edit-data.md#45-roster-matching-and-contact-advice). The served
Records menu item shows the native record count. Fields and selection save through revision-bound OCR
commands; approval resolves the native gate with an immutable selected-record snapshot. Pending
edits block approval. Stale, busy, retained-contract and approved authority cannot edit. An uncertain
save retains its exact command and offers read-only Check result without sending it again. Check result
moves focus to the record list, or to Exit full screen while a page fills the dialog. Discard changes
does the same after a conflicting or refused save, as does Retry after a shown review fails to refresh. Local
drafts and uncertainty survive panel remounts within the same person/client epoch. After Records closes,
pending and remaining changes still save once the current day serves the matching row, and a confirmed
save refreshes a stale row once unless the day changes first. Conflicting drafts
remain visible until the operator discards them. Footer Discard and Ctrl+Z restore the exact prior
selected set. If Discard disables or removes the focused button and focus falls back to the
dialog, focus returns to the last focused record heading so Ctrl+Z works once Discard finishes.
If the operator tabs to **Record N needs review** while Discard refreshes the records and the
refresh removes that button, focus returns to that record’s heading. When Discard covers several
records, focus returns once the last one finishes. Moving to a control that
remains available, including Close, takes precedence after Discard or Undo. Deselecting every record alone leaves the editor open.

While the full-screen preview is attached, Escape returns to the record's Full screen button.
With the preview closed, Escape closes Records and keeps the draft.

The failed child’s Logs body offers Retry when the server allows it. When changed record evidence invalidates
earlier corrections or review choices, the existing warning banner names the source page and revision.
Closing the Records dialog returns to the same Logs panel.

### Emergency Contact filing

A finished Emergency Contact batch with an unresolved OnBase filing shows **Done with a filing
exception** in Queue. Each person's row has one status that covers the Save and the filing. A person whose
own run failed or waits for the operator opens that run; otherwise a filing that needs the operator opens its current attempt. An unresolved filing keeps the person out of the
finished count. If Relay has stored proof that OnBase saved the document, Queue counts the filing
as finished even if the run stopped, failed or was interrupted. Logs keep the run's outcome, show
its failure or decision and link to earlier and current attempts, including attempts started on
another day. An attempt opened on another day keeps its batch's workflow as the Queue scope.

For the current filing, Logs show Retry when Relay can prove a committed Save and an eligible
pre-Import failure after the batch settles. Legacy held joins retain in-flight Retry and their
running Pause and Stop controls. An eligible queued or running post-finish retry has its own Stop
in Logs. Review and uncertain Import open the filing's own decision. The batch keeps its recorded
completion time and receipt.

## Notifications

The bell names loading, unavailable, or unread count and opens the inbox popover. A blue dot in the bell's open outline means something is unread.
The inbox has All/Unread tabs, Mark all read, Clear all, Erase on each row, and exact destination actions.
Mark all read sends one command with the notices and revisions on screen, so one that arrives later stays unread.
A row leads with what happened and a short age, with the people and their workflow under it. A run without a name of its own, or whose only subject is its workflow label, shows the workflow once and never counts as a person. An unknown kind leads with its own title. Ages use whole elapsed days starting at 24 hours.
A dry-run row says Dry run after the people and workflow. Run events share a row when their kind, text, read state, day and mode match. The mode comes from the queue rows of the days opened in the session; a run whose mode is not known keeps its own row.
A row with several people opens in place and lists each one with their own run and Erase. Up and Down move between rows and people, Right opens a row and Left closes it. When a change moves a notice to another row, an open row stays open and focus stays on that notice. Opening a run marks its notice read; opening the list does not.
Erase, where a row can be cleared, takes the place of the age on hover or focus. A row with several people names it Erase all and how many. It sends one command with the notices and revisions the row shows, so one that arrives later stays.
A row with several people whose notices still wait on the operator has no Erase and keeps its age; each notice is erased on its own in the opened row. An erased notice stays
cleared after a reload until it repeats. Clearing a notice never changes its run, gate, write or storage state. Clear all skips notices
still waiting on the operator. An unsettled recovery-command notice and read-only archive notices have no Clear.
No notifications and no unread notifications are separate empty states.
When one read of the list fails after a good one, the rows stay with their actions off while the server reads again. When that read fails too,
the panel shows only "Could not load notifications" until a read works. A notice about a command sent from this window stays listed above the loading rows or that message.

The rail reads one `InboxWiring`; the harness supplies sample notifications derived from current queue rows by `useNotificationsSampleInbox`, with read flags in memory. Read is separate from urgency resolution. Opening a valid target marks read and
closes the popover. When a run opens, the dashboard requests focus on its main region.
If the main region already has focus when the popover closes, it keeps focus.
If the operator moves to another control such as Search before the next frame, focus stays there.
The request leaves focus in an open dialog or menu and cannot move it into a replacement dashboard.
An open failure appears in the panel's status region, with focus and unread state
preserved for another attempt. Each refusal updates the same mounted status region, including repeated
refusals with identical text. An enabled recovery notice without a destination announces a refusal.
While a row is opening, activating it again does nothing. If Settings
asks whether to discard a draft, replacing the confirmation cancels its previous attempt. Keep editing cancels the current attempt and restores the original focus.
If a new confirmation opens while a cancelled one is still closing, focus stays in the new one until the operator chooses. The panel stays open with the
same filter and the row is ready to retry. Closing the panel discards the failure and invalidates a pending open.
Clearing a row, removing it from the inbox or changing its destination cancels a pending open.
A refresh that retains the same notice and destination lets it continue. If a refresh removes
the focused row, focus returns to the panel header. If the route or notice changes while Settings
asks for confirmation, confirming the obsolete exit keeps both drafts. After Discard changes,
the run destination is read again. Both drafts stay in the mounted Settings page until the validated
navigation leaves it. Browser Back cancels that read's navigation as soon as the history event arrives,
before the Settings entry is restored. Back then receives its own confirmation. A failed or cancelled
read keeps Settings and its drafts.
When confirmation closes without navigation, focus returns to the row if it can receive focus,
or to the Notifications panel if the row is gone or disabled.
A deleted run says so on its own row. Storage notices show their details in place. Their Clear button stays visible while the latest warning awaits a
health observation. During that interval the server refuses Clear and any Clear all selection that includes the warning.
If the health write fails, the warning remains protected until a saved observation covers it. The operator can then dismiss it
without opening Settings. Clear all skips the warning while the condition is still active.

People with one displayed name count as different people when the server's `personKey` differs. It is a hash of the run's EID or email, absent for protected input, and never shown.
Repeats fold into one row with a count: a failure folds across runs for the
same workflow, person and failure text, with its repeating notice; every other event folds per run. When only the workflow label is known, the same failure folds only within its own run. Unread failures and waits, and every notice still waiting on the operator, sit under
Needs you; read-only archive notices list under History; everything else, read ones included, lists under Earlier. Escape or a click outside closes the popover. Focus returns to the bell unless it has already moved elsewhere. A ping uses
the shared toast; the bell opens the inbox.

The mounted inbox reads the canonical notification snapshot and resolves targets through the typed client. Read state is persisted by the notification command owner. The search adapter reads cross-date results.

## Sessions and workers

The read-only sample shows retained session cards with worker actions and idle refreshes unavailable. Workflow selection stays local while navigating through Settings and the queue. Sample keyboard, appearance, General and Account changes are unavailable. Account and connection controls, credential editors, and native path selection require a confirmed installed environment. A failed environment read leaves these controls unavailable until Retry succeeds.

Queue and Logs expose the retained runs and decision details in a sample. Run commands and decision answers are unavailable until the environment is confirmed installed. Opening related runs, searching, filtering and opening Start or Rerun for review remain available. Start and Rerun launch and readiness preparation require a confirmed installed environment, including when readiness or a plan is already available. Notifications can open a linked run without marking it read, and their read and clear commands are unavailable. Assistant History opens saved conversations without saving the selection. New chats, changes to saved chats and sending are unavailable, and Export in Records is off. The unavailable environment state uses its own notice.

`SessionPanel` mounts `SessionsView` with the served day and `createSessionPreviewPort`; a harness may replace both through `sessionsHarness`.
Catalog IDs resolve worker labels. Unknown worker workflows throw. Loading, unavailable, ready
with no workers, and ready workers are distinct states. The open panel holds one row of
worker cards that scrolls sideways and is as tall as one card. A card lives exactly as long as its worker's browser window: it appears when the served worker carries an open browser session and is removed when that session closes, whatever the reason (finished, stopped, failed, crashed). A worker with no open session has no card, so there are no ended or failed cards, no Show ended control, and the header counts only workers with an open window. Failures stay in the backend log and the run's timeline. A card's browser chips show the served health of its sessions; the worker's phase word and its controls come from the served worker card.
Add workers is a dialog from the sidebar footer.
The console docks under the queue and the log and is toggled by the sidebar footer's console icon. Opening it from the icon moves
focus into the console, × returns focus to the icon, and the top border resizes it by drag or the arrow keys.

Cards show workflow/state, subject, browser systems and availability, and footer controls. Running offers Pause, paused offers Resume, non-idle offers Stop, and idle offers Remove worker. Pending operations lock duplicate
commands; Relay reads an unsettled result back itself and no card shows a check control. Removing a card returns focus to the strip toggle.

A pending Add is one "Starting" card first in the strip and a pending Remove reads "Removing" on its card's status word, both
until settlement; one hidden status line in the panel announces them, and neither is a toast. The result of an Add, confirmed
or refused, and a failed Remove are one short toast each; an Add confirmed only by reading back shows as the new worker alone.

When the Starting card appears, the strip scrolls to the beginning without moving focus.
Worker updates preserve the operator's scroll position. Reopening Sessions recalculates
the resize handle's upper limit and keeps the selected height.

The panel's status line and each card's operation line are polite live regions that are mounted before the first request. The
panel line stays in place while the panel is collapsed, closed or reopened. Each has the status role only while it has a message.
Pause, Resume, Stop and Restart announce on their card. A refusal appears as one alert with the full reason in its tooltip.
The card skips progress and confirmation messages for background refreshes. It still shows an alert if Relay refuses the
refresh. If Relay cannot confirm the result, it shows a toast.

The page's `main` region is hidden from assistive technology while the inbox, a dialog, a drawer or Search covers it, with Sessions
open or closed. The overlay library spares live regions and everything around them, so `main` sets this itself. The Sessions
regions stay mounted underneath and can announce again once the overlay closes.

Add workers selects workflow and count with increment/decrement controls. The count is bounded
from 1 to 20 in the dialog. The served command admits the requested pool membership and returns the exact worker-operation results.

Idle workers with at least one browser and every browser ready have a white five-minute countdown
ring. Due refresh targets the owned physical browser sessions. Activity, unavailability, removal,
or unmount cancels eligibility. Only a matching acknowledgment rearms the timer; refused or
uncertain requests do not automatically resubmit.

Browser requirements describe stable declared slots independently of observed open sessions.
An unopened requirement has no session ID, age, or health. Cards label it “Not opened” (“Opening”
while the worker starts), reserving “Unavailable” for observed sessions without verified health.
An observed login in progress also shows “Opening”; a leased callback shows “In use”. A proved
closed session shows “Closed” in its required slot without becoming an open browser or refresh target.
An operator or shutdown stop shows “Stopped” after restart; a recorded crash remains “Failed”.
Declared requirements stay visible when the open-session list is empty.

## Assistant

The assistant starts closed and opens through its launcher or keyboard shortcut. Opening focuses
the available composer, the account action or a panel control. Escape, Close and the shortcut return
focus from the panel to the launcher. The floating panel leaves the dashboard available. The launcher
counts unread priority notifications and open Assistant proposals. Its icon shows the current chat's
running turn, then briefly its success or failure. Hiding the panel or opening History keeps that
mark. Changing chats clears it, and the next chat shows only its own turns.

The launcher floats over the queue, Logs and Spreadsheets in the same place. Drag it, or move it with
the arrow keys while it has focus; press Home or drop it near its corner to return it.
`shell/assistant-launcher-place.ts` keeps a place for each profile in the browser's local storage,
outside the served preferences. The panel opens at the lower right wherever the launcher is.
While the panel is visible, the shell measures the top edge of the first Logs card. It measures
again when the Logs column, its cards or the window resize. The panel stays at or below that edge.

The HUB shell mounts the assistant with a controller per chat and the selected profile's served history. Account or profile authority changes invalidate in-flight work. Replies use structured parts for actions, run links and server-owned results.

Send `/assistant-model` to read the selected profile's served model and effort. Send
`/assistant-model SLUG EFFORT` to choose them through the normal operator command. The command uses
that read's profile, epoch and expected revision; confirmed readback must match the next revision and
choice. Unknown settlement stays visible without automatic retry. A saved choice invalidates earlier
verification and in-flight inference; it does not establish account eligibility or permission.

The assistant can send when ChatGPT sign-in works or a copy has a usable API key selected. Copies
default to the usable key at startup. The same Settings choice applies to the next Assistant turn,
the next OCR operation and the Start dialog's OCR readiness check.
A message that gets no reply shows the normal failure.

Both setup commands are text-only. Recognized setup forms refuse attachments before file reading,
registration or sending. A served `CHATGPT_USAGE_UNAVAILABLE` account resource (unreadable usage meter) counts as signed in.
Action admission checks the connected ChatGPT account and the active workspace.

Chat titles, drafts and settled replies use the profile-scoped history service. Imported browser transcripts display historical text and carry no executable authority. Attached spreadsheets use the typed attachment route and expose structure to the model without sending cell values. Supported spreadsheet actions include import, updating named versions and download. An attached PDF can prepare a supported document workflow proposal for typed confirmation.

The operator can edit, steer or remove a waiting message. Steer interrupts model generation, lets a running
tool finish and keeps the messages in order. A yes, a retry and an approved start finish separately.
Switching between waiting messages keeps each unfinished edit separate from the composer draft.
An open or parked edit retains the original text. If it changed elsewhere, the first Save acknowledges that version and the next Save uses the displayed queue revision.
If the original leaves the queue during an edit, sending the new text uses Ask.

The composer provides model, effort and approval controls. The model and effort picker reads its catalog
while the Assistant panel is open and the window is visible. Hiding either cancels a pending read.
Reopening reuses a loaded catalog for the same account check. The picker saves through the same
preference command as the text setup command. Supported dry runs can start in Full access when the
active profile permits it. Run and spreadsheet proposals that require confirmation wait for an explicit
typed answer. Started sessions can be opened in Queue and Logs or cancelled with Stop.

Dashboard help uses the existing `describe_workflow` read tool. A served workflow ID returns exact
facts. An argument beginning with `help:` followed by a space searches the operator help compiled into this build and
the admitted facts for served workflows. Matches name a dashboard location or help heading.
An ambiguous or missing match supplies a follow-up question. The search reads only compiled
operator topics, public readiness error messages and served workflow facts. Every view has a local
origin. Run Checks, Logs, Queue, Spreadsheets, Explorer and Analytics each have a closed screen
identifier, and only those six identifiers travel with a send, including queued requests. Records,
The Run dialog and "another view" are local names, and a send from them carries no screen
identifier. From a drawn modal Run dialog, the Open assistant shortcut
sets the dialog aside while preserving its draft and stage, opens and focuses the Assistant, and
restores the dialog and focus on Escape, Close, the shortcut or Back to run; starting or rerunning a different run while one is
set aside resumes the kept dialog with a notice. Changing screens, days or the selected run never
cancels or aborts an in-progress turn, chain, proposal or queued message. Each question and its
answer display a local origin label when the view or the run differs from the current one. The view
name, the label and its run reference stay in the browser, and reloaded messages without a recorded
origin show no screen claim. An unknown queued send reads back
before a later send. Absent sends recover with the read revision and failed readbacks remain unknown.
When the earlier message is present and the text, message attachments and spreadsheet identities
match, the notice keeps the draft for a deliberate repeat, including after a run or approval mode
change. A chat read that shows the earlier message clears the unchanged draft and the notice, so the
same text sent later is a new message. A Send pressed before that read is still the earlier message and
sends nothing. Spreadsheets are saved to the library. Attached files upload
when Send is pressed, never in the background. A missing file stops the send, including when an
expired upload is read again. The draft stays in the composer, the tile says "File not found" and
the toast says "Message not sent". Send stays off until the operator removes or replaces the file.
The warning follows the file through queue changes and chat switches, even if the read fails
while another chat is open. Other read failures and upload refusals also stop the send.
A file refused before it became an attachment stays with the draft across chat switches.
Unless the operator removes it, its tile stays until the message is sent and the request carries
`attachmentsLeftOut: true` without a name. The mark is stored in the accepted turn. File reads, new PDF starts and replay ignore
files from messages before the latest marked one. A message with attachments or the mark supersedes
an open proposal and cannot approve, include skipped rows, confirm a worksheet check or retry a chain.
A later Retry cannot reuse an approval from before that message. An unknown send keeps its uploaded copies for the comparison above.
A received earlier message releases them. A new request keeps the queue revision of the check, so
it is refused if the earlier message arrives in the meantime. A refusal for an unavailable copy releases them too, and the same Send uploads
the files again once with a new request. The server still refuses a copy that
another message holds.
A refused or unknown send keeps the draft and its file list. Confirmation clears the sent files
and only the refusals present at Send in the originating chat, even after a chat switch.
An open chat keeps the files once when Relay accepts the message, including when a later queue
read confirms its message ID. The files stay with that chat if the operator switches before the
panel redraws. Closing the panel before confirmation skips retention for that send, even if the
operator reopens it before confirmation. A change of authority or a stopped send also leaves no new sent files.
It clears the text unless the operator edited it or changed the ordered attachment IDs, even if
the operator then reversed the edit. Refusals, reads in progress and file status changes do not
count as edits. Each text edit saves the same text for the controller and the message box.
Clearing the box after confirmation leaves the controller prompt intact.
Rename and Delete use the chat revision shown when the operator opens the dialog, including for
other rows in History. If the chat changed or disappeared, Relay refuses the edit, refreshes History
and shows the conflict. The operator must reopen the dialog to try again.
Choosing a chat in History keeps History open until Relay saves the selection and reads the chat back.
The save receipt must name the chosen chat and advance its expected revision by one. The chat must
still be listed and selected on the server, including in the latest list reported while the transcript
loads. The transcript must include the saved revision and be as new as the chat's list entry.
Otherwise History keeps the prior chat with the reason, and the chat can be chosen again.
The read-only dashboard checks the list entry and skips saving the choice and checking the server's selection.
In both modes, History stays open if the chat or its message queue is older than the copy in the window.
The selection updates the attention count and delivers run notices only after the chat passes these checks.
A newer live refresh keeps its count and notices if it finishes while the chat loads.
Back, New chat, another choice or hiding the panel replaces a pending selection.
Relay stops its reads and ignores its late result. A reload shows its list, attention count and
conversations together, or nothing if it is replaced first. Each window saves one choice at a time: a newer choice
or New chat waits until the server answers the earlier save, then saves last. A choice replaced before
it is sent is never saved. After Back or hiding the panel, the server keeps a selection it already
received, so the next load can open that chat.
The selected conversation refreshes when it opens. While the conversation is visible, Relay checks
a waiting queued reply two seconds after the last read and checks direct reply progress every half
second. Closing the panel, opening Chat History or hiding the window stops those periodic checks.
Chat History still receives updates to the list. A server change for the window's open chat can also
refresh its transcript while History is visible or the panel is closed. Relay checks up to three
times for a started run whose link is missing.
A hidden window defers those reads until it returns. An idle chat has no timer.
The chat list, run notices and attention count are read when the server reports a change to any chat,
when the panel opens and when the window returns with the panel open or a change waiting. Each window
keeps its own open chat. If that chat was deleted, the window opens the last selected chat. The list
leaves out a chat whose served expiry has passed. An expired open chat stays until the next list read.
A typed yes uses the displayed conversation revision captured before spreadsheet registration.
The help tool uses the screen identifier to disambiguate close matches. Navigation, sessions and
proposals use their separate action checks.

The operator writes free text. When a served Queue run is selected, the assistant receives it as an opaque run reference and can read it with the read tools. Answers show real names and IDs in place of references; the model never receives them.

## Settings

The Settings scroll pane ends above the runtime profile label. A failed environment read gives
the taller Retry notice extra room. The spreadsheet list keeps its existing clearance above the
Assistant launcher when the profile is visible.

Settings is a full-height takeover with its own navigation rail, search, a guarded Back to app
control and body content. Back to app closes Settings and has the accessible name
`Back to app, Close settings`. It looks the same under the pointer and shows a focus ring for the
keyboard. The rail remains available while served fields load/fail. Search
targets the exact field/disclosure, supports keyboard traversal, and announces missing targets.
Section scroll positions are retained within the mounted page. Selecting a field in search scrolls to
it, including when it is selected again. Run dialog fixes target specific settings. Restoring a Settings URL
with `start=1` and `settingsFrom=run` but no `settingsTarget` focuses the page content. Unsaved and uncertain settings drafts participate in exit and unload guards.

| Group | Pages |
| --- | --- |
| Workspace | `general` General, `account` Account |
| Data | `spreadsheets` Spreadsheets, `records` Records, `explorer` Explorer, `activity` Analytics |
| Help | `keyboard` Keyboard |

General holds the editable settings that earlier builds split into Display, Performance, Paths, Routes
and Providers. `settings-model.ts` resolves aliases: `display`, `annual-dates`, `providers`,
`provider-env`, `paths`, `routes`, `runtime-isolation`, `storage`, `preflight` and the workflow
capabilities route open General; `credentials` and `protected-store` open Account. An empty
section opens the first entry. An unknown section shows No such settings section. The
Settings sidebar has no Advanced or Status group, and no Preflight, Storage or capabilities page.

### General and ChatGPT account

General composes ChatGPT account, appearance, ordinary General fields and annual dates. Appearance has a Light/Dark toggle and an Animations switch. A preference shows its new value at once, with a row that stays in view at the top of the page if saving fails. An edit that lost to a different newer value is not sent. It shows one warning toast instead, or the notice in its shortcut editor while that is open and names the change; the newer value and any failure already shown stay. When the same value is stored while an edit waits for an earlier save, the edit settles without a send or a message, and its shortcut editor closes. The Full access setting governs whether the assistant can directly start supported dry runs.

**Erase** in Account uses the active ready profile's session owner and the typed delete client. Its confirmation
is keyed to the profile and session epoch, and the request carries both as expected authority. The server
atomically compares them with the authenticated selection before stopping work, detaching or erasing data. Rendering, navigation and Cancel dispatch nothing; confirmation
dispatches once and disables deletion. Only the delete endpoint's final signed-out acknowledgment clears
the session and triggers one fresh workspace read. Refused, nonfinal and lost replies stay visible and locked across Settings navigation,
without automatic retry or an erasure claim. While held, the same client cannot reopen workspace authority
or read protected Duo keys. Incomplete closure or an erasure refusal requiring restart tells the
operator to quit Relay completely and reopen it. When a refused, failed or pending reply carries
`deletionRecorded: true`, the message says that Relay tries to finish the deletion at the next start.
An erasure refusal without it says that the account is not deleted, or names the run whose save
record is damaged. With `"unknown"`, the message says
that Relay could not finish or confirm the deletion.
Reload checks the workspace through the ordinary startup read.
The confirmation returns focus to the status or refusal when the erase button is disabled.
When startup withdraws an unfinished erasure, the workspace shows a notice above every page until the
operator dismisses it. `app/deletion-notice-model.ts` owns its text.
A missing served profile keeps the control unavailable.

Shared date controls display `MM/DD/YYYY` and preserve partial input during unrelated renders. The display settings edit `display.screenWidth` and `display.screenHeight`.

`ChatGptAccountContext` provides `ChatGptAccountPort`; its default is a memory preview. Continue
with ChatGPT invokes `signIn` directly with plan use requested. There is no intermediate dashboard
sign-in dialog. The model distinguishes loading, signed-out, expired, unavailable, and connected,
with plan-use state separate from identity. An expired session reads `Session expired` with Reconnect,
which signs the expired account out and then starts sign-in. Where the runtime refuses renewal (staging
and development copies) the row shows Reconnect and Disconnect. Both ask first. The Reconnect question says
that it disconnects the expired session and then opens sign-in. The Disconnect question says that this copy
cannot renew the session. Both actions are off while the account is read again, and the Reconnect question
closes. A copy also shows the Connection row. Choosing Subscription there toasts that it lasts until
Relay restarts. Choosing API key replaces the ChatGPT row with an API key row. Without a key it has a private field and a check icon named Save API key,
and the connection switches when the key is saved. The field empties on Save and Relay never shows the key again: a saved key shows
eight dots, a pencil named Edit API key and a bin named Remove API key. Enter saves. Escape drops the typed key or leaves the edit, and with
nothing to drop it closes Settings. While Relay checks a key the field is off and the check spins as Checking API key. Remove asks once and returns to Subscription. A refused key reads `This key did not work`
in small neutral text with a thin icon. When Relay cannot use the key file or its folder, the row says so with
Remove only; if that fails, it says to delete the key in the API key file or check its folder. On Subscription a line under
Connection names the problem without the instruction. A failure message leaves when the operator types.
Text with white space inside is refused in the browser and not sent.
Focus returns to the field, Edit API key, Remove API key or the chosen connection after each action, unless the operator clicked elsewhere.
A failed check reads `ChatGPT unavailable` with Retry; unknown unavailable state never implies stored credentials. OCR diagnostics
live in Preflight, outside the account panel. Sign-out requires acknowledgment. Usage links to
`https://chatgpt.com/settings/usage`. OAuth, consent, eligibility, usage limits, and secure token
persistence require the backend account adapter. A displayed preview identity never proves plan access.
Returning focus or visibility to Relay re-reads the original pending sign-in attempt, replacing its
previous completion read. Only that attempt's typed result settles sign-in; cancellation, expiry and
profile disposal abort its read and remove its listeners.
Lost completion delivery retains those listeners and the original deadline even if account readback
already shows connected. Successful completion replay reads the current account, and the browser
revalidates it after delivery before publishing account state. Sign-out in progress is unavailable;
an original typed closure refusal remains refused regardless of the current account.
Account GET reads return `{account, connection, usage}`. On demand, the account service reads the
bounded authenticated models catalog and retains its explicit success or failure for five minutes;
account authority changes invalidate that observation. It shares concurrent reads, checks admission
and resource closure even on a cache hit, and cancels the shared check after its last reader leaves.
No startup, timer, sign-in or inference operation performs this status check. Usage reflects local
plan authority; its reset time remains unknown. Eligible access tokens renew during the check,
including after restart. A renewable access-token expiry therefore keeps the connection; temporary renewal failures
remain unavailable, and terminal refresh denial requires sign-in again.

### Editable fields, Credentials, and Paths

The typed editor carries effective/default/override values, field metadata, validation, and
persisted/active revisions. Names follow field paths. Credentials uses protected presence authority
and UCPath-scoped autocomplete; tokens and secrets never enter logs or URL state.
Workflow configuration shows read-only Timekeeper name and Timekeeper initials from bootstrap
`actor.label`, with one initial per word and no removal action. Credentials has no historical
pseudonym field. Storage credential checks list only the three current protected settings.

Account and person preferences without day rows share the editable Settings document. They join
the same initial read, refresh or retry. Either can finish a pending read after the other leaves.
The last reader leaving cancels it. Preferences with day rows receive updates from the stream
and the editor, but their subscription alone cannot keep a read open.

When preferences receive the current Settings row before the editor’s read finishes, the
open editor can save against that row. This also applies after a reset or while reconnecting.
A late reply cannot replace the row. A refresh keeps the current fields editable and waits
for a loaded document before sending a save.

A day-stream reset clears the document. An open editor or preferences connection without day rows
reads again immediately while visible. Hidden resets share one read on return while a reader remains.
Closing and reopening Account while hidden keeps credentials unavailable until that read succeeds.
The editor and preferences without day rows wait for the fresh document before editing. Explicit
refresh and save readback can run while hidden.

Ordinary typing saves after 700 ms and credential typing after 1200 ms, or when focus leaves the
whole field. A date saves only while its field shows it: an empty part, a year under
four digits or a day such as 02/30 is no date, and leaving the field then shows the saved date again.
After Backspace or Delete a whole date waits until focus leaves.
Moving between segments of a composite does not flush. Invalid drafts keep inline
validation. Pending saves lock controls. Matching acknowledgment and readback produce the shared
value-free toast; a refusal, conflict or save that did not land is one row that stays in view at the top of the page and is announced on every failed try, or a toast that stays until closed once Settings is closed. Save recovery remains
after toast expiry. Blur never retries a failed/uncertain attempt. Text fields keep native undo,
while unsaved date/folder choices revert within their field.

Reopening Settings during a credential save follows the same attempt. If Relay cannot read the
outcome, it says “Could not confirm the save.” A confirmed save keeps the reopened controls locked
until a fresh read matches that attempt. Retry reads credentials under the original authority and
never sends the save again. Changing the selected day starts a fresh check. An earlier day’s
reply cannot unlock the controls. If dashboard authority changes while a save is pending, its
reply is missing or verification is incomplete, Settings keeps credentials locked and explains
why on every visit. In a different profile or a new sign-in, Settings drops the submitted text
and hides protected values while the save is unresolved. Text not yet submitted stays in its
field. Profiles share the local operator ID. A new workspace can check the save only with the
original client, profile, session epoch, actor and descriptor. An exact rejection releases the
pending lock without another write. If the selected day changed under the original authority, a
rejected or conflicting save keeps the typed text in its field. Neither a timer nor leaving that
field sends the text again. After a conflict that arrives once the day changed or Settings
reopened, Settings reads credentials again. If the window is hidden, that read waits until the
window returns, and closing Settings cancels it. For an applied reply, Settings reads credentials
independently after the command settles.
A fresh read can confirm only a retained applied reply for the original command. The next
protected revision, credential identities and submitted changes must all match. A lost reply
leaves the save unconfirmed even if another command saved identical values. Reload shows
current settings without settling that attempt. Retry appears only when a retained reply
can be checked and makes one fresh read without sending the command again. It stays available
while the original workspace cannot read the credential store, and each failed Retry is
announced as a new row. The credential row stands above any other failed save, so an ordinary
refusal, a conflict or an Account detail that was not saved keeps its own row. When neither save
could be confirmed, the rows say “Could not confirm the credential save” and “Could not confirm
the settings save.” While an Account save waits for a refresh, both credential pencils stay
locked.

Paths retains native pickers for ordinary document, download, and report folders. Runtime state
and evidence roots are read-only; no location-changing action is offered. Performance and Routes retain their existing metadata/authority, and missing
served values remain unavailable.

### Preflight and storage

Settings has no Preflight or Storage page. Preflight appears only as the Checks stage of the run
dialog, which has three served states. Checking shows a skeleton list and a Checking status; it does not keep the previous report visible. Unavailable shows one
failure notice with Check again. Ready lists only checks that are not passing, failures first and then
warnings, each with its title and a one-line description; when nothing needs attention it says Ready
to start. The stage shows no fingerprint or checked time. A failed check with a known remedy has a
Fix button named for the remedy that opens its Settings section; a warning has no button, and a
failed check with no remedy shows Failed alone. Opening a Fix does not repair anything. Start stays
off until every check was read and none failed. An Account remedy follows the requested control
if it loads later and the operator has left focus alone. Returning from Account reads readiness
again and requires an explicit Start, with the current step selection and Rerun source retained.
Closing or hiding the dialog, or starting a newer check, cancels the readiness, settings and workflow
reads still in progress. A check request already sent is not cancelled. If the settings or workflow
read fails before that request, Relay cancels the other one and shows the first failure.

Test OCR and Clear run history have no dashboard control. Storage repairs itself at startup before
ordinary runtime admission; Settings rendering performs no repair or backup, and automatic backup
and repair records stay on disk without dashboard notices. Settings, credentials, spreadsheets and
retained write evidence stay protected.

### Keyboard

The existing keyboard controls edit the current person’s ordinary settings through the typed client
and settings command executor. The strict shared model rejects reserved keys and duplicate chords.
Search defaults to `/` and Start run to `r`. Open assistant defaults to ⌘J on Mac and Ctrl+/ on
Windows when the shortcut is free. Ctrl+J stays available for Downloads in Edge. Edit or remove the
shortcut in Keyboard settings. The Assistant, Search and Start run hints show the first active key.
An exact saved key takes priority over a translated key. Keyboard shows reserved or displaced
keys as Inactive in the list and the editor. They stay saved until the operator changes or removes
them. Editing another shortcut leaves those saved keys in place. Shortcut search matches command
names and the key labels shown on the current system, such as ⌘J on Mac and Ctrl+/ on Windows.

Windows displays saved Command bindings with Ctrl and leaves the stored values intact. The keyboard
editor and dashboard skip Windows and browser shortcuts and Ctrl+Alt combinations used by AltGr.
Text fields keep their editing keys. In Logs, Ctrl+↑ and Ctrl+↓ jump to the first and last entries
on Windows, as ⌘↑ and ⌘↓ do on Mac. Home and End work on both systems.

Each command row has one pencil. Its dialog has one field and one bin for each key. A key press fills
the focused field; Tab moves on and Escape closes the dialog. The bin empties its field, and Save drops
empty fields and applies all changes together. A command without keys reads Unassigned. A refused key
is reported in the dialog, which stays open. Closing the dialog returns focus to the pencil.

If another window changes the same shortcut while Save waits, Relay keeps the newer binding.
The original dialog shows the conflict once when its draft differs from the newer binding.
If that dialog has closed, a warning appears once and any reopened draft stays intact.

Theme, animations, workflow panel mode, selected workflow and shortcuts share one renderer owner
per person/session epoch. Switching people clears that owner and its settings read cache; superseded
reads and command settlements cannot publish into the next person. Signed-out presentation uses
neutral defaults and cannot save. Preview compositions supply explicit in-memory preferences.
Origin-wide browser preferences are never read or adopted.

## Spreadsheets

Spreadsheets pauses unfinished list, catalog and preview reads when the window hides. Leaving Settings or choosing
another workbook cancels the affected reads. On return, the library requests the current selection once if needed.
A preview can join a workbook that another action is opening. If that action switches workbooks, the preview resumes
its own read. Import, mapping confirmation and explicit Retry can finish while the window is hidden.

Search, Settings and the Start workbook picker share a catalog read while any of them still needs it. Start and
Settings also share the compatibility check. After a catalog error, Search keeps old results unavailable until a
current read succeeds. A retry can satisfy an unfinished compatibility check only if the workbook versions match.

Spreadsheets lists the served library and workflow outputs. The list supports search, tag filters and pinning. An opened workbook shows one row with the search and the worksheet picker above the grid, and a Columns panel beside it. A read-only workbook, including one with formulas or formatting Relay cannot edit, has Columns in that row instead of the panel. For formulas or formatting, the Columns popover states the reason, and the region around the grid describes it to screen readers. With write access, the popover also points to importing the worksheet as a CSV file, which has neither. Mapping edits use revision-bound saves, and eligible worksheets with matching headers can copy a mapping. The view retains the workbook header while serving the opening, loaded or failed grid.
In the Columns panel, Tab moves from the worksheet to Email, Legal name, Lived name, Employee ID and Transaction Number.
The panel skips fields outside the current roster, shows each field once and keeps the remaining fields in their served order.

Records is a read-only page of its own in Settings, under Spreadsheets. `app/dashboard-takeovers.tsx` loads it from
`surfaces/spreadsheets/design/daily-records.tsx`. Choose workflows and results and one day or range of up to
31 Pacific days through today. The workflow choice includes declared workflows in every month. The page
shows the server's order and names the person on every row. The workflow and result menus stay open
while the operator checks several values. All clears its group. Person, Workflow, Result and Time
cycle through descending, ascending and normal order. The server orders the entire selection before
paging. Hover or keyboard focus reveals an inactive heading’s arrow. The active heading keeps its arrow visible.
An explicit descending Time arrow
uses the same query as normal order. Selecting one workflow hides the column and clears a workflow sort.
One line under the toolbar
holds the custom Start and End fields at the left and the counts at the right, so neither moves
the table. A mouse press on a month arrow in their calendars moves the focus to the days of the new month; a keyboard press keeps it on the arrow. Refresh for changed records and Open run for an unreadable run take the place of the counts after an export; any other failed export is a toast and the counts stay. The columns have the same widths while loading and for any rows. The selection reports distinct identified people and
five exclusive counts that add up to the record total. Rows explain restricted, unidentified and
unverified identities, older evidence, and identified people whose labels are unavailable. Expand
a row for its evidence, copy the run ID or open the run at the served run partition.

The URL retains the page, workflow and result filters, month, dates and normalized sort for Back from the run. Back reads the first page with a fresh digest. Records
saves its initial dates in its own history entry, and opening Records from Settings or Search starts
from today again. The server decides whether a date is in the future, and a refused date shows
"Choose dates through today (Pacific)" without Retry. Today reads the later of the
dashboard clock's Pacific day and the last day the server reported. When the answer or refusal shows
that the server is on another day, Records selects that day once and reads it, and prefers the
server's day until the clock's day changes. A refused default day is corrected the same way. The refusal
names only the server’s Pacific day.
A change of dashboard authority discards the previous server day and any pending Today correction.
Typed and linked dates are never changed.
Search text, paging and download authority stay in memory. Search pauses 250 ms before it reads and
starts empty when Records opens from Settings or Search. A new or cleared search starts at the first page.
When the window hides, Records pauses search and cancels any unfinished selection read. On return,
it reads the latest selection once if a read was deferred. An unchanged, loaded table stays in place.
An explicit download can finish while the window is hidden.
From the first edit of the search or a date, and during every filter change, sort, page change, refresh and Retry,
the loading rows replace the earlier rows and counts until the current read answers. Sorting, paging, export and row
actions wait with them, and an edited search or date drops a pending download. Pager buttons stay
mounted during a page change, and sort headings stay mounted during a sort. If the read fails while
focus is still on a heading or pager button, it moves to the Records section without scrolling.
Focus the operator has moved elsewhere stays there. Finished dates that cannot be read show no rows,
only the line that says why.
An export sends the search text in its request body, never in the address. A pending download disables paging.
Changing Records filters or order invalidates paging and downloads. Settings search leaves them intact. A failed read or
a stale digest hides the previous results and disables exports until the operator reads again. A failed
export keeps them. An unreadable run failure shows the short run ID and the workflow when available, with Open run.
Editing dates cancels a pending download and closes the export menu. Export stays off until the dates match the loaded report.
Export waits for current workflow choices. When several are checked, Export offers only those
workflows. Picking one reads page one again before offering a file with the new digest. Reopening Records loads the current selection when the window is visible.
Day and range downloads include every matching page and are disabled when the selection is empty.
Workbook exports include all retained dates for the selected workflow, results and search, even from an
empty day. Export is off when no records are retained at all. Exports require an installed dashboard and verify the attachment against the current
selection digest before saving. OCR Records remains in run review.

A saved worksheet without column bindings keeps its preview and picker. Set up columns is
available with write access. Field pickers return after readback confirms the saved setup.
Switching workbooks retires queued column edits and copies from the previous visit. Returning
to the same workbook starts a new visit. A save already sent can finish its readback. Later
edits stay in the draft with an unsaved notice until the operator edits again or discards them.
Field pickers stay unavailable while a sent copy is pending, including on return to its workbook.
Each sent save or copy can show one refusal while the same write access and dashboard authority
apply. After leaving Spreadsheets, switching workbooks or losing sight of the workbook, the toast
names the action and the workbook as displayed at dispatch. Returning never repeats the toast.
Losing installed access or changing authority retires the notice even if access returns.
A queued edit keeps an earlier save refusal on the draft
without repeating the toast or resending the write. If a catalog refresh removes the workbook
before dispatch, Relay keeps the edit unsaved and reports the refusal using the name shown when
the operator edited it. Retired edits and copies that never went out stay silent. If Relay confirms
the first save after a lost reply, it keeps later edits unsaved and alerts the operator.
If the library list disagrees with the open workbook, Relay holds edits and copies. A version
conflict also holds them, even if the cached list still matches the open workbook. Closing
that workbook requests a fresh list. Reopen it once to edit the current revision.
When column edits did not save, the Spreadsheets link asks before it discards them.
If a mapping save or copy remains unconfirmed, the Spreadsheets link returns to the
library and restores focus to the workbook row. Other workbooks remain readable. Reopening the
pending workbook in the same dashboard session restores its draft and read-only mapping preview.
With write access, Reload columns checks whether Relay can confirm the earlier save or
safely reopen the saved version. After a lost reply, the original revision keeps the draft held
even when the operation queue is empty. A newer revision can release a draft with no later edits.
When a read confirms the earlier write, later edits stay visible with an unsaved notice.
When the same workbook has advanced beyond the revision used by the earlier save and the read
does not confirm that save, Relay keeps the later edits visible, says "Newer version available" and
offers **Open it**. Confirming with **Discard** reads the workbook again and opens it only if the offered revision and
content still match. If the revision changed or the latest read is inconclusive, Relay retains the
draft and offers Reload again. Canceling keeps the draft and its save held.
If the read fails or the proof is incomplete, Relay keeps the draft held and leaves Reload available.
Use for all worksheets stays unavailable while the write is held. Reload only reads the library.
When a save becomes unconfirmed or access becomes read-only, a keyboard-focused field picker
that disappears hands focus to Reload columns if enabled, or to the worksheet cells.
The handoff preserves scroll and leaves focus alone after the operator moves to another control
or selects cells with the pointer.

Selection follows the worksheet preview that Reload accepts. Keeping a selection does not
confirm the save, and clearing it does not prevent later edits to the accepted version.
Pointer selection stays in place through failed reads, same-revision refreshes and confirmed
mapping saves when the selected cells retain their positions in the filtered preview. A reload
clears selection when it moves, removes or replaces a selected cell, or when Relay
cannot establish continuity with the new revision. The worksheet viewport stays mounted.

The preview preserves source header text. An unmapped column with a competing field match is
marked in the grid and in each field picker that offers the column. Ordinary unmapped columns show
their headers without a warning. A blank header row shows an invalid-header message above the grid.
Read-only previews keep these diagnostics. Columns shows field labels and mappings as text and explains
why editing is unavailable. A workbook restriction takes precedence over the dashboard access message.
The count covers current workflow fields. Saved mappings outside that count appear under Other mapped fields.

The sample dashboard and an environment that is loading or unavailable allow library search, tag filtering,
workbook reads and worksheet selection. Import, library changes, mapping edits and opening SharePoint links require
an installed environment. Queued changes check access again before sending. On an installed environment,
Import stays available while the library list loads, refreshes or fails to load. Field pickers on imports
and opened workbooks use a current compatibility read to offer the fields served workflows require.
When compatibility refreshes, fails or disagrees with the list, an opened workbook retains the last
verified field labels and shows their worksheet mappings. Existing field triggers stay focusable with
their choices disabled until compatibility is current. An initial load has no fields to show. Eligible
Set up columns and Use for all worksheets actions stay available during compatibility refresh.
If the library list read fails, the grid preview and worksheet picker stay available, and the Columns
panel shows a reload notice and holds mapping changes until a new list read starts.

Library changes, including pins, tags, renames, links, Sync, clones and removals, wait for a current list.
If a catalog refresh fails, the last loaded entries, search and list actions stay visible beside Retry.
A retained entry cannot authorize a change until a current list is served. A rename completion
closes only the dialog that submitted it, and preserves any newer typed value.

Opening a row moves focus to the Spreadsheets link, the only control in the breadcrumb. The
breadcrumb sits at the top left of the Settings pane, outside the centered body, and names the open
workbook or import draft. A long name truncates and shows in full on hover. Repeated Enter keydowns
on the link, list rows and the failed-open Retry are consumed.
A failed open announces the problem and offers Retry.
The Spreadsheets link restores the list's search, filters, ordering, scroll position and focused row.
When the row is gone, focus goes to a nearby visible row or the search field. A late reply leaves
focus where the operator moved it.

Opening a field picker scrolls to its mapped column when it has one. Choosing a column scrolls to
that column. Compatibility refresh settling preserves the grid scroll position, selected cells and
current focus.

A tag change shows at once and saves in order. If it is refused, the served tags return and a toast says what to do next.
A refused SharePoint import keeps its dialog open with the reason in it. A refused column save says in the line under
the spreadsheet name to go back and discard the changes.
A library change that stays unconfirmed shows as a row at the top of the page until a read settles it, also after
leaving Spreadsheets and returning.
Retry in that row reads the result without sending the change again. The page also checks it before the
next change to that spreadsheet.

The line under a linked spreadsheet's name starts with its served Sync status, also while an unconfirmed
change or a column save uses the rest of that line. A failed Sync stays there until the served status changes,
and its tooltip has the remedy and the time. Only a Sync requested in this window reports a confirmed or refused
result as a toast. A later one for the same spreadsheet replaces it; other spreadsheets keep theirs.
The result that Retry reads for an unconfirmed Sync replaces it too; Retry of any other change does not.

Add to library saves a local workbook with its prepared columns and draft tags in one request.
The line under the name on the import page counts the rows without a usable employee ID, so the grid
stays in place when the file opens. If the result is unconfirmed, that line says so instead, and choosing
Add to library again retries the original request with the same import ID so the workbook appears only once.

The SharePoint import dialog handles completion and feedback only while the submitting dialog is open.
Dismissal ends that dialog's feedback and preserves the fields and submission state of a later dialog.

CSV/XLSX parsing and export run in real workers. Import chooses the header row and kept sheets/columns,
then optionally binds retained columns to known fields. Unbound columns and roster tracker fields keep
their original values. Duplicate fields per sheet refuse. Canonical value issues show the original worksheet
row and column without blocking library import.
Confirmation physically removes preamble and excluded sheets/columns instead of merely hiding them.
Source headers, source column coordinates, header-row provenance, suggestion/manual basis, and stable
row identities survive. Imported rows retain their original worksheet row through sorting,
edits and library save/reopen; warnings use that location. Rows created without source provenance are
labelled with their current row. Inserted columns have a null source coordinate.

Editable XLSX imports include hidden and filtered rows. Worksheet/table filter rules are not imported.
Excel table filter metadata is removed only from a private parsing copy; original
bytes stay unchanged. Imports admit up to 250,000 populated cells across the workbook; null and empty
string cells do not count, while zero, false and formulas do. The editable grid is separately bounded
to 500,000 cell positions. Standard worksheet dimensions retain selected trailing blank rows and columns
when the grid fits. Otherwise imports trim only empty trailing padding, preserve all values and their
coordinates, and flag the trimmed metadata to refuse master mutation. A populated extent beyond the
grid bound refuses without dropping values. Malformed ranges or worksheet references still refuse.
Import errors show the populated count, limit and recovery advice without internal codes.
Column styles that extend to Excel's last column do not enlarge the imported data grid.
Values, supported fills, number formats, hyperlink URLs/text and rich-text runs survive library
save, reopen and XLSX export, while malformed table XML refuses import. The shared browser-safe
`rules/spreadsheets/workbook-io.ts` boundary uses `@shbernal/ts-xlsx` and retains hyperlink tooltips.
Editing a cell clears its old rich text and hyperlink metadata. Formulas import their stored results
and retain a presence flag. Master edits, keyed writes and Sync refuse formula-bearing workbooks
or metadata the editable model cannot preserve, including table structures and non-cell styles.
Saving replaces the spreadsheet content at its current revision.
`spreadsheet-fields-model.ts` reuses canonical intake field IDs and namespaces roster-only IDs. Header and field
suggestions are shared by both import paths through `rules/spreadsheets/column-mapping.ts`.
Canonical value checks use the intake field coercers and schemas without rewriting stored values.
Roster-only fields remain tracker text; workflow-specific transaction rules belong to execution admission.

Import previews a local file before adding it to the library. The served workbook actions include
cloning, download and SharePoint Sync. Action receipts and exact readback drive settlement.
A refused column save keeps the draft available for explicit discard. An unconfirmed column save
keeps its pending intent and blocks conflicting changes to that workbook while the operator
browses the library. A reply from a superseded authority leaves the save
unconfirmed. When editing is available again, **Reload columns** reads the same workbook
without resending the save or settling or canceling queued operations. Reload confirms the save
only if the expected next version matches the pending content exactly. A newer version prevents
the earlier save from applying at its original version, even if the new content cannot confirm it.
At the original version, Relay releases the draft only after an explicit storage failure response
from the same authority and a matching read snapshot that shows an empty operation queue. After a
lost or unreadable reply, an empty queue at that version cannot rule out admission still in flight.
When Relay reopens the saved workbook, later mapping edits use the accepted version.
A full dashboard reload ends custody of the in-memory draft. Queued workbook operations can
outlast the dashboard session.

## Analytics

Runs and Logs show one breadcrumb line at the top left of the Settings pane, outside the centered
body, as an open spreadsheet does. Analytics returns to the overview. In Logs, the middle button
returns to the run list with its search, order and page. Long names truncate and both parents stay
reachable. A cut name shows in full on hover, and on keyboard focus for a parent, without covering
Logs.

The displayed label is Analytics. Its source folder and route IDs are `activity`. Each section using default dates
waits for the served date after a clock gap. It can then open even while the Queue reconnects.
Analytics keeps the active search in memory while the date is checked. An explicit range can
still load and search during the check. While the window is hidden, overlapping day changes can invalidate the report. Analytics
asks for the latest range and drilldown on return. Closing the page cancels its reads. Reopening
starts a replacement read for an unfinished selection. Keyboard Retry keeps
focus in the report results during recovery and returns to Retry on a repeated refusal of the same
report read. The named results section accepts scripted focus and stays outside the Tab order.
A same-authority reset keeps the population refusal and Retry mounted. A successful passive read
moves focus to Analytics results only when it removes the focused Retry.
A passive refresh keeps the drilldown refusal and Retry in place until the read settles. Activating
Retry joins a refresh already in progress or starts a new retry, and replaces the refusal with the
Runs loading region. Loaded Runs and Logs keep their search controls mounted during this read.
Keyboard Retry moves focus to the visible Runs heading. A repeated refusal
returns focus to Retry if the same selection is still active and the heading still has focus. If
success removes a focused Retry or opens Logs while the heading holds focus, focus moves to the
Runs heading or the visible Logs region. Both targets show the keyboard focus ring.
When a population retry first reveals a retained Runs selection, focus stays on any control that
remains mounted. If breadcrumbs replace the toolbar while focus is on one of its controls or in its
workflow menu, focus moves to Analytics results. Tab can reach Search runs once the browse settles.
When the server rejects a stale Runs or Logs selection, Analytics reads the same dates once.
It resumes the current request only if the newer snapshot comes from the same source and matches
the report contents and run population. A changed selection or a second refusal leaves Retry visible.
If the refreshed selection has unavailable Logs, Analytics shows the reason and keeps the verified
snapshot for Retry and CSV export.
A cold link to a Runs selection reveals the Analytics failure and Retry when its population read
fails. The dependent browse waits for a population snapshot and the selection remains in the route.
If a reset interrupts the first selected Runs or Logs read and the population refresh fails,
Analytics keeps the selection and shows the population failure with one Retry in the Runs region.
Retry reads the population again before resuming the selected read. Rows and Logs for that
selection appear only after its authoritative read settles.
`ActivityReport` uses the served report-calendar date and feeds `ActivityView` from the complete
AP1 population. A harness may replace the report hook with `useActivityReport` to show sample values.
Invalid ranges, loading, empty periods and read/refusal failures remain distinct.
The date controls show one validation message. As in Records, a mouse press on a month arrow in the
Start or End calendar moves the focus to the days of the new month; a keyboard press keeps it on the
arrow. Search runs keeps typed text in page memory across Logs and Back. Navigation drops the search
from incoming links and never writes it into history.

Runs history, Workflows and Assistant start on the last seven Pacific calendar days. Each section
has 7d and 30d controls and a dates menu for those periods, Last 90 days and Custom date.
Start and End belong to that section. Its displayed dates identify the results during a change.
Invalid drafts leave the applied dates in place. A future section range shows the dates for
correction and sends no read for those dates. A direct filtered report link without a section
origin keeps its explicit valid interval even when it extends beyond the served day.
The clock check holds only sections following the served day.
Those sections share one notice and a single Retry if the check fails.

An `activity=from..to` link sets all three periods. After an edit, `activity` sets Runs and
`view.activityPeriods` sets Workflows and Assistant. Empty values follow the served day.
`view.activityFilters` keeps the two workflow choices. A drilldown records its source section
and concrete dates in `view.activityOrigin`. Correcting a linked drilldown changes its source.
The run list and run detail show the source dates below the breadcrumbs.
Dates that span New Year show both years in section headings, chart ranges and the export caption.
Back and Forward restore the overview choices. Opening Analytics from Settings or an Assistant
target starts a fresh overview.

Runs filters its chart and figures. Hover, tap or focus a bar to inspect its day or grouped dates.
The other bars dim, and the Runs date and five figures show that bucket. Each chart cell announces
the full date or range, outcome counts and shares, and the median of measured terminal runs in
that bucket and workflow selection. The Dates button announces its displayed dates and describes
the selected period during inspection. Escape, leaving with the pointer or keyboard, or tapping
outside restores the period. Pending reads clear inspection. A new period starts keyboard
navigation at its first bar.
Run links and Export use the selected period throughout. Workflows filters its table separately.
Export downloads all workflows in the displayed Runs snapshot, including Assistant totals for the Runs dates.
Each section shows its own empty result or refusal. Sections sharing a failed read share one Retry.

The server filters and sorts before
20-row paging; the view consumes its authoritative rows and counts once. Interrupted runs count toward Needs attention
and appear in its drilldown. Screen readers announce each summary label once. The colored dots
are decorative. Pending filter reads retain
controls and settled rows, mark stale authority, and refuse row navigation and export until settlement.
A same-authority reset keeps the last complete report and browse together, including the focused
Runs or Logs control. The browser reads the current population before refreshing its browse.
If a population or browse refresh fails, the report, Runs or Logs leave the screen and one centered
message with Retry takes their place. Focus inside them moves to Analytics results or the Runs heading.
The old report stays hidden while Retry reads, and exporting remains blocked until a fresh read
succeeds. An authority change clears the retained pair.
Successful root runs supply workflow averages; all terminal runs supply duration tiles. Measured
zero, empty known zero and unavailable measurements remain distinct. Unknown readback evidence stays
unavailable; production and test transactions remain separate from run counts.

Workflow source switches remain unchanged. Served generic identities never receive fictional Logs:
mock workflow detail is explicitly unavailable; served detail requires exact day-row membership and
the existing run-detail/log reader. AS1 retains summary/summary CSV/XLSX exports through the same
nested report authority. Export CSV downloads the snapshot-bound AP1 full population. The control stays
pending until the download settles and reports refusal without starting another request.
Analytics checks the current selection before sending the request and before offering the file.
If a refresh replaces the snapshot during export, Analytics discards the download.
Retrying the export clears the previous refusal.

## Explorer

Every registered workflow's Explorer timeline is generated from its definition. A timeline group with operator fields is one step: its description and the fields' fictional examples. Other groups show one step per node with its label, purpose (or the group description) and structure. The renderer validates the graph before projecting. No run values are inferred.

Explorer mounts in Settings and reads the current registered definition through the dashboard client. It opens on the workflow in `explore`; a workflow picked there takes over. The workflow picker opens main workflows and can resolve a child selection to its owning main workflow.

In Explorer and Logs, Tab enters a pick table at the selected radio or the first option. Arrow keys move focus and selection together and wrap at either end. The text field remains a separate Tab stop.

The served review spec renders options, steps, field disclosures and source details. Loading and
unavailable definitions have their own states. A same-authority reset keeps the mounted definition
and its local choices while revalidating it. A failed refresh leaves an unavailable notice with
Retry beside the retained definition. Cross-workflow links from that definition require a current
read. An authority change clears the retained definition. The Explorer route is read-only.
A reset cancels the read in progress. While the window is hidden, resets and version changes wait
and share one read when it returns. Retry reads at once and replaces that wait. Every mounted
Explorer with the same client and authority shares the read, which ends when the last one closes.
A refused initial read announces the definition failure. Keyboard Retry moves focus to the named
Workflow definition section while reading. The section accepts scripted focus and stays outside
the Tab order. On repeat refusal, Retry takes focus if the same definition is still active and the
section still holds focus. During a passive refresh the refusal and Retry stay mounted until
success. Success moves focus to Workflow definition only when it removes the focused Retry.
Recovery, a workflow change or moving focus ends the focus request.

## Removed routes and specimen

Archive has no mounted page, Queue action, search entry, notification shortcut, or version-bump UI.
The dashboard has no row context menus or mobile capture.
A legacy Archive URL shows Archive page removed and a guarded Return to dashboard. Existing stored
run data is not deleted by that notice.
UI catalog requests show UI catalog removed. Phone/mobile Capture Mode has no route or bundle.
Diagnostic screenshots and OCR source PDFs remain distinct supported surfaces.

`kit.html` is the design-system specimen. The production build leaves it out, so the dashboard does
not load components that only the specimen uses. In a staging or development checkout, `npm run web`
serves it at `/kit.html` on the Vite address. It renders actual primitives
without app/client/feature imports or registered workflow IDs as specimen values. It is not an
operator service surface.

## Verification and wiring

The mounted component set and the approved mock define presentation. Wiring changes producers,
view-model inputs, ports, hooks, and callbacks while keeping the rendered mock case identical.
[The wiring contract](frontend-backend-integration.md#current-frontend-wiring-checklist) names each surface's required identity, persistence, transitions, and acceptance checks.
Logs keep a cancelled run’s save question. Shared
[design rules](../../DESIGN.md) and [state gallery](../../src/dashboard/MOCKS.md)
own composition and visual checks.

The [separations dry-run screen journey](../../tests/dashboard/surfaces/run-detail/logs/log-sample.dry-run.integration.test.ts)
uses authenticated rename receipts and matching Run Detail revisions to drive two failed Logs
refreshes and recovery. The retained Timekeeper binding keeps the rename out of Queue and Run
Detail titles. The journey checks that the cover aborts pending captures, recovery loads the current
previews in the visible Data or Logs view, and closing Run Detail releases the recovered capture.

Command results remain `applied`, `already-applied`, `confirmation-required`, `conflict`, or `rejected`
through the shared settlement owner. Post-dispatch transport failure is unknown. Loading, empty,
unavailable, refused, and uncertain states never turn into fixture success. Served data errors never
fall back to mocks. Read-only navigation cannot approve, submit, repair, or retry an unknown write.

Backend policy owners are [workflow model](workflow-model.md), [task contract](task-contract.md),
[data intake and Edit Data](data-intake-and-edit-data.md), [write safety](write-safety.md) including Cancel of a waiting save,
[execution and sessions](execution-and-sessions.md) including a cancelled run that stays cancelled, [operator trust](operator-trust.md), and
[clock, configuration, and secrets](clock-config-secrets.md). Their schemas and services own durable
state; the dashboard renders the admitted projection and exact command result.

### Assistant production input boundary

The selected dashboard composition owns the assistant service, the same profile account and the
canonical command authorization. `src/backend/assistant/service.ts` runs one tool-calling turn:

- The operator's message goes to ChatGPT after `references.ts` masks it: Employee IDs become `[[E<n>.g<generation>]]`
  references; SSNs, email addresses, phone numbers and runs of 10 or more digits become fixed `[redacted …]` markers
  that no tool resolves; typed `[[`/`]]` brackets are neutralized. Names and dates pass as typed (operator decision D1).
- The developer prompt states the untrusted-data, reference and confirm-only rules, directs dashboard help questions
  to `describe_workflow` and lists the served workflows.
- Model calls offer the plugin tools from `src/backend/assistant/plugins/` in one strict `relay` namespace.
  A Separations tracker cross-check or an Emergency Contact worksheet check binds to the named library workbook and
  offers only `start_session`.
  A response carries at most one call. An unknown tool or malformed arguments end the turn as a typed refusal.
- A tool refusal (stale reference, unavailable read, oversized output) returns its catalog code and text to the model.
  If no later call of that tool succeeds, the turn ends `refused` with that code; model prose never replaces it.
- `turn-steering.ts` takes waiting messages into a running model answer. Before each further call the answer checks the
  queue and carries any proposal closure notice forward. If a message waits, the first message is stored as answered and the waiting one is accepted in the same
  transaction. The next model call gets the tool results so far and the new message. Runs already started stay in the
  chat above the new message. The same start call then returns `already-started` and starts nothing.
- A message taken in keeps the strictest access of the answer: one Ask message keeps every later start at Ask. The files
  of earlier messages are read from storage again. Earlier reasoning goes along only for the same model and account.
- A message taken in keeps the workflow the operator named and the selected run of the answer. A message that names another
  workflow or selects another run gets its own answer, and `steer` ends the running one first.
- A waiting message that does not fit in the input stays queued, and the running answer goes on without it.
- A request that changes something in Relay, such as a setting, an undo or a watch, is never joined with another message.
  It finishes first, or `steer` ends it as `ASSISTANT_CANCELLED` before it applies.
- If a joined answer stops, fails or is lost in a restart, later model input leaves out the messages it had taken over. An
  instruction whose answer started a run and then failed is left out too. The reply that names the started run stays.
- `steer` closes the current model request at once. A tool call always finishes and is recorded first, and the served
  queue names the message in `steerId` until then. A proposal the operator has not seen is withdrawn.
- An answer that carries out a yes, a chain, a retry or a confirmed check takes in no message. A message that Relay answers
  itself, such as a worksheet check, waits for the answer to end. `steer` ends the running answer and starts it. A message
  taken in never counts as a yes.
- A yes with a file or a file left out waits like any other file message, including after an edit or restart.
  It goes to the model. If it closes a typed proposal, Relay adds "Nothing was started." to the reply,
  even when the answer continues with another message. A bare yes with a PDF can reuse the workflow and
  OnBase choice from the closed proposal’s source message. The new proposal names the new PDF and needs a fresh yes.
- Stop ends the answer even when it names an earlier message of the same answer.
- At most eight model calls run per turn, including those that `steer` closed. Each tool output is at most 16 KB, and the history stays under 80,000 bytes.
- The answer's references of the current generation are replaced by the served values before it leaves the backend.

Read tools wrap the dashboard's own query owners (`src/backend/app/composition/dashboard/assistant-reads.ts`): cross-date search
(`find_runs`, `find_people`), run detail (`read_run`, `read_run_logs`), notifications, the workbook library catalog,
ordinary settings and the generated workflow facts (`describe_workflow`). Each tool declares the origin of every
free-text output leaf; the redaction audit registers each output as a `process-egress` surface, where only
repository-authored and declared-redacted leaves pass. Names, EIDs, run titles, notification text, workbook names
and types, and cell values reach the model only as references or not at all.

References live in memory per conversation and profile epoch. A table created after a restart or owner change has a
strictly later generation, so an old token returns "reference expired" instead of naming a different record.

Inference runs under the selected profile's account and current model preference. The account operation rechecks currentness before the Responses request and during streaming.

`src/backend/assistant/typed-proposals.ts` prepares workflow starts, reruns, run actions and spreadsheet proposals. It stores the values a proposal shows, such as Saves, Browser and Screenshots, with the proposal. Relay binds a typed answer to the rendered message and digest only when the operator sends no files and none were left out. Relay checks the queue before each row claim. Each claimed row is rechecked against current authority and settled independently. Unproved effects stay unknown. `src/backend/assistant/chains.ts` runs ordered operations through the same owners, stops on failure and checks eligibility before accepting a retry.

Before each approved saving step Relay checks the same chat’s queue in the transaction that records the
step start. It checks again immediately before claiming each row, including rows outside a plan.
A waiting file or a mark that a file was left out leaves the remaining rows unclaimed. The plan says
"Stopped because a newer message changes the files." Claimed rows finish once and their runs remain visible.
Lookups can continue. Retry requires a new review even if the waiting message was removed after the stop.

To answer a waiting UCPath save decision, Relay requires a unique prior operator transaction selection audited against the parked write attempt and a finished Check in UCPath run that reports that exact transaction saved. A chain can run the check and then request a separate typed yes. Relay verifies the binding again at yes and queues the existing read-only recheck. Run Detail serves the assistant’s attribution and a reference to the check run after the recheck proves the save.

Turning Full access on or off sets every waiting message to Ask in the same transaction as the settings save. A running
answer keeps Full access only while it stays on. `authorization.ts` compares settings revisions, so two other saves
between two checks also end it.

`start_session` uses a durable claim and the canonical start command. Transaction-free reads can continue under Ask
after Full access ends. Supported dry runs require Full access through dispatch. When a message joins
an answer, Relay checks the workflow and parsed submissions to avoid starting the same request twice. The chat links each started run
and shows no live state. A Separations tracker cross-check reads up to 200 rows from the current spreadsheet and starts up to 20
UCPath checks at a time. Relay compares EID, name and termination date locally. It lists differences and separately
lists rows missing from UCPath. The workbook stays read-only. The chat shows only that Relay works on the reply. Stop requests
cancellation for active checks, skips later checks and returns the results already available. The command effect hook
checks the exact assistant attribution. The launcher combines open proposal and run-watch attention counts.

An Emergency Contact worksheet check (`src/backend/assistant/worksheet-check.ts`) reads up to 200 rows and needs a mapped
Employee ID column. The operator selects cells, searches an open sheet or leaves the whole sheet displayed. The floating
Assistant button opens the Assistant over the open sheet with focus in the composer, which names those
rows and offers Remove. A later selection or search changes them. A new question uses the current
capture and needs one. An answer to a pending source question, including the two full answers Relay
suggests, uses the original capture. A repeat or short follow-up uses the current capture, or the
earlier one when there is none. A request gets a proposal for the captured rows only when every word is in
the vocabulary of `src/backend/assistant/worksheet-check-intent.ts` and it names no other sheet. A message
that names Emergency Contact documents with a check verb, or with a question about rows or people, gets a
notice when Relay does not understand it. Other messages go to the model, including
`Does <name> have ...`. A question that names both sources gets the source question.
The operator can instead ask `Check the <workbook> for ...` with a worksheet number and one filter. That
form never uses the open sheet, and a name that is not in the library gets a notice. Words for the rows
themselves, such as `the employees`, mean the captured rows, and the proposal shows which sheet that is.

No request starts a check. Relay replies locally with the number of people and rows, the worksheet, the workbook
and the evidence source. Only a plain `yes` starts it, and only while that proposal is the latest reply and
was visible at Send, as for typed proposals. A yes with other words shows the proposal again. A new request
replaces it. A yes sent with a different capture, or after the workbook changed, is refused. A yes sent
without a capture still counts, so changing screens does not cancel it. The pending check sits beside the
retained result in `src/backend/assistant/worksheet-check-plan.ts`. A yes with a file attached or left out
closes the proposal and marks it superseded. The pending check also ends when Relay restarts or the chat is
cleared. If the latest reply is a proposal and no check is pending, Relay answers a yes locally and asks for a new request.
Follow-ups and exports of a finished result start no lookups and need no yes.

When a confirmed check fails, the reply states how far the turn got: it did not start, it stopped before it finished,
or it stopped after Relay had requested lookups, some of which may have run. The turn records each stage as it is
reached. An uncertain delivery keeps its own text.

The filter reads `where <mapped header> is <value>`. Send binds the check to the library, sheet, version and row IDs
(`src/backend/assistant/worksheet-check-scope.ts`). If any of them changed, Relay refuses and checks nothing.
Relay asks which evidence to check when the request does not say: `filed by Relay` reads Relay's own filing records,
and `currently on file` or `in OnBase` starts OnBase Document Lookup runs. Relay checks each Employee ID once and keeps every
worksheet row that carries it. The reply counts employees with a document and lists the others by Employee ID and row as
missing, uncertain, failed or unchecked. Rows without a valid Employee ID are listed as skipped.
The operator can ask for one group again or export the result. Export saves one line per source row as a workbook in
Spreadsheets. The result, follow-up replies and exported rows identify the source worksheet and workbook.
The result stays in memory until Relay restarts or the chat is cleared.

- Relay's filing records (`src/backend/assistant/onbase-filing-evidence.ts`) cover retained OnBase runs across available
  dates. A normal-output confirmed Import publication must match the run, intent, attempt and selected PDF page.
  Observation-only, recovery-only and unresolved Imports are uncertain. Invalid evidence fails the check. Earlier or
  deleted runs may be unavailable. A missing verified upload does not show that OnBase lacks the document. This read starts no run.
- OnBase presence uses the shared `onbase-lookup` workflow. Relay starts it through `start_session` in Ask mode, which
  admits only transaction-free reads, in the same waves of 20 with the same Stop as the cross-check
  (`src/backend/assistant/check-batch.ts`). If a person already has an active lookup, admission can
  refuse the group. That group and later groups remain unchecked. A found document does not show
  that Relay filed it.

The model receives a fixed sentence in place of the operator's request, the workbook reference and the count summary. The check keeps worksheet
and workbook names, Employee IDs, row positions, cell values and filter matches out of model
requests and model text.

`scripts/build/generate-assistant-knowledge.ts` writes and verifies `src/backend/assistant/plugins/workflows/facts.json` against registered definitions admitted by the workflow source policy. The assistant composition checks that file against the definitions at startup.

Model choice is separate from command permission and the OCR model. Each turn uses the selected
person's saved model and effort and refuses with `ASSISTANT_MODEL_CHANGED` if either changes mid-turn. Subject actions,
freeform or protected changes, unsupported owners and remaining served actions require their current
operator interface until their canonical assistant binding is implemented.

### Run pause presentation

While a claimed run has a pending pause or stop, its queue row and its worker card serve
`interrupt: { action: "pause" | "stop", step: "cancel" | "finish-write" }`. `finish-write` means the
run holds an `attempting` write intent, so the save finishes before the run pauses or stops; the row
live message then reads "Finishing the save first", and a pending pause otherwise reads "Restarts
this step on Resume".

Queue footers expose Pause and Resume from served `pauseControl`, preserving their timing, attempt,
trace and other actions. While Pause is pending, an early Resume waits for confirmation and the
updated row. Relay discards the queued press if the dashboard becomes read-only, the command scope
changes or a date check hides the Queue. Press Resume again when the Queue is visible and the
button is enabled. The same rule applies to an early Pause.
A recorded pause uses the Queued style with a Paused label; requests
remain Pausing until recorded. Logs marks the corresponding timeline boundary. The queue toolbar
pauses every run in the application lifecycle snapshot, including runs outside the selected day.
The served pause record identifies its origin as `operator`, `shutdown`, or `sign-out`. Operator
and sign-out pauses remain held for Resume. Relay applies the normal Resume lifecycle operation to eligible
shutdown pauses after startup recovery. Pauses from older stores migrate as operator
pauses. Parked or unknown writes keep their existing resolution flow.
A Resume or Retry shows the queued-run worker warning instead of the confirmed toast when that
result carries worker startup. While a workflow has unpaused queued runs and every one of its workers has stopped, a sticky warning names how the
worker stopped and points to Retry in Sessions. A forced Windows stop reads “was forced to stop” even when the process returned zero.
It takes precedence over ordinary stops in the same workflow. A setup refusal appears separately.
When served membership shows the workflow has no
worker and a run other than a preview waits, the warning says so and points to Add workers in Sessions.
This notice is how a Start learns its worker failed to start, since Start replies before startup; while
that startup is still pending the worker card reads Starting and no notice shows. Queue rows serve `cancelledBy` for a cancelled run:
the Cancelled pill credits the operator only for their own cancel and otherwise shows Relay's reason
(the profile logged out, a never-claimed run from a previous day was cancelled at startup, or a
member's sign-in failed and no worker was left). Command-Q opens
“Quit Relay?” with Keep working and confirmation, without a run list. Only the latest save check in the
current workspace can enable Quit. Press Command-Q again to retry a failed check. Reopening the dialog,
dismissing it or leaving the workspace cancels any pending check. If a save record is damaged,
the dialog names the run, says that Relay cannot open the workspace again until the record is repaired, and
offers Keep working and Quit anyway. Both warning sentences describe Quit anyway for assistive technology.
Keep working has the focus, and Escape keeps Relay open. The app window
asks the same when the operator closes it. Quit anyway stops Relay without a clean close. In the app window the
next Quit exits. A pending quit shows a
banner until the runtime settles; no submit is interrupted. Unavailable authority disables controls,
and unknown closure never becomes a completed pause or clean shutdown. Exact command recovery keeps
the original targets and request identity. Interrupted runs open Rerun with unfinished steps selected.

### UCPath found transactions presentation

Logs shows one question for an unclear termination save. The UCPath table sits above the
answers and shows the transaction, person, employee ID, action, effective date, submission
time, match and list quality. Only an exact match with verified detail from an authoritative
list can fill the saved answer. A new check clears typed and picked numbers. A pick also
clears when the match loses eligibility. A changed check or picked row cancels an open
confirmation. Typed numbers survive refusal and changes to the available answers for the
same save, attempt and check. Use T followed by at least six digits. The button
reads Saved as followed by the number, or Saved when the full number fits only in the field.
The answered card includes the number from the recorded answer when available.
Choosing or typing a number supplies no proof. The same check and confirmation apply.
A cancelled run with several unclear saves offers no answer.

The served parked-termination section supplies the held check's retained registered-task findings
through the canonical run-detail client. Logs attaches the existing table to that exact parked
step. Missing reads remain unavailable, capped scans remain partial, and pending selector
provenance keeps resolution authority false. Check again uses the confirmed idle-worker held
check with its exact worker and write target; unavailable workers cannot run that check. A typed
transaction number uses the existing exact-ID recheck and supplies only a read request. Retained
evidence must match the original occurrence, descriptor, task implementation and closed recovery
activity. When only the implementation changed, the table is unavailable and Mark as failed
remains available. Neither table resolution can grant authority while selectors remain unverified.

### Full dry-run preview presentation

Full-preview accounting counts exercised applicable steps, including submit rehearsals where no click occurs.
The result card shows verified-person, checked-field, and sample-transaction facts; only Not clicked, Unavailable,
and Skipped exceptions carry chips. Preview values carry a Sample tag with a Dry-run sample accessible name; they confer no real-run authority. Executor and served projection wiring are separate.

### Required capture presentation

Run and Rerun have no capture-off choice. Options show a locked “Always on” Screenshots row; browser
summary facts say “screenshots required.” The shared capture notice distinguishes a pre-submit
capture failure (no click) from post-submit missing evidence with either independently proved or
unknown write outcome. Submit captures use equal cards with captions below the image. Served task
captures retain their verified node, attempt, browser session and boundary, and each shows as its own
screenshot row. Capture log identities remain on the rendered figures. Structured capture-failure
notes distinguish no click before submit, an unknown outcome after submit, and an independently
proved outcome. The served dry-run result supplies exercise counts, Not clicked stages and tagged
sample facts at the end of Logs. Missing preview authority remains explicitly unavailable. The
`required-captures` fixture remains synthetic; static UI checks do not establish live acceptance.

### Fixed app-data and maintenance presentation

Paths shows runtime state and evidence roots read-only. Copy buttons copy the displayed paths.
Folders groups the document, download, and report pickers. Backup and Restore controls and the
backup picker are absent. The `fixed-backup` fixture demonstrates fixed paths, folder read failures,
clipboard failures, and ordinary folder controls without file effects.

### Workspace startup and Duo

A clean installation opens the workspace directly. University credentials and Duo status live in
**Settings → Account**. Old setup links open the current workspace when the server confirms access.
Startup failures show the reason, including the run whose save record is damaged. For that
run they also say that the data is kept, that reopening does not help and that support must repair the
record. A failed read offers **Reload**. Runtime start failure, incomplete
closure, refused erasure and incomplete startup conversion require quitting Relay completely and
reopening. If Relay reports multiple local workspace records, the operator can ask support to check
which one to open.

Interrupted legacy setup is handled by [startup recovery](frontend-backend-integration.md#workspace-startup-and-legacy-setup-recovery). A cancelled run’s parked save stays answerable in Logs.
In Account, **Set up Duo** requires a confirmed protected read of both UCSD fields. The installed
provider cannot verify the UCSD identity for first-key registration, so Relay refuses enrollment.
The operator can save and check the UCSD fields, cancel setup, and check Duo status in Account.
Workflows that require a ready Duo key remain blocked until a ready key is available.

After verified completion or cancellation, focus returns to the Duo row if the initiating Account
view still owns the return and focus is free or on the Settings frame. A workflow link reveals
Account before targeting the Duo row and showing the return to the run.

If **Set up Duo** finds a first-key draft from an earlier session or a different protected Settings
revision, the **Interrupted Duo setup** screen focuses its heading and offers **Cancel setup**.
If cancellation cannot be verified, the recovery notice receives focus and directs the operator
to reload and check Account.

The Duo footer shows live setup-window status immediately above its actions. Show window
focuses the existing owned normal Chromium window. Closed or failed status offers Reopen, including after the
key is confirmed. Reopen stops only the browser Relay started, proves exit and native
profile release, then opens one fresh normal window without retrying enrollment or changing Unknown
readiness. A verified reopen returns focus to **Open Duo** if focus remains with the initiating
control. Stop or file-proof failure stays specific and leaves **Reopen** offered. **Open Duo**
distinguishes a refusal from a result Relay could not confirm. The compact normal Chromium window keeps native
tab/address chrome visible and contains exactly the owned setup and portal tabs, with no extra window;
its method cards keep icon, title, one-line subtitle and status chip, without progress tracks.
Unknown enrollment is labelled Unknown, not failed or completed. Method chips stay on one line.
The Duo footer confirms Cancel setup before closing the saved draft. Lost cancellation responses prevent another attempt for that
draft.

## Process EID roster input

The private Process EID candidate uses the mapped onboarding tracker. Choose a saved spreadsheet
and one or more worksheets. Lived name, Transaction number and Employee ID are required. Legal name
is optional. Relay supplies `roster` without typed input. Removing the workbook blocks Next.
Review lists the workbook and worksheets. Rerun shows the saved selection read-only.
