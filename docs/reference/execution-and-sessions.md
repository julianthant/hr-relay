# Execution and sessions

This reference owns worker claims, pools, browser ownership, authentication, Duo leases, and teardown.
Related contracts own [run transitions](workflow-model.md), [task declarations](task-contract.md),
[write recovery](write-safety.md) including a cancelled run’s later answer, [configuration](clock-config-secrets.md), and
[dashboard presentation](dashboard-surfaces.md) including a cancelled save question in Logs.

CRM document reads compare the reopened record ID, displayed Employee ID and both email fields
with the selected record before opening the viewer. The same browser owner retains request
blocks until identity checks succeed and keeps them installed when cleanup fails. Its document
task refuses the batch on a missing or failed document.

## 0. Execution model

`src/backend/runtime/workers/worker-loop.ts` awaits one run per workflow-scoped worker through `worker-turn.ts`.
Separate workers provide parallelism. The profile runtime owns Chromium, and each worker holds a scoped attachment for the system it uses.

Delegated dry-run preparation uses the same admission, worker release, child claims and parent
reclaim as ordinary delegation. A read-only child returns ordinary observations. A preview child
settles with its authenticated preview result and joins into a parent preview, without furnishing
ordinary workflow output or write authority. [Workflow model](workflow-model.md#21-preview-terminal-result)
owns preview eligibility, accounting and receipts.

## 1. Runtime identities

| Unit | Identity and owner |
| --- | --- |
| Run | `RunRecord.envelope.runId`; `src/backend/runs/lifecycle/run-record-service.ts` owns lifecycle mutation. |
| Worker slot | `WorkerSlotRecord` in `src/models/run/worker-slot.ts`; `worker_slots` stores its workflow, global `ordinal`, `poolIndex`, and `membershipRevision`. |
| Worker lifetime | `WorkerMemberView` in `src/backend/runtime/workers/worker-pool.ts` tracks the supervised child’s lifetime ID, version, process, directive, and observed exit. |
| Browser session | A resource's `sessionId`; `WorkerSessionManager` owns the context-backed driver, and `browser_sessions` stores observed identity and health. |
| Workflow browser profile | `<browserProfileRoot>/workflow-host` is shared. `<browserProfileRoot>/workflow-host-ucpath` serves a second concurrent UCPath session. Both roots are registered under the active profile. The dashboard owns the Chromium processes and workers lease tabs. |
| Driver lease | Callback access through `WorkerSessionManager.withDriver` or the write sequencer's `withTransactionDriver`. |
| Workflow batch | `RunSessionRecord.sessionId` in `src/models/run/session.ts`; `run_batches` stores the grouping, and member run rows carry `batch_id`. |
| Duo lease | One credential-keyed row in `auth_leases`, exposed through `authority.duoCeremonyLeases`. |

A slot's worker id is `${workflow}-worker-${ordinal}`. The ordinal is globally allocated and
retained. `poolIndex` is a separate positive workflow member position. Neither a caller nor
a projection derives the worker id from the pool index.

## 2. Declared session needs

`SessionNeedSchema` in `src/models/sessions/session.ts` declares `system`, `access` as `read` or
`transaction`, and `session` as `reuse-worker` or `fresh`. The optional `exclusive` and
`acceptDownloads` properties admit only `true`. Compilation and task registration validate the
need before execution.

`src/workflow-kit/session.ts` owns the session provider contract. `defineWorkerSessionProvider`
authenticates the worker-owned handle; it does not launch a browser. `defineSessionProvider`
requires `exclusive:true` for OnBase and refuses it for other systems.

`reuse-worker` opens lazily or reuses a compatible resource. `fresh` proves closure before replacement.
Only authored needs create boundaries. `browser-session:close` and `browser-session:start` report
boundaries; `browser-session:reset` leaves the browser span open.

`BROWSER_SYSTEM_BINDINGS` in `src/backend/runtime/browser/system-bindings.ts` binds `ucpath`,
`crm`, `i9`, `onbase`, `kuali`, `new-kronos`, and `servicenow` to drivers, login recipes, and authenticated-application verifiers.
The factory refuses an absent binding before browser launch. OnBase additionally acquires the
durable identity-session lease for its configured application directory and normalized account.
The identity is stored as a hash. A held lease has no expiry or worker-death takeover; waiters are
bounded and cancellation-aware. Exact generation/session release follows proved page/context
closure. Uncertain launch or closure retains the lease, and worker close proof requires its release.

Duo sign-up owns one compact normal Chromium window with native tab/address chrome,
exactly its setup and portal tabs, and its genuine child-process stop capability.
Window creation/removal is projected separately from process and file closure. Explicit Reopen
serializes by draft and window generation, positively stops the owned process, settles callbacks,
and performs native profile exclusion/removal before launching again. The browser-root owner
may recover only its exact retained signup closure failures inside that proof; new or unrelated
source failures stay fenced, and expired callbacks cannot remove files. Cancel writes its durable
abort intent only after the reversible closure phase succeeds. Confirmed methods and UNKNOWN
attempts survive window recovery without an automatic enrollment retry.

### 2.1 Gates and parks

`src/backend/runtime/execution/run-execution-walk.ts` closes sessions through `closeAll("parked")` before parking at a gate. `run-walk-child.ts` closes sessions before delegation.

`WorkerSessionManager.closeAll` in `src/backend/runtime/workers/worker-sessions.ts` rejects new
leases while closing. It waits behind each system's pending callbacks and attempts every owned
system's close. A concurrent `closeAll` throws. Failed closure retains ownership and poison state,
and the aggregate failure names the systems that could not close.

## 3. Worker loop and lease lifecycle

`composeWorkerRuntime` in `src/backend/app/composition/worker-compose.ts` admits the worker slot, binds its process custody,
serves a cancelled run’s save read, then runs `runWorkerLoop`. The dashboard launches
`worker <workflow-id> --pool-index <positive-int>` over parent IPC. A standalone
command without launch IPC refuses before claiming a run. `--drain` exits
at the first idle claim result. Launches also carry `--worker-id`, `--ordinal`,
`--launch-command-id`, `--profile-id`, and `--session-generation`.
`parseWorkerArgumentSyntax` in `src/backend/app/composition/worker-startup.ts` validates the launch fields.

The worker qualifies its workflow and delegation graph from descriptors at startup. Candidate
preparation loads the selected workflow’s task stores before the synchronous claim transaction.
Browser preparation and execution share that registry. OCR loads when an extraction task invokes
its provider, and Excel retention loads when a pending workbook projection is applied.

The loop handles browser controls, then reads the durable `run`, `pause`, or `stop` directive
between runs. Pause claims nothing and keeps the process alive. Stop ends the loop after the
current run settles. An unreadable or malformed directive fails the loop. Worker Pause also pauses
the worker's claimed run, so its current step is cancelled (section 11.2).

SIGINT, SIGTERM, or an injected stop aborts the active run. The executor abandons interrupted
ownership rather than inventing a terminal result. The controller recovers that claim on child exit or the next startup.

One heartbeat renews the exact worker and `claimGeneration`. Lost renewal aborts execution.
`RunRecordService` re-reads authority versions before lifecycle mutation. Native execution checks
the current owner and a delegated run’s admitted worker home. Pause and cancellation reach the
current step through the work signal. Graceful process stop lets the current item settle.

Parallel child-run leaves enter through one canonical admission transaction. Every declared fan-out
is durable before the parent releases its execution claim once; the worker retains its home slot.
The running transition binds the owner; per-leaf admissions bind branch invocations and scope
evidence, and authenticated continuation receipts bind reused leaves. Each branch retains its manifest, retry history and terminal evidence. The
executor authenticates the complete release proof after the await. Missing branches, changed
bindings or an unproved release fail before parent continuation; UNKNOWN writes never redispatch.

A released delegation wait retains its run, attempt, queue position and enqueue time.
A read-only parent refresh retains those identities too. Its waiting phase cannot claim a worker;
settlement of the accepted retry cohort records one native wakeup. Retry/Recover audits include
actual synchronous parent version changes, while a later wakeup retains its own journal identity. Dashboard
reads authenticate the release and derive `running` at its owning step, or `blocked` when an awaited
descendant holds a `block-parent` edge. Approval stays on the run that owns the gate. Child changes
refresh every waiting ancestor. A manual retry pauses its parent through the existing pause control;
Resume binds its native command identity to the exact completed retry receipts before another claim.
For a factory-proved aggregate whose own graph is read-only, member Retry preserves the parent envelope
through manual Resume, including an existing continuation or its absence. Readiness authenticates
the latest applied native Resume independently of continuation issuance. The aggregate plan reuses
the unchanged children and joins current replacement outcomes at the current claim generation.
Always-rerun upstream prerequisites are read fresh; their exact output schema and payload must match
this parent's retained delegation scope before checkpoint publication or member admission. A changed
prerequisite produces a typed continuation refusal. Freshness policy remains unchanged. Derived
read-accounting consumers execute fresh. Before a member Retry owns an approved-record checkpoint,
a retained approved record is reobserved only after native factory, replacement-lineage and unwritten
proof; its schema and payload must match the retained continuation before publication. An unreferenced
missing step executes fresh, while same-run Resume with its own checkpoint keeps ordinary continuation
and write-proof validation. Old accounting checkpoints remain historical evidence;
they cannot satisfy a later superseding outcome. Checkpoint
and terminal publication recheck the same claim, Resume and member digests in their authority transaction.
Accounting capture checks a requested pause under the same native authority transaction. A Retry
at native success or failure admission acknowledges only its authenticated manual hold after refused
settlement unwinds, including failure settlement reached from a continuation refusal. Delegated Retry uses
the same checkpoint, transaction and uncertain-write validation as checkpoint recovery.

Fan-out revisions retain an unbroken native predecessor chain. A consumed result cites an exact
settlement, while current joins use the current member set. Cancellation and worker admission keep
custody of retained physical children. A read reused by a new review keeps its original observation
time; rebuilding the review cannot make an expired lookup fresh.

Queue parentage derives from authenticated native manifests and their complete retry histories.
Read-only snapshots share authenticated groups only for identical canonical manifest content and
return isolated copies. Wait results share the same synchronous snapshot lifetime. Neither cache
survives snapshot exit, an await or a mutation; scope-path-sensitive replay authentication stays direct.
Queue reads batch sibling parentage and reuse run, title and receipt joins within that read. Member
previews slice before joining authority. Calendar population uses indexed parent batches and day
aggregates rather than materializing every run summary.
Timeline ingestion folds each native page before publishing its affected rows. Publication reads
share one synchronous authority snapshot; subscribers run after that snapshot closes. Log entries
retain their individual ingestion cursors and order within the page.
Multi-event pages and multiple row patches publish one replacement snapshot so cursor jumps do
not force a reconnect or discard another row's patch.

The worker defaults its claim heartbeat to `WORKER_HEARTBEAT_INTERVAL_MS = 5_000`. Recovery
follows observed child exit or controller admission with the exclusive listener.

An uncertain browser launch throws `WorkerLaunchUncertainError` with a strict report containing
`state: "launch-uncertain"`, `custody: "held"`, worker and workflow identity. It retains root and
source custody.

### 3.0 Startup claim recovery

The controller holds the exclusive runtime lifetime listener before selecting a profile. Workers
hold duplicated handles until exit. `src/backend/runs/lifecycle/startup-crash-recovery.ts` owns startup reconciliation and closes an interrupted cancelled-save answer.
The separate path for one exited worker uses the same recovery.

The `recover-crash` lifecycle operation checks run version, worker and claim generation under
controller custody. When a worker exits during a submission, Relay parks the run, intent and
attempt together with `RUN_CRASH_WRITE_UNRESOLVED`. Logs asks what happened to the save.
Even when startup accepts the inspection receipt for an identical database, a parked run with an
`attempting` intent requires recovery. Relay checks the audited claim, validation and running
transitions, including any initial step without a node. The same worker can repeat the claimed
state before validation. The worker and claim generation must match the latest acquisition.
For a root run, the claim must name its workflow. For a child, Relay verifies the root and each
delegation link and checks that the claim names the root workflow.
The last running node must match the save attempt’s prepare path. During that visit to the node,
the worker must have had a chance to save with neither Pause nor Stop pending. A later interrupt
does not erase that evidence. Each version through the latest result needs one audited change.
A repeated Pause while a request is pending keeps the same version. Withdrawing the request
advances it. Relay checks the crash command and park time and permits only
renames after the park.

If the database passes admission but this proof fails, Relay leaves the records unchanged, warns
once with a link to the run and continues recovering other runs and leases. Damage such as an attempt
creation time that disagrees with the stored record can stop admission before recovery runs.
A matching parked intent needs no repair. Neither recovery path submits again.

A run interrupted while
Relay worked on an answer to a waiting save, before a new save started, surfaces as parked with
`RUN_CRASH_BEFORE_SAVE`. Startup refuses a claimed run that holds more than one save neither committed nor
observed present. Other interrupted runs record a structured crash failure, or settle an admitted
cancellation when write state permits it.

Startup returns a stopped queued save to waiting for an answer when its intent, attempt and
command journals prove that the run queued an answer and has not claimed it. A run cancelled directly while waiting for an answer stays
cancelled. Its parked save remains answerable in Logs. An unproved queued answer or a stopped
recheck without matching evidence raises `RUN_STOPPED_WRITE_RECOVERY_UNPROVED`
with a link to the affected run.

Startup also releases held session leases and cancels pristine, unpaused, never-claimed queued
runs from earlier local calendar days. This cancellation records `RUN_STALE_QUEUE_CANCELLED`.
Recovery mutations and their notification writes use the same authority transaction. Failure
refuses recovery through `STARTUP_CRASH_RECOVERY_REFUSED` or the underlying source closure error.

After recovery, the selected profile resumes eligible runs paused by shutdown through
the normal Resume lifecycle operation. Operator pauses, sign-out pauses and runs awaiting an operator-authorized
delegation Resume stay paused. A run with a parked write resumes here only with a verified
[Mark as failed, Saved or Not saved answer](write-safety.md#41-parked-write-resolution). A cancelled run keeps its parked save answerable in Logs.
Parked writes and unfinished submission attempts retain their intents and evidence. A resumed dry run keeps its dry-run setting.
A run with a Saved or Not saved answer stays paused if its run revision proof is incomplete.
Startup can still resume other eligible runs. Claim recovery recognizes the recorded startup Resume
after a verified Saved or Not saved answer.
An already resumed run stays queued if Relay starts again before a worker claims it.
That run skips the automatic Resume check, as does a run resumed manually.

A pending save check stays paused across startup. Queue offers Resume only when the original
attempt, answer and every later run revision are proved. A rename or priority change needs
both the operator audit and its lifecycle transition. On a queued run, Pause and Resume
alternate with matching version fences and continuation evidence. Closing again while paused records
a Pause acknowledgment at the same version. Queue and Resume require its command and
audit to match the unchanged result and a unique advancing command. A gap leaves the check on hold. Relay
refuses new operator pauses, renames and priority changes while the check waits.

### 3.1 Dispatch and fairness

`AuthorityDatabase.#claimNextRun` in `src/backend/storage/sqlite/authority-database.ts` selects
only queued runs in the worker's workflow. It orders them by interactive priority, then
`created_at`, then `id`, and excludes future `not_before` values. The canonical claim path also
excludes unsatisfied delegation dependencies and validates runtime settings inside the transaction.

A second active run for the same worker is refused as `worker-busy` through canonical authority;
the lower-level repository arm throws. The loop awaits the claimed run before polling again.

`src/backend/runtime/policies/idle-claim.ts` bounds idle waits by the current idle cadence and the
next eligibility instant. Retry backoff uses `not_before`; a worker does not retain an active run
while waiting for its retry time.

After the dashboard commits a new run, it sends one work-available IPC hint to the workflow's live,
unpaused pool members. The hint interrupts an idle wait and the worker repeats its ordinary claim.
The configured idle repoll still checks for work if a hint is lost. Preflight refusal backoff and
active-run control polling keep their own cadence.

## 4. Browser ownership and reuse

Manual workbook Sync uses `runtime/browser/command-browser.ts` with a genuine profile-bound command
capability and the fixed `<browserProfileRoot>/commands/sharepoint` slot. Its owner is a command UUID
and request digest, never a worker or onboarding identity. The one browser-root registry records its
launch and native closure, and ordinary/stopped profile inventories retain its exact membership.
`src/backend/profiles/profile-runtime.ts` tracks command activity alongside worker activity so
logout and shutdown can cancel and drain both before releasing storage. A command retains activity through import and final CAS,
even after its browser has closed. Unproved native or authentication closure retains the actual
owners and blocks reuse and clean profile closure. Command and worker Duo ceremonies share the
same credential-keyed durable lease; a command holder has a command UUID and no worker FK.

The dashboard also owns one in-memory login mutex per profile runtime. Workflow workers request
their turn through the shared browser host after opening the tab and hold it through application
proof or until they yield it for [Duo refusal recovery](#105-one-fresh-profile-recovery).
Manual SharePoint Sync takes a turn for sign-in and releases
it after proof, before workbook retrieval. A proven warm Sync skips the mutex. If a worker exits
while signing in, the next login waits for that worker's tab closure proof.

`WorkerSessionManager.withDriver` serializes callback leases per worker and system. Acquisition
requires a bound run fingerprint and refuses during teardown.

`withBoundRunConfigFingerprint` binds the claimed envelope around execution and releases it in
`finally`. `createRunResourcesFactory` in `src/backend/app/composition/worker/run-resources.ts`
loads and verifies the retained settings snapshot, then supplies the session factory, Duo gate,
task deadline, acquisition deadline, and browser default for that run. It refuses retired `test`
instances. A newer current Settings snapshot does not replace the run's retained input.

`createBrowserProfileAuthority` in the run resource factory admits the slot and exact profile.
A prior browser observation must prove closure. An unrecorded existing directory refuses.
Changed instance or `signInFingerprint` requires profile reset and a new `profileRevision`.
`browserSignInFingerprint` binds system URLs, protected credential value ids, and Duo identity.
An ordinary config or presentation change keeps the admitted profile path.

In-memory reuse requires the same system, instance, `configFingerprint`, and browser mode.
Identity drift closes before replacement. Reuse also checks download acceptance and exclusivity;
incompatible launch properties refuse. Browser presentation is the envelope's `headed` or
`headless` value, or the retained configuration default when the envelope omits it.

Each browser open validates its exact retained configuration fingerprint and admitted system/instance.
`RuntimePreflight.prepareSession` freshly executes the selected system's endpoint and credential checks
plus `browser.assets` under their registered deadlines, then revalidates retained configuration and
protected-settings revision before launch. Missing, duplicate, unhealthy or failed detectors refuse the
open. A protected-settings change during preparation refuses as stale. These session checks do not run
the whole-authority storage doctor while the active run is writing checkpoints or timeline events.
Full workflow preflight remains required at start and worker claim; explicit storage doctor retains
its fail-loud mixed-authority-snapshot check.
Claim admission refuses with `PREFLIGHT_BLOCKED`, `PREFLIGHT_OBSERVATION_CHANGED`, or
`PREFLIGHT_TIMEOUT` before claiming the queued run. A timeout uses the registered check name as its
summary. A claim preparation refused as `PREFLIGHT_BLOCKED` with reason `unavailable` also logs one
worker debug event whose code is the underlying cause's error code, without its message or stack.
Protected settings, worker Duo and ChatGPT account reads wait up to about 400 ms per read for
a busy credential store. Two reads can wait about 800 ms in total if each encounters brief
contention. Persistent contention stops the step at the first busy read. Each attempt authenticates
the current files, so an atomic Settings save can settle during the wait. Missing or damaged
records fail immediately. Duo signing waits only for the initial credential read, before taking
the writer lock. Counter reservation, signing and writes never repeat.

Every command except Apply protected settings checks whether its ID belongs to a protected
settings change inside the SQLite transaction. This includes Cancel, Pause, Retry, Delete,
ordinary settings changes, intake, failure resolution and each bulk child ID. Each lookup has
its own wait. The credential writer needs no database access to release its lock, so the wait
cannot deadlock with the transaction. Persistent contention raises `CREDENTIAL_BUSY` on protected
reads, which preflight reports as `unavailable`.

The selected run's Logs
name the timeout and point to Settings › Preflight while the run is still queued. Consecutive identical refusals from one worker share one run note. Standing
workers defer boot readiness to the selected claim and retry refusals with
exponential backoff from the configured idle cadence, capped at one minute. Readiness gates browser
preparation and every claim. Drain workers exit with `stopped: preflight-refused` and retain the exact
refusal in their report, including refusals during boot preflight.
Other detector failures and unproved resource closure retain their failure behavior.
The doctor preserves every consistency comparison. SQLite read locks and forward-generation
changes between initial, corpus, run and final snapshots throw `StorageDoctorObservationChangedError`;
`authority.health` maps only that class to the observation-change refusal. Fingerprint drift without
a generation advance, backwards generations and other unavailable-source transitions remain ordinary
detector failures.
Each readiness check for an open store prepares a fresh, private image. A worker thread validates the
image and reconciles span evidence. When the image sits at the change-log position the owning
connection has just admitted, under the same schema cookie, the worker skips the row-schema and
search-coverage scans and still runs every other check. Any other image gets the full scan.
The private image and guarded preserved-image copies run in child processes while the backend awaits
their completion. Cancellation kills the private-image child and removes its directory.
The preflight caller checks source custody, credential presence and the upgrade journal before
accepting the worker's result.

A successful callback resets to neutral entry and proves authentication again. Failure or
cancellation poison-closes the resource. Failed closure retains poison and refuses reuse;
`AggregateError` preserves both operation and cleanup failures.
Browser observations distinguish `starting` login from authenticated, leased unknown, failed and
proved closed states. The dashboard keeps closed system history separate from live browser identities.

`withTransactionDriver` gives the transaction a lease signal that follows the run's abort until
the sequencer's one-way `retainAfterFence()`. Before the fence, abort races the callback normally.
After the fence the lease stops following the run: only task deadlines bound the commit,
verification and settlement, and the callback keeps its resource until actual settlement. The run
then meets its abort at the next boundary, including after its last node. A callback that never
settles leaves the session and `attempting` write process-owned until process loss permits write
recovery.

### 4.1 Authentication proof

`src/backend/systems/browser-shared/authenticated-application.ts` owns
`defineVerifiedLoginRecipe` and `assertAuthenticatedApplication`. Every recipe probes before and
after navigation. A proven warm session returns `already-authenticated`; otherwise the recipe
runs its ceremony and verifies inside the Duo lease before returning `logged-in`.

| System recipe | Positive evidence |
| --- | --- |
| `src/backend/systems/ucpath/session.ts` | Non-empty PeopleSoft `PS_TOKEN` cookie on the expected domain. `PS_TOKENEXPIRE` is insufficient. |
| `src/backend/systems/crm/session.ts` | Non-empty Salesforce `sid` session cookie. |
| `src/backend/systems/new-kronos/session.ts` | Non-empty WFD `kronosAuthToken` cookie, polled up to 80 times at 250 ms intervals after landing. |
| `src/backend/systems/kuali/session.ts` | Rendered Kuali Build application chrome. The recipe has no verified authentication-only cookie and records that weaker marker. |
| `src/backend/systems/i9/login.ts` | Exact I-9 Complete application origin, visible Search Options control, and absent TritON form. UCOP launch and campus selection join the shared backend Fast Duo ceremony. Training dismissal must complete before application proof. No authentication-only cookie is claimed. |
| `src/backend/systems/onbase/login.ts` | Exact OnBase application route and one visible Main Menu, with the TritON form absent. |

`verifyUcsdAuthenticatedApplication` in
`src/backend/systems/browser-shared/ucsd-sso.ts` combines the positive observation with absence
of the TritON form and any declared system sign-in controls. The factory's neutral reset uses the
same verifier. There is one definition of authentication for login and reuse.

### 4.2 Duo refusal and extension credentials

`waitForAuthenticatedLanding` in `src/backend/systems/browser-shared/ucsd-sso.ts` races landing
against Duo's rendered terminal refusal. The runtime does not click Try again or wait for the
acquisition envelope to expire before reporting that outcome. With Fast Duo, the
canceled-or-timed-out screen throws `DuoTerminalRefusalError`, which starts the
[fresh-profile recovery](#105-one-fresh-profile-recovery). With `features.duoWebAuthn` off, the
same screen fails the login with `DUO_TERMINAL_REFUSAL` and no recovery, because no browser
credential is involved. `duo-landing-screens.ts` owns that choice. It also clicks
"Yes, this is my device" when Duo asks after an approval whether to trust the browser.
With `features.duoWebAuthn` off, Duo's prompt opens on the enrolled device factor, such as a
security key, and sends no push. When that screen shows and no push is pending, the module presses
Escape and chooses Other options, then Duo Push, once, so the operator can approve on the phone.
With Fast Duo it leaves the method alone.
When the landing stalls on a Duo page, the stall error carries a `DuoLandingScreen` cause. Its first line names the
screen (`device trust`, `push sent`, `security-key prompt`, `method list` or `unrecognized`). The next
lines are the first 12 distinct visible text lines of the page body with every digit masked, or
`body: blank` when the body shows no text, followed by `frames: <n>` when the page holds child
frames. It reaches the failure's
authority-only debug causes, so a later stall shows which Duo screen was left open. The screen read
shares the diagnosis deadline; when it fails, the diagnosis and its cause stay as they were.

The Emergency Contact member registration opts in to Duo load diagnostics through worker
composition. During its UCPath sign-in, `browser-diagnostics.ts` observes the page from before
navigation through the end of authentication. On `DUO_PROMPT_STALLED`, the authority-only
failure causes include the first failed script, fetch or XHR initiated by the top-level Duo frame.
The summary records its HTTP status or transport failure and whether the page reported a script
error while on Duo. It reports an unavailable observer separately from a completed observation
with no resource failure. The summary contains only those categories and leaves the landing
failure and screen capture in the original error chain.

The operator sentence is the catalog text for `DUO_TERMINAL_REFUSAL`. A nonadvancing WebAuthn
count is a cloned-key signal. Check the backend's durable reservation lineage before changing
`timeouts.duoApprovalSeconds` or `timeouts.sessionAcquireMs`.

The WebAuthn counter belongs to the credential across sessions. `duo-credential-store.ts`
reserves `max(highWater + 1, nowSec)` in its existing encrypted native publication transaction.
`duo-signing.ts` then produces the Node ECDSA assertion. Failed signing, unknown publication and
crashes never refund a request ID or count. Signup uses the exact draft scope; ready workflow
sessions use genuine machine/profile admissions. Fast Duo uses the backend signer for both paths.

`fast-duo-extension.ts` stages an allowlisted runtime under the owned browser profile.
Signup uses `relay-manifest.json`; workflow sessions use `workflow-manifest.json` and the
credential-free workflow broker. The workflow extension has no storage permission, credential
installation or local signing service. Native extension sender, Duo origin, tab/frame/document
lifecycle and observed account are checked before and after signing and before reply. Public
credential selection stays in the backend. Only an explicit valid no-software-match response
hands off to native authentication; failures, cancellation and late replies reject.

`defineVerifiedLoginRecipe` remains the only ceremony-gate caller. Its existing lease callback
binds the actual token to the factory's signing scope. The broker may install and wait before a
ceremony, but signing and reply require that current unretired token, matching worker/system and
credential identity, unexpired TTL and current profile/worker ownership. Stop drains pending broker
work before closing its native context, within one shared proof deadline. Native closure is attempted
even if broker stop fails; either failure retains the profile reservation.
Explicitly disabled `features.duoWebAuthn` launches Chromium with extensions disabled.

### 4.3 Acquisition deadline

`WorkerSessionManager.#acquireBounded` arms `timeouts.sessionAcquireMs` on the monotonic scheduler
and links a separate acquisition signal to the run signal. The default is 60,000 ms. The bound
covers session acquisition and authentication, including waits for the parent login mutex and
Duo lease.
It is separate from `timeouts.taskMs`, whose default is 180,000 ms.

Expiry fails acquisition without ordinary retry. Late resources poison-close; failed cleanup
retains poison and emits the abandoned-acquisition warning.

## 5. Deadlines and condition waits

Browser drivers wait for observable readiness, with bounded quiet windows where application
refreshes need them. `tests/architecture/tooling/helpers/ratchet-arms.ts` prohibits `waitForTimeout` in
system source. Polling cadences for claims, leases, and authentication are bounded checks of a
condition, not evidence that an operation succeeded.

### 5.5 Task deadline

The [timeout scheduler](../../src/backend/runtime/scheduling/timeout-deadline-scheduler.ts) rounds
a positive remaining delay up to the next whole millisecond. For waits longer than Node's
2,147,483,647 ms timer limit, it checks the original monotonic deadline after each full interval
and schedules only the time left. Cancellation clears the active timer. The scheduler rejects
nonfinite delays and runs overdue deadlines asynchronously.

`src/backend/runtime/execution/run-executor.ts` validates the injected `taskDeadlineMs` before
execution. `src/backend/runtime/execution/run-execution-task.ts` races task invocations against the
monotonic scheduler. `src/backend/runtime/writes/write-sequencer.ts` owns the corresponding transaction invocation deadline
and exports the cancelled-save proof services. Both propagate cancellation and preserve
failure evidence. The transaction resource remains owned after the fence until its callback
settles, even when the task deadline has expired.

## 6. Failure isolation and teardown

### 6.1 Page and subject isolation

`src/backend/runtime/writes/write-sequencer.ts` freshly observes the staged subject before a write fence
and requires an exact normalized match. Mismatch or unknown prevents commit. This
transaction check is separate from authentication and browser reuse. The cancelled-save read uses the recovery owner’s driver.

### 6.2 Observed closure

The dashboard starts bundled Chromium on demand in a persistent workflow profile. A worker attaches
over its parent IPC channel and receives CDP access to its system's tab. Before a tab opens or the
workflow profile is discarded, the dashboard checks that the worker is running and holds a claimed
run or a browser control the dashboard sent it and still awaits. The workflow, with its delegated
children, must open the system. Chromium launches with the settings the claimed run retained; a
control uses the active settings. After waiting for a busy tab the dashboard checks the same claim
again and refuses the tab when it changed. A request whose launch settings, profile-wide sign-in
(credentials and Duo identity, checked before any tab of any system) or `browserSignInFingerprint`
differ retires the running Chromium: it opens no new tab, other workers keep theirs, and it stops once
they detach. The next launch then deletes a profile whose stored sign-in changed. With
`features.duoWebAuthn=false` the host loads no extension and starts no broker, so the manual Duo
prompt runs in the tab. While the shared UCPath tab is busy, a second UCPath attachment can start
another Chromium with its own profile and sign-in. Each profile serves one UCPath attachment.
The second profile is available when `concurrency.defaultWorkers` allows at least two workers, and
its browser closes five minutes after its last attachment releases. Other systems use tabs in the
shared browser. A waiting open reports itself every five seconds, or
every half of its acquisition budget when that is shorter, and the worker extends its acquisition
deadline each time. A worker never waits on a tab it holds
itself; that request is refused. A failed tab open retires the Chromium instead of closing it. The Fast Duo
broker checks the durable ceremony lease against the attached worker, system and generation, and
accepts Duo requests only from the native tab the host identified when it opened that tab. A Duo
request that arrives before its ceremony, including one from another tab while a ceremony is open, is
refused and recorded for its own tab. The broker keeps the 20 newest records. Installing a ceremony reloads only that tab so Duo asks again
inside the scope. A failed reload revokes the ceremony before installation fails and keeps the retry
record. The broker signs nothing until the worker reports an admitted Duo landing on the tab; until
then requests stay queued, so a Duo page reached any other way is never answered. Installation is
bounded by the navigation budget. An installation abandoned at that deadline, or whose lease left
right after it, is revoked and never delays tab or Chromium closure. Stopping a broker is bounded
by `browser.closeProofMs`; a stop that misses it is refused as an unproved closure. A broker that can no longer answer has lost its ceremony with its Chromium, so stopping it
needs no reply; the host then proves closure through the native process. Each worker installs the UCSD sign-in form guard on its own
attachment, so the guard keys stay in the worker that submits credentials. A worker's page CDP
sessions use browser sessions filtered to its tab; the shared Chromium exposes no browser-wide
endpoint. Page sessions cannot run context-wide cookie or cache commands, and cookie reads return
only the tab's host cookies. The dashboard's own Playwright session receives no network, fetch, log,
audit, console or exception events from any tab, so its protocol diagnostics print no request,
header, cookie or body. Stored sign-in credentials are read when a recipe submits the sign-in form
and never on a Duo-first sign-in.

Tab attachment observes the open's cancellation and the session acquire deadline. A connection that
arrives after a refusal is closed. Shutdown and logout close both workflow browsers after the worker pool drains and before profile
closure checks every browser launch. The close runs even when worker settlement fails, and both
failures are reported.

Run settlement detaches the worker after its browser operations settle. For a healthy tab the
host preserves its authenticated state. An OnBase release also proves page closure before releasing
the durable identity lease. A worker's exit settles only after the host detaches and closes its tabs;
an unproved closure fails the settlement and holds the worker's leases. When Chromium is lost while
a tab detaches, the tab settles on that Chromium's native close proof and stays held when the proof
fails. A Chromium disconnect
invalidates its attachments and interrupts the owning workers so the existing claim recovery can
settle the interrupted work.

A login recipe records every main-frame navigation it makes, including each HTTP redirect hop. A Duo
landing counts only when its last non-Duo hop is an origin of the system's configured routes or the
pinned UCSD SSO origin. Before a ceremony, the recipe waits within the navigation budget for the
authenticated application, an admitted Duo landing or a visible sign-in form. An idle page, on any
origin, ends none of these waits.

The host closes Chromium after five minutes without an attachment. Process exit and the page/context
close proof must both settle before releasing the profile reservation. The durable root is included
in backup, restore and profile closure. Direct native contexts still use their page/context close proof.

`WorkerSessionManager.closeAll` throws `WorkerSessionClosureUnprovedError`, an `AggregateError`
retaining cleanup failures, when closure cannot be proved. `runWorkerLoop` returns accumulated
outcomes with required `closure: "proved" | "unproved"`; other closure errors still reject.
Unproved closure ends the worker span as failed. The worker CLI
prints the closure classification and exits nonzero.

`src/backend/app/composition/worker-compose.ts` stops maintenance and resource owners after a cancelled-save read.
`src/backend/app/composition/worker-closure.ts` stops new evidence writes and waits for pending
files and diagnostic stages before closing the database and releasing runtime custody.
Database closure failure retains custody. Aggregated cleanup preserves the runtime error.

`src/backend/app/composition/dashboard/shutdown-custody.ts` owns shutdown ordering. The dashboard
composition drains the supervisor with `pool.stopAll("shutdown")` and requires a stopped pool. The supervisor uses the ordinary graceful stop and
escalation policy, then observes owned child exits. Failure to observe exit is a shutdown failure.
After workers and commands stop, the dashboard closes evidence writes for the profile and waits
for them before checking file custody. These waits share the existing shutdown limits.
A second hard link still blocks the custody check. When the profile file walk refuses an unsafe
entry, the shutdown log and the unhandled rejection record name the check and file kind, such as `unsafe-link-count-evidence`.
Both omit the entry name, path, owner and observed values.
Run recovery follows an observed child exit once the worker's shared-browser tabs are proved
closed, even if log reconciliation fails. A tab closure failure holds the worker's runs and leases.
Either failure still refuses custody. On uncertain dashboard shutdown, Relay reports the named refusal
and exits nonzero. Each reported cause includes an allowlisted reason or the first checked source
location when available. Slow authority transactions in the development boot output include the duration
and the invocation result in the existing `phase` field. A failed invocation can include an error after
the database committed. Each surviving worker keeps its inherited listener until it exits.
The dashboard and each worker keep running when the reader of their standard output or error closes.
Two errors are ignored: the closed-pipe error (`EPIPE`), and `EIO` on an output that is a terminal. Any
other output error ends the process as an uncaught exception. Debug events still reach the debug log.
Closing the terminal window sends `SIGHUP`, which stops Relay as Ctrl+C does.
A second signal does not restart the deadline. The backend uses the worker stop, exit settlement
and backup wait intervals to set its limit. The installed dashboard starts its backup in a separate
process. That backup runs outside the stop deadline and keeps its pending record until it finishes.
The launcher allows one more worker exit observation interval for the backend to exit. A stop queued
during startup gets its full limit when the launcher delivers it to the ready backend.
At the limit each process ends only its own remaining children and reports failure. In an installed
workspace the backend records a stop as soon as it begins. Both the backend and the launchers
skip the notice during a layout migration or while `state.db` sits directly in the state root.
The backend clears its own notice when the stop finishes, even if it refused a clean close. The command-line
launchers also record the notice before forcing a live backend to exit. The next start reports
“The last stop did not finish.” The Mac app can miss this notice if synchronous work prevents the
backend from reading the stop request before the app ends it. An unclear save stays with normal
startup recovery. Closing a terminal also runs cleanup for copy sign-in and the seeded dashboard,
which keeps no stop notice.
On macOS and Linux, neither signal ends a browser that Relay opened for a workflow or a command.
Relay closes each browser during its own stop.
If the desktop quit deadline expires, Electron pauses the backend group before the parents
can reap their browsers. It checks the detached group leader, parent, start time and command twice.
The launch argument binds the parent's process identity to the exact browser profile directory.
Electron ends each proved browser group, reports `BROWSER_CLOSURE_UNPROVED` with the process ID
for uncertain ownership, including a marked browser whose parent died, then ends the backend. It leaves save recovery to the next startup.
On Windows, Relay registers no `SIGHUP` handler. The backend creates a separate unnamed
Windows Job Object for each worker and each shared Chromium host. It holds the only job
handles. A backend crash closes them all. The detached shutdown backup stays outside those jobs.

The backend opens the new child synchronously before Node can deliver exit and release its
process handle. That handle keeps the process number from being reused during assignment.
The worker preload waits on a separate pipe for one byte confirming membership. A closed pipe
without that byte stops startup. Relay registers exit cleanup before assignment and destroys
the gate if admission fails. The worker never opens the job. Worker exit closes its job,
including private browsers and helpers. Failed closure holds settlement until reconciliation
succeeds. It leaves shared Chromium and other workers alone.

[libuv's Windows spawn code](https://github.com/libuv/libuv/blob/v1.x/src/win/process.c)
uses a kill-on-close job for non-detached children. Silent breakaway lets their children
leave that job. Relay's jobs disallow breakaway. For shared Chromium, the backend starts a
Node launcher and assigns it to the browser job. The same gate that protects worker startup
waits on descriptor 5. Only after the byte arrives does the launcher start Chromium, passing
through debugging pipes 3 and 4 and standard error. It immediately closes its copies of both
pipes so the backend can detect a disconnect while Chromium still runs. Chromium and its descendants inherit the
job from creation, even when an intermediate process exits. The launcher mirrors Chromium's
exit code. Launcher exit closes the browser job even when a renderer ignores pipe loss.

The backend owns the launcher as its direct child. Forced stop targets that child through
Node's handle. Closure proof requires both its exit and a closed job. The profile registry
records a launch ID and generation, without a process number or start time. Neither stop nor
recovery looks up a Windows PID. Window focus still reads Chromium's own process number
through CDP. The macOS and Linux owner argument still identifies the launching parent and
its start token.

Each quiet check and closure check reads the profile's resource custody twice and refuses a
change between the two. The store hands back the same reading while its database is unchanged:
no commit from this or another connection, no open write transaction and no run deletion
pending cleanup. Any of those makes the next check read the custody again.
Closing the supervisor cancels its timers and returns any remaining live-child evidence for the
structured fault sink. The dashboard closes its database before releasing its process lock and
runtime admission. After clean resource closure, the held lifetime owns verified person backups and last-three shutdown retention before it can release the listener. Failed closure or backup verification prevents a successful shutdown. A stop first notes the people due a backup, so the next start makes up a backup it skipped.

HTTP closure awaits admitted route tasks and response-body cancellation. A known client or shutdown
cancellation with fulfilled cleanup does not retain uncertain custody. Failed cancellation or local
failure observation keeps its original causes. Handled request failures retain their catalogued HTTP
response; only runtime/source-custody failures, including nested causes, hold later storage closure.

Confirmed application quit and whole-runtime shutdown first hold new-work admission, then request
pause on every nonterminal run except parked UNKNOWN writes. Active callbacks, including an in-flight
submit, settle before claim release and worker drainage. Queued, gate and delegation holds retain
their exact state. Shutdown closure proves stopped resources and unchanged browser and credential
membership while retaining paused runs and their exact parked write intents.

For a paused run queued after Saved, Not saved or Mark as failed, a clean close requires
[proof of the latest answer](write-safety.md#41-parked-write-resolution) for that run, save and
attempt. Check again supersedes an earlier answer but cannot authorize a close. At startup, Relay
checks the same proof before automatically resuming an answered run it paused for shutdown.
Missing or mismatched proof leaves the run paused. This check does not apply to manual Resume or
to runs still queued without a pause when Relay stopped.

A run ended by Mark as failed keeps its parked intent. A clean close requires the recorded command,
its audit and the matching failure record. A cancelled run can keep an unanswered save. An ended run can also keep a
save proved absent, and the proof accepts it only with the [stored evidence](write-safety.md#4-crash-recovery-and-unknown-refusal). A cancelled Not saved answer stores that absence. A failed profile
activation closes the same way. Credential-copy closure requires settled writes and terminal runs;
logout closure requires settled writes and accepts paused runs. Settings saves cannot advance
the runtime generation while update or shutdown admission is held. Startup recovery classifies an
interrupted read as failed with structured failure evidence; an unfinished submit remains parked
UNKNOWN and is never automatically retried.

Only account deletion starts a logout. It first refuses with its busy counts when an unresolved write
belongs to a run that no worker holds, because stopping work cannot settle it. That refusal holds no
admission, pauses no run and stops no worker, and the deletion can be tried again. A write whose run a
worker still holds may settle while the worker stops.

Logout then holds new-run admission and drains workers, command activity and account resources before
publishing the logout operation or revoking the profile epoch. The drain cancels a claimed run that
stands alone (no parent, no live children) with Relay's logout reason. It pauses every other live
run, including claimed members of an operation or delegation, so never-claimed work and run graphs
resume after the next sign-in; each worker settles its paused claim at a step boundary before it
exits, as on quit. Worker cleanup and lease settlement retain their admitted
generation throughout that drain. Revocation requires the completed controller-owned proof of the
exact epoch and native custody snapshot; changed or unproved custody and UNKNOWN writes refuse
logout. The hold stays bound to its runtime generation, and fresh dashboard activation advances
that generation before admitting new work.

The application lifecycle query reports `installer-unavailable` without an update host and defers
updates while run, worker, browser, write, Duo, control or artifact owners remain. The tested idle
installation primitive holds admission before awaiting an injected host and retains the hold on
failure. There is no production idle/quit installer dispatch or native installer integration.

`src/backend/storage/admission/process-identity.ts` checks process identity for desktop shutdown and runtime admission. A platform start
token distinguishes processes that use the same ID. No current
process writes records to the fixed lock root; any file there is an old build's and refuses startup
and stopped maintenance with `RUNTIME_OLD_BUILD_ARTIFACTS`.

The Darwin OS census in `src/backend/storage/maintenance/process-closure.ts` observes a filesystem
descriptor only when its name is a non-NUL absolute path equal to its normalized resolution. A
process read with an unresolved filesystem descriptor proves nothing. After one full snapshot, only the
unresolved processes are read again with `lsof -p`, up to five reads in all; an exited process counts as
resolved, and the roots are proved unused only when every process has had one fully resolved read. A root
match in any read refuses.

### Offline cancellation of never-claimed queued runs

`storage cancel-queued-runs --plan --json` captures an established flat native6 installation
without changing source files or acquiring admission. `storage cancel-queued-runs --capture
<digest> --apply --json` rechecks that exact capture under restore admission and exclusive
installation custody, proves process/open-file/cwd absence, then cancels all eligible queued runs
in one transaction. Plan or apply refuses any other nonterminal run, prior claim, requeue,
checkpoint, write intent, delegation, active native resource, live owner or uncertain custody.
An old-build process record in the fixed lock root refuses plan and apply. Changes to captured database files, native inventory,
installation witnesses or process custody require a new plan.

The finite native6 path shares the ordinary lifecycle transition validator and version-fenced row
update. It records terminal `cancelled` with reason `cancelled offline: stale queued run`, the normal
lifecycle command and audit, terminal result evidence and timeline event. It changes no schema or
credentials and grants no profile runtime authority. The supported existing-data claim and upgrade
retain the cancelled outcome and reason.

## 7. Verification owners

Tests mirror implementation under `tests/backend/runtime/` and `tests/backend/storage/sqlite/`.
`tests/architecture/runtime/` owns runtime boundary checks.
`tests/fast-duo/src/sign-count.test.ts` checks cross-profile counter arithmetic.
`tests/backend/app/composition/dashboard/compose.worker-processes.integration.test.ts`
exercises concurrent real children, IPC stop, crash settlement and signal escalation.
`tests/backend/app/composition/dashboard/compose.worker-pool.integration.test.ts` checks pool controls.
A test's presence does not establish a current pass or external availability.

### 7.1 Concurrency evidence

Overlap and soak tests sample claims during multiple worker loops over one database. They assert
one active run per worker and simultaneous work across workers. Final counts cannot prove either invariant.
[Guards and tests](guards-and-tests.md) owns commands and gate policy.

## 10. Credential-wide Duo lease

### 10.1 Credential identity

`duoCeremonyCredentialKey` in `src/backend/runtime/gates/duo-ceremony-gate.ts` resolves the public
credential identity from the admitted backend `DuoSigningSource` when `features.duoWebAuthn` is
enabled. Identity excludes changing reservation counts. A missing source fails composition;
the key is not logged. With the feature disabled, the key derives from `config.actor.id` for
hands-on approval. Neither mode is a fallback for the other.

The new-purpose Duo document keeps its own reserved counter. That counter is not the ceremony-lease
generation. Reservation publishes the next count before signing. An UNKNOWN or crashed attempt is not
retried or reset. Ordinary reads do not settle a pending publication. Stopped recovery handles the retained publication.
After erasure, the purpose decrypt owner checks the authenticated current retired identities and
canonical physical document before returning material. The refusal survives a later distinct
enrollment; valid same-enrollment backups retain their counter-floor contract. Decrypt-only currentness
rejects a pending publication without blocking the same-issued or stopped settlement owners.

[`createDuoCeremonyLeaseRepository`](../../src/backend/storage/sqlite/authority-repositories/duo-ceremony-leases.ts) stores one row per key in `auth_leases`.
Acquisition and release advance its version under CAS. The row stays retained across generations.

### 10.2 Ceremony scope and token

`defineVerifiedLoginRecipe` skips the lease for a proven warm session. Otherwise it leases the
SSO ceremony through final verification and releases on settlement.

`src/workflow-kit/duo-ceremony-lease.ts` tracks minted and retired tokens in private weak sets.
The authority repository mints tokens. SSO helpers assert the token's active identity and system
before form lookup, credential fill, submission, or landing wait. A structural cast cannot supply
a usable token.

### 10.3 Expiry and takeover

The gate sets TTL to `timeouts.sessionAcquireMs + timeouts.duoCeremonyLeaseGraceMs`. Grace defaults
to 20,000 ms and must be smaller than the acquisition envelope. A holder schedules monotonic TTL
cancellation. The repository compares wall-clock `expiresAt` and allows expired takeover at the
next generation. A late release cannot overwrite the successor; `superseded` raises an error.

Across machine sleep, wall-clock takeover can precede the holder's monotonic cancellation.
That overlap window remains possible; supersession reports it.

### 10.4 Waiters and release failures

The gate polls every `DUO_CEREMONY_LEASE_POLL_MS = 250`. Its waiter budget ends at the acquisition
envelope deadline minus grace. Exhaustion raises `DuoCeremonyLeaseHeldError` with the holder's
worker, system, generation, and expiry before the general acquisition timeout fires.

`DuoCeremonyLeaseExpiredError` cancels an expired holder. A failed release retains the held token
so disposal can retry the update. `DuoCeremonyReleaseFailedError` preserves the earlier ceremony
failure as its cause. These failures never report a released or successful ceremony without proof.

### 10.5 One fresh-profile recovery

On the first `DuoTerminalRefusalError`, which only Fast Duo sessions raise, the gate retains its lease. Outside operator browser
controls, the session manager proves closure and calls the factory's `discardProfile` for the
admitted profile. After discard, it releases the Duo lease, then the parent login mutex. The
pinned reopen takes a new turn on the mutex and uses a new Duo gate for one authentication attempt
within the same acquisition deadline. A second refusal fails with the profile named. The new gate
releases its retained lease as soon as that attempt fails, even when closing the browser also
fails. If either release fails, the lease stays held, recovery stops and settlement retries the
release once. A factory without `discardProfile` refuses recovery. Disposal releases any retained
lease and preserves cleanup errors.

For a hosted UCPath session, `discardProfile` selects the workflow profile that served the recovering
claim, and that claim's next UCPath open returns to the same profile. A hosted profile is deleted
only when no tab is attached to its browser. Each open receipt names the profile directory that
served it, so a Reopen that lands on the other profile fails its identity check.
While other workers hold tabs it clears only Duo's cookies. The recovering worker holds the Duo
ceremony lease, so no attached tab is inside a ceremony. The removal reads and expires cookies over
the CDP pipe's private request channel, so the dashboard's protocol diagnostics never carry a
cookie. A removal Chromium does not answer within `browser.closeProofMs` is refused as unproved.

`PlaywrightWorkerSessionFactory.discardProfile` delegates removal of the admitted directory to
the browser-root owner, which verifies native exclusion before cleanup.

## 11. Workflow batches and worker pools

`RunSessionRecord` stores origin `start-plan` or `intake-manifest`, workflow, actor, and creation
instant in `run_batches`. `runs.listBySession` derives membership from runs; retry retains the
session id. `groupInQueue` and version affect presentation only. [Workflow model](workflow-model.md)
owns fan-out.

`worker_pools` stores a nonnegative `desiredWorkers` count, planner, time, and version.
The count equals the nonretired admitted slot roster after each membership transaction. Missing
or inconsistent roster authority refuses admission; leases never reconstruct membership.

### 11.1 Process effects and retirement

`composeWorkerPool` in `src/backend/app/composition/dashboard/worker-process.ts` builds the
child’s argument list and launches it without a shell.
`src/backend/runtime/workers/worker-pool.ts` validates the child’s ready message before
acknowledging startup.

Mutating controls require this supervisor's live child with matching member, PID, and lease start.
External leases grant no control or adoption. Restart does not reconstruct ownership from PIDs.
Dashboard boot restores capacity only for runnable queued work. A settled crash triggers a supervised
replacement while the home workflow has runnable work. Losing the worker's IPC channel uses that
same recovery path after its exit is observed. A member that crashes without a durable claim at exit
gets one replacement. A crash with a durable claim settles that run and can trigger another
replacement, bounded by the queue. A reported missing run or OCR authority refusal holds the slot
against automatic replacement, and automatic starts use a healthy stopped slot instead. A ready,
queued cancellation settles through the canonical transition before browser preparation or a
claim. That claim pass commits the cancellation alone, and the worker claims again at once. A
member that faults before it reports ready and has no observed exit fails its start with
`WORKER_EXIT_UNOBSERVED` when the observation window closes.

#### Worker sign-in hold

When a run fails with a sign-in code (`*_SIGN_IN_FAILED`, `DUO_PROMPT_STALLED`,
`DUO_TERMINAL_REFUSAL` or `BROWSER_SESSION_ACQUISITION_TIMEOUT`), its worker claims nothing more.
The loop closes its sessions and exits with `WorkerSignInHoldError`, and the worker reports the code
before it exits. The supervisor holds that slot against automatic replacement, so the failure sends
no further Duo push. Other workers of the workflow keep claiming. When no worker of the workflow is
starting or running, the supervisor cancels the runnable queued runs admitted before the exit.
Each cancellation uses the canonical queued-to-terminal transition with summary
`RUN_SIGN_IN_HOLD_CANCELLED: <text> (<sign-in code>)` and adds one operator notification. The
Queue shows the run as cancelled by `sign-in-hold`. Runs that are paused or hold a parked or
attempting write stay queued. A run admitted after the exit lifts the hold for that slot, so an
operator-started run gets one fresh worker.
[Worker sign-in hold](../decisions/workers-sign-in-hold.md).

A run waiting on a join or held by Pause does not keep a worker warm. The pool retires excess idle workers after 30 seconds
and keeps one worker warm per workflow for up to five minutes after its last run. Retirement uses
the ordinary stop and exit settlement path. The settings editor and ordinary command process also
close after five idle minutes, and a new request waits for the prior process to close before restarting it.
The ordinary Settings command process uses the worker readiness deadline for native authority admission.
The save reply deadline starts when the supervisor sends the admitted command.

A scale-down plan stops excess members before applying the new count. `composeWorkerPool`
settles browser profiles on removal, and `worker-pool-commands.ts` applies the updated roster
after the removal effect succeeds.

Internal pool retirement and lifetime shutdown request the durable stop directive, then wait
`WORKER_GRACEFUL_STOP_TIMEOUT_MS = 120_000` for the worker to close resources and write receipts.
On Windows, Relay then closes the job handle to end the worker and its descendants together.
The pool reports a failed close and retries once immediately. A second failure holds the slot
as `kill-undelivered`. Before each attempt, Relay checks the job’s active process count.
Closing a confirmed empty job is cleanup. For a positive or unknown count, a successful
close marks the exit as forced even with code zero and
a final log acknowledgement. Relay reconciles that log before settlement. Closing the job
after an ordinary exit leaves the exit unchanged.
On macOS and Linux, Relay sends SIGTERM, waits `WORKER_SIGTERM_TIMEOUT_MS = 30_000`, then sends SIGKILL.
A forced stop leaves an open save unclear. Recovery does not submit it again. Observed escalation stages
are a timestamped prefix of that policy. An initial acknowledgement records only the graceful
request, not future signals or exit. Failed delivery and uncertain stop effects remain visible.
During shutdown, final exit observation is bounded by `WORKER_EXIT_OBSERVATION_TIMEOUT_MS = 5_000`.
Waiting for exit settlement, including an explicit Restart after failed settlement, is bounded by
`WORKER_EXIT_SETTLEMENT_TIMEOUT_MS = 60_000`.

Worker exit settlement retains shared-browser tabs and partial attachments until closure is
proved. Restart or Add retries refused cleanup. After a cleanup deadline, Retry can close and
probe the exact browser generation that owned the attachment. If another worker is still using
that browser, let it finish or stop it before retrying. The failed attachment stays retired, and
its login turn stays held until both the browser resources and any signing-source work settle.
Once a worker releases its tab, recovery through that lease has no effect on a later owner.
If worker cleanup and native browser shutdown both fail, the shutdown error retains both failures.

### 11.2 Durable worker and browser controls

`src/backend/runs/commands/worker-pool-commands.ts` applies and audits worker commands. Targeted
commands check the selected slot and the supervisor’s `lifetimeId` and `expectedVersion`.
Refresh and Reopen also name `browserSessionId` and refuse while the worker has a claimed run.

`pause-worker` pauses the slot and requests a pause on its claimed run when that run has no
pending pause or cancellation. `resume-worker` releases acknowledged pauses created by that
worker’s Pause command. It refuses while one of those pauses is still settling.

Stop issues journaled run Cancel commands for the worker’s claimed and Pause-held runs, pauses
the slot to hold new claims, then asks the supervisor to stop the old process. After observing
exit, it restores the slot’s prior pause state and starts a replacement. The worker-command audit
records admission before those process effects. The worker card reflects observed process state.

During a run the worker polls the run row every `WORK_CONTROL_POLL_MS` (250 ms). A requested pause
or a requested cancellation aborts the run's work signal; Stop is the reset's own run Cancel, so it
arrives as a requested cancellation. Stop is admitted while the claimed run's write is `attempting`.
A parked write refuses it, unless the worker holds the run and is acting on
[**Not saved** for exactly that save](write-safety.md#attempt-attribution). Direct Cancel of a waiting save is a separate choice. The
executor settles the abort from the run row: a requested pause is acknowledged and the run requeues
paused, a requested cancellation terminalizes, and any other abort abandons. A run stopped while it acts
on **Not saved** does not end: its save waits for another answer. The cancelled step has no
checkpoint, so Resume replays completed checkpoints and runs it again under a new claim generation. A
transaction step is restartable until its fence. After the fence its write finishes, and the run
pauses or stops at the next boundary. A failure after the fence never becomes a pause: a settlement
that does not commit parks the write `UNKNOWN`, and a pause is never acknowledged over an
`attempting` write.

Remove stops the selected member and settles its browser profiles before retiring the slot.
Retry requires an absent or exited supervised member and starts the same standing slot.
The Day resource serves worker cards with `running`, `starting`, `idle`, `waiting`, `paused`,
or `failed` state. `workerAuthority` retains member references when evidence is unavailable.

Dashboard composition borrows the held controller lifetime. Bootstrap retains it through HTTP,
worker and account drains; unproved resource closure retains custody. Composition and crash
reconciliation require the same capability retained by the installation and profile admission.
Restore writers bind the canonical target and exclude retained children before creating restore records;
that binding does not replace authenticated workspace startup.
Production entrypoints use the configured singleton port; fixture-chosen ports do not bind distinct roots to one workspace.

Workers receive the controller's listening handle, port and canonical workspace over IPC before
authority admission. The controller retains each transferred child until its actual `close` event.
Exclusive installation admission refuses while a transferred child remains unclosed; handle transfer
refuses while an exclusive installation admission is held. The supervisor settles interrupted
runs after the actual child exit.

Profile quiescence compares authority custody snapshots and checks live runs, unfinished writes,
held Duo leases, pending artifacts, supervised children, and command activity.
`composeProfileActivity` owns the drain. The browser root owner supplies physical closure proof.

Dashboard preflight reports runtime/configuration, filesystem, authority and reserved-port readiness.
Worker liveness comes from owned supervisor child events; preflight does not inspect PID records.
Optional provider warnings report registered provider availability.

The dashboard owns one serial Nominatim service. It accepts requests only over each spawned
worker's existing IPC channel; workers have no direct Nominatim fetch path. The queue spaces actual
fetch starts by at least one second, preserves deadlines and cancellation, and never replays a
request after disconnect. Standalone execution composes its own service while holding the exclusive
root listener. Shutdown retains the controller until active geocode work drains; failed closure
refuses release. There are no geocode election, endpoint or PID files.

`src/backend/storage/browser-roots.ts` owns the private `machine/browser-roots.json` registry outside person
SQLite. Reads and publications share the registry mutex, so readers inspect only settled publications.
Its strict bounded document records worker, workflow-host, signup and command ownership and launch generations.
Schema 3 assigns monotone, never-reused numeric handles. Signup roots use `browsers/onboarding/r<base36 handle>`;
their full operation, person, account and provider-generation binding stays in the registry. Reopening
the same registered owner keeps its handle; cleanup retires it. Unregistered physical targets refuse.
Each launch and native acquisition records intent before Chromium starts. A fresh full-Chromium
probe must acquire and close the exact profile before reuse or removal; saved closed/observed states
do not authorize effects. One row remains excluded through native closure, the awaited effect and
settlement. Only the scoped remover can delete that profile, and it expires when the effect returns.
Unknown files, ownership changes, unsafe paths and unproved closure hold the operation.

`runtime/browser/native-browser.ts` owns Chromium launch arguments, Playwright launch and
page and context closure. `runtime/browser/windows-browser.ts` starts the shared host on Windows. Probes run
asynchronously under the registry owner. Read-only stopped inventory without a preparing receipt
must prove an empty browser census; a nonempty census requires recorded native preparation.
Unsupported credential envelopes refuse before preparation publishes its receipt. The stopped control converter records
its preparing receipt before probing, then captures credential copies and verifies its SQLite backup
before publishing browser registry, control and marker. Current control requires the external registry;
ordinary startup does not reconstruct it. An ordinary profile drain checks actual resource and registry
closure without minting native-unused permission. Closed roots retain their original session generation
across browserless Stop and a later sign-in; a drain refuses future-generation or unproved roots.
Physical retirement requires fresh native custody before scoped removal. Flat native6 maintenance keeps its finite stopped
owner and OS census. Busy profiles refuse with `BROWSER_PROFILE_STILL_CLOSING`; unproved native
closure refuses with `BROWSER_CLOSURE_UNPROVED` and retains the actual owner and root lifetime.
Stopped current-profile backup refuses any registered root whose launch is not closed or whose
native closure remains pending. A verified empty registry permits backup without an OS census.

An uncertain workflow-host start or close keeps its profile reservation. Recovery uses the
original process and any acquired context, takes a fresh native observation under that
reservation, and publishes closure only for the same launch and directory. The profile
directory is retained.

Retained settings roots and authenticated verification scratch paths have distinct membership.
An absent directory is released only when the exact completed cleanup already proves owned context
closure and profile deletion. Startup `cleanup: interrupted` does not supply that evidence.

Duo onboarding derives its canonical directory from the authenticated operation, profile, account
and generation through `onboardingProfileDirectory`. Existing exact paths must pass native closure
before reuse or deletion, followed by a fresh exact owner check. Random or stale-owner directories
remain unknown and untouched. Recovery accepts missing paths only after the persisted finish or
abort step that follows actual owned drain. Failed retention or closure stays uncertain; startup
and extension message pumps settle before replacement. No Chromium PID or marker proves closure.

Application shutdown drains every tracked onboarding draft, then explicitly stops the owned Duo
provider even if a draft drain failed or no draft remains tracked. Provider stop revokes future
opens and awaits the existing attempt, extension pump, native browser and profile closure proofs.
A failed drain or stop remains a shutdown failure; it never clears UNKNOWN enrollment evidence.

`src/backend/runtime/workers/worker-pool.ts` sends browser controls over the owned child's IPC
channel. `src/backend/runtime/workers/worker-browser-control.ts` executes refresh and reopen
requests against that worker's session owner. Busy workers refuse with `worker-browser-busy`;
a busy refusal queues no deferred browser effect.

Refresh uses the selected resource's neutral reset and authentication proof, retaining the
session id. Reopen proves closure and opens a replacement with a new session id, the same profile,
and the resource's retained factory, configuration, instance, browser mode, and launch properties.
Neither operation substitutes newer Settings or clears credentials. `WorkerSessionManager`
excludes run binding during controls and retains failed or uncertain health.

### 11.3 Capacity for a submitted start

Run and Rerun have no worker choice. `src/backend/runs/commands/run-worker-capacity.ts`
plans the roster needed for runnable work and for an unread cancelled-save answer, and
reuses a free worker before starting a new one.
`concurrency.defaultWorkers` caps the live worker processes. Preview plans and plans with no
items request no capacity.

Start replies once its enqueue commits; its capacity step runs after the reply, so the response
never waits for preflight or a member's ready handshake. A startup that then fails leaves the
workflow with failed worker cards or no worker, which the dashboard's sticky queued-run notice reports,
and reaches the supervisor fault log through the capacity's detached-failure report. While any capacity
step for a workflow is unsettled, that workflow's members that are not live are served as starting and
its queued rows carry no no-worker flag, so the notice appears only once startup has settled as failed.
The worker pool owns the detached step: stopping the pool for shutdown or logout closes starts, aborting a
pending worker preflight and refusing any later member start, and waits for the step to settle before
it returns.
Resume and Retry, single or bulk, wait for capacity. Their response remains `applied` or
`already-applied` with the queued run targets when startup fails, and `workerStartup` carries
`RUN_QUEUED_WORKER_UNAVAILABLE`, a detail message, and a distinct `refused`
or `unknown` startup state. Replaying the command asks for capacity again through the current pool.
`src/backend/runs/commands/command-service.ts` runs one capacity step at a time per workflow and
admits one Start at a time per workflow, in separate lanes. Other committed commands that release
a runnable run, including gate and parked-write resolutions, request capacity in its authenticated
home workflow.

If the last worker retired while a gate was open, releasing the gate requests a cold worker for
the queued continuation. Cold capacity repeats launch preflight once after a detector timeout.
A second timeout names the check in the waiting run's Logs and points to Settings › Preflight.
Add workers uses the same launch retry before increasing the roster. A preflight refusal returns
the named error to the command caller and leaves the roster as it was.

At startup and when a command requests capacity, a refused Preflight or failed worker start
can leave a queued write recheck without a worker to poll it. While starts are open and no
worker can poll that workflow, Relay returns the recheck to its original parked state.
A worker needs an active, unpaused slot and a Run directive. Relay checks again after
Preflight and when a worker finishes stopping. Shutdown retains custody of paused work.
The lifecycle service checks the queued version, workflow, dependencies, command audit and
original park again in one transaction. A changed or claimed run stays with its current owner.
When Preflight refuses a start before launch, the supervisor reports the confirmed park
and retains the original refusal as its cause. A failed start with no poller still reports the startup failure when another slot must wait.
For a queued Check, startup waits for the automatic replacement to report ready or finish
exiting. If both launches fail, Relay retains the first error and reports whether the save
returned to its park. Readiness can precede the first poll. Relay retains the queued
version until the last worker settles, checks for a claim or shutdown again and reports
a confirmed park without copying the failure detail. Supervisor diagnostics retain
the validated worker failure code with that outcome, even when the worker reports it
before readiness or during replacement. A missing claim stops that worker without
another launch. The operator sees the fixed save status message.
Each Check must trace back to the command that parked the write, even when only one park
appears in the timeline. Relay matches that event to the journal for the exact run version
and verifies each earlier restoration against its own Check request, attempt and audit,
including every intervening Pause, Resume, Rename or Run next. Relay matches the worker
that parked the save to its claim generation. Each generation needs one audited claim
and a matching worker, attempt and time in the stored claim facts.
A claimed Check can enter validation, start running and pause between retained prerequisites
or at its transaction. Queue and recovery match the steps in execution order against the
run’s workflow version and contract.
Relay checks the original write fence independently of any later Resume. A retained read
or transaction needs its native checkpoint and the matching replay. A retry can use an
earlier run’s checkpoint when the original attempt replayed it. For example, reaching
the signer route requires both the CRM witness and the signature plan. Relay follows
the selected branch and declared conditions. A retained child needs its parent’s
authenticated join and result. An inherited gate needs the original run’s input,
settlement and operator approval or recorded source binding.

For **Not saved**, the first Check behind a branch, child or transaction refreshes
the reads the next save needs. Relay checks expiry between validation and the start
of execution, including scheduled saves, freshness overrides and dependencies refreshed
earlier in the plan. Each Resume captures the checkpoints available through that claim.
An inconclusive worker check can park the same attempt again with a new message.
Relay follows each answer, claim and park back to the original attempt, then verifies
the claims in order. Only a read proved in an earlier claim can supply a newer checkpoint
to a later one. Restoring the Check returns the latest park without sending the write again.
A continued Check selects the latest checkpoint from its own attempt before that claim, then falls
back to the Resume snapshot if it has none. This includes reads made after an ordinary
Resume and before the original park. A renewed **Not saved** can replay a fresh read
proved before restoration or a worker park, or repeat an expired always-rerun read.
A later checkpoint cannot change an earlier Resume. The first
Check replays a settled draft. After Resume the transaction step can reuse that draft
without a replay event. It needs the same checkpoint digest, permanent key, committed
intent, proof and confirmation publication.

To credit a task marked done by hand, Relay checks the omission, original operator checkpoint,
current replay and skipped step marked as operator asserted. A fresh read enters its
node before checking the condition. Settling a false condition there needs one transition and a
skipped step. Each attempt needs its own transition and ordered start and finish facts.
Relay matches each executed step within its claim. A replay cannot also finish a read
attempt. A skip may be silent. Child joins and transaction steps keep their own identities.
If a worker exits or loses its claim during a Check, Relay verifies the recovery command
and park reason before accepting a final start without a finish. The run attempt, trace,
node and claim must match. For **Not saved**, a scheduled read can stop on its last
started attempt. The worker timestamps that start before recording the transition into
the attempt. Each preceding attempt must have failed and allowed another try.

A worker can lose its claim after entering a branch, parallel group, assertion or
scheduled read and before it records a step. An audited Stop can also interrupt
a read before the first attempt. Relay verifies the preceding steps, the scheduled
node and the absence of later work. An assertion can replay its original checkpoint
before recording the skipped step. Relay verifies that replay when present. Entry
alone and replay alone give no completion credit.

A transaction can stop in its probe or, for **Not saved**, during preparation or at
commit entry before the next write fence. Relay checks the probe ordinal and requires
a matching completed probe immediately before preparation. Commit entry also needs
completed preparation in the same claim. Only claim loss can leave that start open.
A commit can also finish as failed or cancelled before the fence. The claim can then end
through Pause, Stop, worker loss or the executor’s notice that the save never started.
A cancelled finish needs a proved Pause or audited Stop from the same claim, recorded no
later than that finish. When the worker is told to exit, loses its browser or heartbeat,
or loses its log channel during a Check, the open commit or read finishes as failed
unless that claim already has a Pause or Stop. Relay never records a Stop for it. A lost log channel
leaves the claim for worker recovery instead of parking the Check itself. A commit finished as done or any later step leaves the Check held.
The interrupted step must be last, without a result, checkpoint or later write attempt.
The original parked attempt remains unchanged. An ordinary worker park or Pause still
requires paired steps.

When a read fails without a retry, Relay checks the executor’s renewed park for that
failed prerequisite. When the operator stops a lookup, Relay matches the dashboard
Stop command, run, version change and audit to the cancellation request and the
worker’s subsequent park. Stop can name the run or a parent whose Stop cascades to it.
For a parent, Relay rebuilds the cascade as it stood at that Stop. The audit must list
exactly those runs in order, their version changes and every cascading dependency.
Cancellations that advance a version must appear in the same order in the journal,
with children before their parent. A claimed member already stopping keeps the last
version recorded before the first cancellation. Relay checks its earlier Stop, claim
audit and worker fact, including every renewal and step change since that Stop.
A gap between creation and the stored version leaves the Check held.

Relay uses journal order to exclude a child created later or a member that ended
earlier. The earlier ending needs a matching command, audit and terminal settlement.
A later rename or worker recovery does not move that boundary. Missing evidence or
ambiguous order leaves the Check held. If the claim is lost first, only claim renewals may
intervene between Stop and the matching recovery park. Stop can also arrive while the
worker closes its browser after an inconclusive lookup. Relay then accepts only the park
from that transaction. None of these paths completes the read or permits a new save.
Stop can follow a pending Pause. The next answer clears the Stop and keeps the Pause.

Only failed attempts can precede a retry. A failed attempt can end in backoff only
when that exact read implementation permits another attempt. Completion needs a fresh checkpoint with the
final attempt’s observation origins. Each output leaf needs the declared provenance source
and an observation within the attempt, no later than the checkpoint. A live fact keeps
that same original observation time. Local and upstream aliases must match the source
origin, typed address and value. An upstream alias also needs exactly one provenance
fact for every output leaf of the selected dependency.
Pause during a read ends with a cancelled attempt. A failed last attempt without a park
from the executor needs the matching worker recovery and no later step.
Pause during retry backoff ends with the failed attempt. Neither permits later work,
a checkpoint or a replay for the interrupted read, even after withdrawal of Pause.
Missing or conflicting evidence leaves the Check held and preserves the original attempt.
A heartbeat or pending Pause can overlap these steps. The executor reads the run version
and applies each step in one authority transaction. An earlier version in a recorded step ID
is valid only across proved Pause edits since the last claim, heartbeat or step.

An operator Pause needs the matching run, worker or application command and audit.
**Pause all and quit** records a shutdown Pause and needs its application command,
matching target version and applied audit. A profile drain records shutdown or sign-out
directly in the lifecycle request without an application command. Resume before the worker
stops withdraws the request. The journal records this as another advancing Pause with the
same continuation and the Resume command ID. A later Pause starts a new request.
A queue can still show Pause as requested when the save was answered before answers
settled a pending Pause. Queue offers Resume only when that exact request and its audit
belong to the claim that parked the save. Resume withdraws it. Relay does not release it
at startup.
A settled Resume captures the paused version, checkpoints and gates. Both forms need the
applied command audit and the exact run version change. Worker Resume releases only that
worker’s pauses. A root Resume must match its pause, the descendant’s pause and the
delegation path, with both version changes in the root audit.
When a Check parks the same write again, Relay settles a pending Pause in that
transaction, whether the lookup was inconclusive, failed, stopped or lost its worker.
A Pause requested during the original save stays pending over the unresolved write.
The next answer settles any Pause still pending because no worker holds the run.
Every answer keeps the original Pause command and origin. Relay carries that Pause
from the claim that received it through each later park. Queue offers manual Resume only after verifying that request and the
interrupted claim. The answer cannot release the Pause.
The executor releases the claim against the request still pending at settlement. After
withdrawal it can release without a Pause ID. Startup leaves a settled Pause for manual
Resume in Queue. Each released claim accounts for one generation since the original park.
Missing or conflicting
evidence leaves the check queued. Run next and Rename on a queued check return an audited
policy refusal. Replaying either command returns the same refusal.
An unreadable Mark as failed ending permits only a display-name edit or clearing that name.
The edit advances the run version through its command and lifecycle journals. The Queue keeps
the damaged record blocked, and all execution, save and close refusals remain in force.
The original attempt and uncertainty remain in place. Recovery neither checks the external
system nor submits a save.

## Not built yet

- OnBase's concrete driver and login binding require live operator acceptance; fixture retrieval semantics do not establish live selector validity.
- Unbound browser systems need their driver and verified login binding before a workflow can use them.
- A workflow that declares `session:"fresh"` needs its node-ordering proof in addition to the manager's close-before-open tests.

Native results retain the exact terminal run context under `(runId, appliedVersion)`. Result creation and terminal authorization carry independent timestamps; retained run context uses its terminal authorization time. Receipts bind that same settlement. Current reads select the completion’s native applied version, or the exact terminal lifecycle evidence; an active run has no current settled output. Initial result and receipt payload bytes and initial receipt identities remain unchanged. Refreshed settlements receive distinct receipt identities; exact historical result reads authenticate the retained terminal authorization and its native command.
