# Write safety

Relay refuses uncertain writes and reports completion only from validated external proof and durable settlement. The permanent key and compare-and-swap fence allow one unattended commit attempt per intent generation. They do not guarantee exactly-once behavior in an external browser system.

## Owners

| Protection | Enforcing module |
| --- | --- |
| Required completion proof, read probe, and recovery policy | `src/models/task/write-safety.ts`, `src/models/task/task-contract.ts` |
| Transaction pairing and declared probe policy | `src/workflow-kit/flow.ts` |
| Transaction admission and dry-run preview | `src/backend/runtime/writes/write-sequencer/transaction-admission.ts`, `transaction-preview.ts` in that folder |
| Linked saves before an external write, including I-9 saves reached through deleted Reruns | `src/backend/storage/sqlite/earlier-save.ts` |
| Lease acquisition, staged subject binding, and mutation invocation | `src/backend/runtime/writes/write-sequencer.ts`, which also exports the cancelled-save proof services |
| Fence records and compare-and-swap | `src/backend/runtime/writes/write-sequencer/write-fence.ts` |
| Worker-claim admission for initial and retry fences | [`src/rules/write-safety/write-claim.ts`](../../src/rules/write-safety/write-claim.ts) |
| One open write per person | `src/backend/runtime/writes/write-sequencer/open-subject-write.ts` |
| Saved-effect verification | `src/backend/runtime/writes/write-sequencer/saved-effect-verification.ts` |
| Unforgeable commit capability | `src/workflow-kit/mutation-capability.ts`; system driver `commit` methods |
| Permanent keys, intent generations, atomic settlement, and authenticated resolution | `src/backend/storage/sqlite/authority-database.ts`, `migrations.ts`, and `write-commit-contracts.ts` in that folder |
| Negative recovery evidence | `src/rules/write-safety/write-safety.ts` |
| Crash recovery and typed operator resolution | `src/backend/runtime/writes/write-recovery.ts`, including a cancelled run’s typed answer |
| Durable recovery activity, action notes and required read captures | `src/backend/runtime/writes/recovery-activity.ts`, `src/models/run/recovery-activity.ts`; the recovery owner also holds the cancelled-save driver |
| Resolution target identity | `src/backend/runtime/writes/write-resolution-binding.ts`, including a cancelled save’s check target |
| Cancel a waiting run without resolving its save or authorizing Retry | `src/backend/runs/commands/run-lifecycle-commands.ts` |
| Immutable terminal evidence receipt | `src/backend/runs/provenance/evidence-receipt.ts`, `src/backend/runs/trust/receipt-service.ts`, which verifies a cancelled run’s original receipt after settlement |
| Confirmed transaction history | `src/models/events/confirmed-operation.ts`, `src/backend/storage/sqlite/transaction-history.ts` |
| Separation identity authority | `src/rules/separations/identity-approval.ts`, `src/workflows/separations/workflow.ts` |

[Task contract](task-contract.md) owns task declaration, observation, and failure shapes. [Workflow model](workflow-model.md) owns graph execution, checkpoints, and gates. [Execution and sessions](execution-and-sessions.md) owns browser leases and workers, including a cancelled run’s save read. [Operator trust](operator-trust.md) owns evidence presentation and egress. [Clock, config, and secrets](clock-config-secrets.md) owns clocks, instance selection, and retained configuration.

## Write contracts

Every `effect: "commit"` contract requires `writeSafety`. `WriteSafetyRuntimeSchema` validates its completion and idempotency declarations. `ReadTaskReferenceSchema` requires `{ taskId, effect: "read" }` for probes and verifiers.

All completion kinds declare these functions and schema:

| Member | Meaning |
| --- | --- |
| `proofSchema` | Canonical JSON schema for landing proof |
| `proofFromOutput` | Extracts proof from a normal commit output |
| `proofFromPresentProbe` | Extracts proof from a positive probe or verifier |
| `outputFromProof` | Reconstructs the full typed commit output during prior-work reuse, recovery, or operator resolution |

The completion union contains three kinds:

- `receipt` validates proof extracted from the commit's output.
- `save-verify` invokes its declared read verifier after the commit callback settles.
- `upload-verify` invokes its declared read verifier. Its optional `unverifiableByPage` declaration requires `policy: "always-park"`, a reason, and an `operatorAttestationExample`. That path parks after the click instead of reporting automatic completion.

`REVIEWED_UNVERIFIABLE_BY_PAGE_POLICY` admits only `servicenow/submit-inquiry`. Registered commits use `save-verify`, or `upload-verify` for OnBase Import and the ServiceNow inquiry.

`idempotency` declares a read `probe`, a pure `key(input)`, and `recoveryAbsence`. Optional `retiredKeys` identify immutable keys that cannot be interpreted under the current contract. Before a real or dry-run probe, the sequencer rejects duplicate current/retired key material and refuses if any retired key has an intent. It does not rewrite the old row or use it as current proof.

### Probe verdicts

`probeVerdictSchema` in `src/rules/write-safety/write-safety-primitives.ts` admits four states:

| State | Required evidence | Before a new fence |
| --- | --- | --- |
| `present` | Completion proof | Validate proof and reconstructed output; settle prior work without a click |
| `absent` | `AbsentEvidence`: key digest, source, source state, observation instant, query digest, and evidence reference | Continue only when the evidence binds the business key |
| `ambiguous` | Match count, observation instant, query digest, and at least two evidence references | Refuse fence and click |
| `unknown` | Reason and observation instant | Refuse fence and click |

A throwing, ambiguous, or unknown pre-write probe raises `WriteSafetyAuthorityError`. `run-walk-transaction.ts` passes that error to node failure settlement, which terminalizes the run as failed. It does not create a parked write or an intent for an unfenced transaction. Post-fence uncertainty instead uses the parked-write protocol below.

A positive probe must parse against the declared proof schema and reconstruct valid commit output.
An existing `committed` or `observed-present` intent also requires valid stored schema identities
and proof before reuse. A contract can declare `writeSafety.currentPresence` to require its
registered idempotency reader on every reuse or when reusing prior-run evidence. The latter scope
also checks `observed-present` intents, which have no original write run. The contract compares
the typed retained and current proofs. The read can confirm current presence while the original
proof and receipt remain the historical record. Emergency Contact compares employee and contact
effect identity. I-9 compares the full proof. A missing, unreadable, ambiguous or conflicting
result refuses reuse before downstream work.

When a one-time key omits requested details, declare `writeSafety.matchesRetainedProof(input, proof)`
and set `idempotency.repeat` to `"forbidden"`. The task must confirm that the parsed proof covers
the validated request. Relay checks positive probes before preview or admission, checks the commit
receipt and any required readback separately, and checks recovery probes and retained receipts
before settlement or replay. Retained proof must belong to the same task. Missing or conflicting
details stop reuse and leave a fenced write parked. They never prove absence or authorize a retry.

Checkpoint replay always compares the saved output with the output reconstructed from the proof.
A committed checkpoint must match the confirmation publication for the exact intent generation and
write attempt. Reference review rebuilds each branch choice from retained dependencies and refuses
a conflicting selection or a saved checkpoint on an excluded path before replaying the write.

## 3. Permanent identity and storage

`deriveIdempotencyKeyDigest` derives the permanent digest from the system and exact natural key using the `hrauto:permanent-write-key:v1` domain. `WriteIntentRecordSchema` re-derives the key and binding-proof digests from stored fields.

The current SQL tables are `write_intents` and `write_attempts`. `migrations.ts` supplies uniqueness on `(system, idempotency_key)`, `idempotency_key_digest`, and `(intent_id, generation)`, plus triggers protecting identity and settled states. Repository methods parse and authenticate their records before applying transitions.

`WriteIntentRecordSchema` has five statuses:

| Status | Meaning and admission |
| --- | --- |
| `observed-present` | External work discovered without this automation crossing a fence; no attempt or confirmed submission history is created |
| `attempting` | A durable fence exists for the current generation; an active owner blocks another fence, and a lost owner requires recovery |
| `committed` | Validated proof and durable settlement exist; ordinary execution reuses them without another click |
| `retryable` | Contract-valid negative recovery evidence or an authenticated confirmed-absent resolution permits a fresh generation unless the step declares `onAbsence: "stay-parked"` |
| `parked` | An attempted write needs operator resolution; ordinary execution refuses another fence |

The row's `version` supports compare-and-swap. Re-fencing `retryable` increments both generation and version and creates a distinct attempt. It does not delete history. A resolved intent can keep a `parked` attempt, because the operator's answer settles the intent and never rewrites the attempt. A workflow attempt ordinal and an intent generation are different identities.

Natural keys remain private authority data. Public projections use digest references. `protected-input.ts` and `idempotencyKeyDigestReference` withhold protected-derived digests where required without changing permanent lookup identity. Diagnostic messages identify the contract, code, and evidence category rather than copying observed person values.

### Current write keys

| Contract | Natural key | Probe | Saved-effect verifier | Negative recovery |
| --- | --- | --- | --- | --- |
| `ucpath/create-hire` | `ucpath:hire\|<email-lowercase>\|<effectiveDate>\|<positionNumber>` | `ucpath/match-hire` | `ucpath/verify-hire` | `operator-only` |
| `ucpath/create-termination` | `ucpath:termination\|<emplId>\|<effectiveDate>` | `ucpath/match-existing-termination` | `ucpath/verify-termination` | `operator-only` |
| `ucpath/submit-paypath-work-study` | `ucpath:paypath-work-study\|<emplId>\|<effectiveDate>\|<positionNumber>` | `ucpath/match-paypath-work-study` | `ucpath/verify-paypath-work-study` | `operator-only` |
| `ucpath/delete-pending-terminations` | `ucpath:pending-terminations-clear:v2\|<emplId>\|<set-digest>` | `ucpath/match-pending-terminations` | `ucpath/verify-pending-terminations-cleared` | `operator-only` |
| `kuali/save-separation-finalization` | `kuali:<documentNumber>\|finalization\|<transactionNumber>` | `kuali/match-separation-finalization` | `kuali/verify-separation-finalization` | `stabilized`: 30,000 ms after fence, two reads at least 5,000 ms apart, same source state |
| `ucpath/save-emergency-contact` | `ucpath:emergency-contact\|<employee-and-effect-sha256>` | `ucpath/match-emergency-contact-plan` | `ucpath/verify-emergency-contact-plan` | `operator-only` |
| `servicenow/submit-inquiry` | `servicenow:oath-upload\|<PDF sha256>` | `servicenow/match-inquiry` | Staff check, `unverifiableByPage` always parks | `unprovable` |
| `ucpath/save-oath-signature` | `ucpath:oath-signature\|<emplId>` | `ucpath/match-oath-signature` | `ucpath/verify-oath-signature` | `unprovable` |
| `onbase/upload-import` | `onbase:<ucpathId>\|emergency-contact\|<document.sha256>\|<sourcePage>` | `onbase/match-import` | `onbase/verify-import` | `operator-only` |
| `i9/create-profile` | `i9:profile\|<first-name-lower>\|<last-name-lower>\|<dob>` | `i9/match-profile` | `i9/verify-profile` | `operator-only` |
| `i9/create-remote-record` | `i9:remote\|<profile-id>\|<start-date>` | `i9/match-remote-record` | `i9/verify-remote-record` | `operator-only` |

These declarations live in `src/models/systems/ucpath/{create-hire,create-termination,delete-pending-terminations,save-emergency-contact,save-oath-signature,submit-paypath-work-study}.ts`,
`src/models/systems/kuali/save-separation-finalization.ts`,
`src/models/systems/onbase/upload-import.ts`,
`src/models/systems/servicenow/submit-inquiry.ts`, and
`src/models/systems/i9/{create-profile,create-remote-record}.ts`.

Separations reads the checklist, heading, employee and controls inside one Kuali Action dialog.
Only a single Task 1 instruction permits staging. Relay checks the same dialog, document, employee
and Save control at edit and click dispatch and before forwarding the request. The Save button
must retain its text and inline label. A name supplied by another element stops the click.
Task 2 requires independent review even when it shows
a transaction number and prior Task 1 values.

The employee search clears other criteria and verifies the employee ID and Equals before Search
and after each return from detail. A complete empty search proves absence. Filing also requires
a fresh Job Summary read for the employee and selected record on the termination effective date.
Automatic identity requires the same position on the separation and termination dates.
Manual identity skips Job Summary and leaves the position and status unconfirmed. Before filing,
one row for the typed employee and record must match the typed payroll title and department codes.
Relay checks the position and both codes again before staging. Only dated evidence establishes
HR status. Missing status alone does not stop filing.
Recovery uses the original employment checkpoint, including any manual assertion, and either
the original filing job or the recorded false condition for skipping that read. Missing evidence
keeps the filing parked. When both identity and filing were entered by hand, Relay checks the
job on the receipt date before matching the saved transaction for Kuali.
The filing probe holds Pending and Pushed Back actions on any date unless UCPath identifies a
hire, rehire or transfer. A readable different date needs no transaction job drill-in. An unreadable
date or an unknown action on the requested date stops filing. A same-date termination needs one
subject, the same transaction number, employee, record, position, effective date and both comments.
An inaccessible job form cannot prove a match. An uncertain submission stays parked.

The PayPath work-study probe and verifier fold the SS Smart HR transaction findings for the EID in
`src/rules/work-study/transaction-verdict.ts`. Before any Save the probe is absent only when no transaction of any
kind shows the effective date; any row on that date is unknown and the run refuses with nothing staged, so an
existing row is never taken as this person's filing. After Save and Submit the commit read-back and the verifier
take as proof the one filed work-study row now on that date and nothing else; two such rows are ambiguous, and any
other row on the date, a Denied, Error or Pushed Back row, or a capped or unreadable search is unknown and parks.
The driver checks the reviewed position number when it opens the record to stage and immediately before clicking
Save and Submit, after the final tab transition. An existing employee-and-date-only intent blocks a new Save for
that employee and date. An audited "Saved" recheck reconstructs the fenced target from retained checkpoint
records, including exact workbook replays, and invokes the saved-effect verifier. SS Smart HR findings do not
identify the reviewed position and fenced attempt, so even a matching row leaves the write parked for review.
Four facts behind both folds still need live proof. PayPath transactions must appear in the SS Smart HR
search with the expected Action label and start date, and the detail name must match the PayPath header name.
The PayPath Save-path anchors also need live proof.

Emergency Contact declares the full ordered demotion/addition plan under the OCR release. Its
probe checks the complete persisted protected set, and its key validates the raw desired contact
against the plan, including the exact approved address choice, both address lines and country.
A missing country or a plan that substitutes an inferred country refuses binding. The permanent key uses one SHA-256 digest of the employee and canonical
desired-effect identity. A separate address explicitly approved as United States retains the
existing key for the released US-address effect, so an unresolved historical Save still blocks
the equivalent effect. The key projection leaves the approved target, plan and proof intact.
Before staging and again inside the fence transaction, Relay checks attempting and parked contact
saves. A different key still blocks the same employee and contact. The hold and the explanation
use the exact person-name rule (`matchesExactPersonName`). Case, extra spaces, equivalent Unicode
spellings, family-name-first comma order and periods after initials do not distinguish contacts.
Relay also compares matching suffixes separately from the rest of the name. Jr, Sr, II, III and IV
may have a preceding comma or a final period. Relay treats V as a suffix only after a comma
on both names with at least two preceding words. Otherwise the original comparison still applies.
Accents and different or missing suffixes still matter. If no plan from the earlier attempt matches its key at the fence, Relay blocks the new
approval for any employee. Mark as failed leaves the save parked. A settled save releases this
hold. The normal contact plan still refuses conflicting details already present in UCPath.
When the saved set differs, the decision names only the changed fields or describes a missing,
duplicate or otherwise changed contact set.

Original and freshly read stable content must agree; observation timestamps do
not become transaction identity. The member authenticates the approved OCR record and native child
lineage before acquiring contacts.

Individual failed-member Retry authenticates the complete item/continuation write history and
any retained transaction mapping before enqueue. A committed or already-present effect, unresolved
natural key or UNKNOWN refuses another member attempt. A settled aggregate's original receipt is
materialized before replacement-dependency mutation; later accounting receives a new immutable
settlement and receipt. Parent Resume and accounting reuse cannot grant descendant mutation authority.
Direct aggregate-member Recover is refused; its operator entry is member Retry. Authenticated
parent-owned continuation recovery keeps its existing scope.

The contact-specific Save driver consumes its retained prepared plan once, checks the mutation
capability, and re-reads the complete staged set before Save. The production page adapter clicks only
when exactly one visible `[id="#ICSave"]` matches, then waits for the busy indicator to hide and the
page to reach `networkidle`. It reopens the contact editor by the retained EID, searches that EID,
checks the expected name, and reads the complete persisted contact set. The task derives proof from a
newer complete read matching the plan; the native sequencer still requires captures around the submit,
fences the attempt, and runs the mandatory independent `ucpath/verify-emergency-contact-plan` verifier
before settlement. Any uncertain post-fence outcome stays parked as `UNKNOWN` and cannot retry Save.

`createContactOperations` keeps its Save port optional. A composition without that port reports
`CONTACT_SAVE_UNAVAILABLE`; the production page adapter supplies it. Integration tests exercise the
member workflow definition against persistent synthetic contact state. Preview captures the original
and final prepared sets and creates no write intent, attempt, or confirmation.

No live Save has verified its success or error UI, settle behavior, persisted reload, `UNKNOWN`
handling, multi-row expansion, typing postbacks, or preservation of Address 3, County, and Same Phone
as Employee. The synthetic fixture proves adapter behavior, not live selector validity or these page
behaviors.

I-9 declarations live in `src/models/systems/i9/{create-profile,create-remote-record}.ts`.
Profile save and remote-record creation have separate intents and proofs. The profile key protects
unresolved attempts across email corrections. Fresh reuse of either saved effect requires an
independent Tracker probe that proves the current target and matches the retained proof. Remote mode
requires evidence from the saved record. When Tracker cannot verify that mode, fresh reuse and
creation refuse before any click. Both proof schemas reject reserved preview values. A duplicate
profile dialog leaves the save uncertain and held for review.

### Explicit repetition

A source-bound rerun can carry exact server-owned repeat authorization. Ordinary completed-proof reuse remains the behavior when that authorization is absent.

A one-time transaction declares `writeSafety.idempotency.repeat` as `"forbidden"`.
If the selected operation already has a verified receipt or confirmed presence, Rerun refuses a
second submission. The sequencer also rejects a matching repeat acknowledgment before it creates
an occurrence key or opens the browser. Original submissions, unchanged checkpoint replay and
parked-write recovery keep their existing checks.

`executeTransaction` checks the source warning set against the current node, task, system, natural-business-key digest, and completion evidence. Missing or stale acknowledgment refuses. A newly discovered relevant completion requires acknowledgment rather than silently becoming prior-work reuse.

Separations declares `emptySweepCorrection` for a corrected Employee ID after Job Summary failed
with `EMPLOYEE_NOT_FOUND` before any write attempt. Both runs must be Separations dry runs.
With no warning or durable intent, the preview can report an empty sweep only when the original
set and the live probe agree on the corrected ID, zero rows and the exact set digest. This
declaration has no effect on live write admission.

Interrupted Rerun and same-run Resume may carry authenticated continuation. The planner validates retained transaction inputs and exact
settlement proof before admission. For a continuation, the sequencer first reads that exact node through `readRunCheckpoint`, which authenticates
the durable owner, issuance, retained sources and checkpoint digest. Only a returned predecessor checkpoint
suppresses repeat authorization for that node. Own-run repeat checkpoints retain their occurrence key.
Predecessor replay still requires the current natural key's
settled durable proof, no unresolved sibling occurrence, and matching descriptor, implementation,
transaction, output and proof schemas. It returns the retained settlement without another probe,
prepare, submit, intent or checkpoint. Missing or unsupported continuation evidence grants no repeat
or replay authority; ordinary source-bound repetition keeps its existing consent checks.

`repeatOccurrenceKey` in `src/models/run/rerun.ts` derives one occurrence key from the business digest, consumed confirmation command, and transaction node. The intent retains its `occurrence` provenance. The sequencer queries all intents for the business digest and refuses a different unresolved occurrence. A new occurrence cannot bypass an `attempting`, `parked`, or other unresolved sibling.

A selected repeat reaches fresh prepare, binding, fence, commit, and verification. `isFreshOccurrenceProof` in `src/backend/runtime/gates/repeat-proof.ts` rejects an earlier receipt as proof of the new occurrence. Recovery and operator-requested rechecks apply the same check. Generic business-key absence cannot settle a repeat occurrence, and an old confirmation cannot authorize another click.

## Sequenced writes

`createWriteSequencer` owns the complete transaction. Its commit path checks both the caller's `dryRun` context and the durable run envelope before any fence or click.

| Stage | Enforcement | Failure boundary |
| --- | --- | --- |
| Resolve and probe | Parse frozen commit input, derive the key, inspect durable authority, and run the policy-controlled read probe | Invalid authority, an active competing owner, a parked key, and uncertain live evidence refuse before a click |
| Prepare | Acquire one exclusive transaction lease and stage the declared prepare task | Failed preparation releases the lease without creating a fence |
| Bind | Observe the prepared page and build `WriteBindingProof` | Missing, malformed, unreadable, or mismatched subject and missing staged-page identity refuse with zero fence and click |
| Fence | Check the monotonic probe-to-fence budget and CAS the intent and attempt into durable `attempting` | `StagedPageDiscardedError` or a lost fence prevents the click |
| Commit | Mint the capability for the fenced generation and binding digest, retain the lease after the fence, and invoke the commit callback | A settled callback failure becomes post-fence uncertainty; an unsettled callback remains owned |
| Verify | Parse commit output and run the completion contract's proof arm on the retained transaction page | Missing or invalid proof and every non-`present` saved-effect verdict park the write |
| Settle | Atomically commit operation authority, checkpoint, confirmation publication, timeline history, and the run transition | A failed transaction leaves no partial accepted settlement and parks the proven write `UNKNOWN` |

A competing fence winner can be reused only if it has settled `committed` or `observed-present` proof. An unresolved winner refuses another click.

Both fences check the run's worker and claim generation, then read the worker slot. For a
descendant run, the slot must be active and authenticate the descendant's home workflow.
The run must be running, have no requested cancellation or pause, and match the intent's run
attempt. The rule calls the current execution assertion last and maps typed execution loss to
`lost`. The SQLite adapter supplies these reads inside the fence transaction and rolls back the
fence savepoint on a lost claim.

### Probe policy and age

A transaction node requires `probePolicy` and positive `probeToFenceMaxMs`:

- `always` runs the live probe before each new write.
- `retries-and-recovery-only` can skip the live probe only for an unseen key on the initial ordinary attempt. Durable lookup remains mandatory. Existing intents, retries, recovery, and source-bound execution still require the relevant read.

The sequencer measures probe completion to fence with the injected monotonic clock. An expired budget discards the staged page without clicking. A preview has no fence and does not measure that budget.

### Binding the staged page

`observeStagedSubject` in `write-sequencer/write-staging.ts` observes the subject after preparation on the retained lease. `SubjectProofSchema` binds run, attempt, lease, task, staged page state, observation, and matching expected/observed identity digests.

Person binding normalizes the declared `eid` or `name` and requires exact equality. The commit contract selects the expected identity and observation. For example, UCPath termination binds the independently observed displayed name and Kuali finalization binds the displayed EID.

An unscoped commit requires a reviewed reason and a valid `UnscopedBindingProof`. The task-contract declaration and `src/models/write-safety/unscoped-commit.ts` own its admitted reasons. Artifact subject binding currently refuses before fencing because its observation arm is not implemented.

`mintMutationCapability` creates frozen objects registered in a module-private WeakSet. `assertMintedMutationCapability` rejects caller-created objects. The capability carries intent generation and binding digest. UCPath, Kuali, I-9, and OnBase check the minted capability before the protected action. Only the sequencer mints capabilities.

### Fenced callback lifetime and verification

After the durable fence, `withTransactionDriver` crosses `retainAfterFence()`, and its lease signal stops following the run's abort. Pause, Stop, shutdown and heartbeat loss cannot reach the commit, the after-submit capture, verification or settlement; only task deadlines bound them. A deadline requests cancellation but cannot prove the callback stopped. The sequencer waits for the callback's actual settlement before releasing its transaction page or parking. A callback that never settles remains process-owned with an `attempting` intent; process loss transfers responsibility to recovery.

Commit `recordData` batches are validated and timestamped at the call but delivered only after callback settlement. Fallible diagnostic delivery cannot interrupt fence-to-click. A task error remains primary when terminal observation delivery also fails.

`runMandatorySavedVerification` in `mandatory-saved-verification.ts` ensures a settled successful callback still reaches the saved-effect verifier when diagnostic delivery fails. Delivery failures are reported separately. A diagnostic program/schema failure remains a failure after verification. `completeProtectedWrite` settles validated proof before non-authoritative settled notifications.

Required captures follow the owned-run probe and prepare and surround submit. A failed post-submit capture
still reaches saved-effect verification, then refuses settlement and parks the original held attempt
even when proof is valid. Missing required capture cannot create a transaction checkpoint or
confirmed-operation history; resolution stays on the typed parked-write path.

Prepare tasks can await `ctx.captureScreenshot()` between browser steps. This uses the retained
session's required capture with the same run, node, attempt, configuration and sample labels.
The capability expires with the lease. Intermediate capture failure aborts prepare before the fence
on both the real and dry-run paths; it does not replace the sequencer's boundary captures.

Standalone recovery and held-only diagnostic checks open a durable recovery activity before their
read probe. It binds the exact run, attempt, trace, node, intent generation and original write attempt,
with actual start and end instants. Only that operation's live scope admits its action notes outside
the ordinary run window. Required probe captures bind the retained run and descriptor fingerprint.
The scope remains open until the actual callback settles, sessions close and the canonical action
notes drain in occurrence order. Notes retain their action timestamps; they do not rewrite run times
or grant submission, settlement or retry authority. Recovery records ordinary actions and captures
without invented attribution.
Cancellation and deadlines stop new action notes
while cleanup waits for the callback. The scope seals before its durable end append; a crash-open
record cannot reopen it. Start/end evidence is protected from ordinary timeline expiry. Failed open
records no recovery notes or captures, and activity, note or capture persistence failure refuses the
check or recovery rather than becoming an ordinary unknown probe result. This path persists directly
through native authority; ordinary worker logging retains its existing emergency fault spool.
Unproved browser or retained-configuration cleanup remains fatal to the worker control, including
when probe, note drain or activity-end persistence also fails. It cannot become a swallowed refusal.

`captureProof` in `write-sequencer/saved-effect-verification.ts` wraps verifier task lookup, input binding, span setup, execution, required step capture, verdict parsing, and proof parsing within `PostFenceWriteFailure`. `parkAfterFence` in `write-sequencer/write-settlement.ts` persists intent uncertainty before the executor returns `parked-write` and builds a cancelled-save proof. Its closed codes are `unknown`, `ambiguous`, `present-proof-invalid`, `binding-invalid`, and `operator-required`.

`settled-write-reuse.ts` checks retained checkpoint and intent identity before replay. When a new Start carries a completed step whose facts now derive another key, it checks linked earlier saves first, so an open one is named as the reason. `inline-write-recovery.ts` applies the retained probe and authorized absence checks for the current run and calls the private settlement module to record the durable outcome.

## Dry runs

`executeDryRun` admits only `dryRun: "stop-after-prepare"`. It performs durable-key lookup, retired-key refusal, and the same policy-controlled probe admission as a real write.

A settled prior transaction returns an `already-present` preview without staging or observing a subject. Otherwise it stages the page and observes the subject, then returns `TransactionDryRunPreview`. It does not mint a mutation capability, fence an intent, create a write attempt, invoke commit, invoke the post-commit verifier, or write a transaction checkpoint or confirmed-operation history.

`SchemaBoundEvidenceValueSchema` owns the durable transaction proof/output envelope. It retains
the protected-store and local test-data evidence grammar; admitted profile provenance belongs to
the run input and outer checkpoint. Transaction producers bind their parsed proof/output values
without copying run-input metadata into those nested envelopes. This keeps transaction-outcome,
local-preview and delegated-preview schema identities stable when a new run-input origin is
introduced. Existing result bytes, completion/dependency digests and receipt links remain intact.

`run-walk-transaction.ts` records each transaction preview and continues through the declared graph. A later form can consume a separately declared, labelled preview-only sample; dependent receipt/confirmation reads stay unavailable. Samples never become ordinary outputs, real transaction checkpoints or submit receipts. A live sequencer rejects preview scope, preview bindings and reserved sample values before probing, staging or fencing. Upstream task checkpoints, gate records, preview events, and terminal rehearsal evidence can still exist. A dry run is not a verified real write. Dry-run evidence accounting uses `writeIntents.countDryRunEvidenceByRun`, scoped to the run rather than global table counts.

The shared preview contract reserves `DRY_RUN_TRANSACTION_NUMBER` and the numeric
`DRY_RUN_I9_PROFILE_ID`. Numeric profile samples retain their producer and field labels and use
the same preview admission and real-write refusal as transaction-number samples. Numeric detection
matches a complete digit token, so an ordinary longer identifier containing the same digits is not a sample.

## 4. Crash recovery and UNKNOWN refusal

Controller crash reconciliation parks unfinished `attempting` intents for operator action before ordinary queue admission. [Execution and sessions](execution-and-sessions.md) describes that scheduling boundary and a cancelled run that stays cancelled.

A confirmed absence is stored in the same transaction as the new fence, so a crash before that fence leaves the original intent `parked` and the run waits for a new answer. A run stored by an earlier Relay version can hold a confirmed absence without a new fence. Crash recovery withdraws it through `withdrawAbsence`: the intent returns to `parked` with its original attempt, and the run waits for a new answer. The withdrawal requires the held runtime lifetime lock and a `retryable` intent, so no command or worker can use it and it cannot follow a new fence. An attempt settled as `safe-to-retry` cannot return to `parked`, so its run ends failed and the intent stays `retryable`. A requested stop ends either run as cancelled. Recovery refuses a run that holds more than one intent neither committed nor observed present, unless a requested stop can end it as cancelled. None of these paths submits or records a save. Each park appends its own `write-parked` event, so one generation can hold several. The run page takes the latest one, and refuses the section unless its time matches the park of the run and every event is native and belongs to the same run, attempt, trace, workflow and node.

A clean close accepts a `retryable` intent only after its run has ended, only under that exact run and run attempt, and only with the full stored proof. After **Not saved**, the proof is the audited answer and the evidence of the read that followed it. After an automatic check, it is the same settlement on the intent and its attempt, with distinct evidence. In both, the evidence names the same record and lies between the fence and the decision. Anything missing or different refuses the close. Account deletion applies the same absence check before draining work, when it resumes after an interruption and before erasing the store. A save left parked by **Mark as failed** still blocks deletion. Credential copies and manual storage upgrades still refuse a `retryable` intent.

Inline recovery of an attempting intent requires a current running claim and the original node, attempt and
binding proof. It rebuilds the checker input from retained run evidence, refuses dependency
evidence dated after the fence, and compares the result with the bound input before reading.
Each task or transaction prerequisite must be the exact checkpoint that the native timeline had last
recorded or replayed for that node in the original run and attempt when the fence was written.
A missing record, a replaced checkpoint or a replacement in the same instant as the fence parks the write.
A changed key on the same unresolved node refuses before staging. A positive
result settles the original attempt only with exact attribution, described below, while the claim is
still current. Every other read parks it. Once the write has parked, the typed operator path controls further checks and
retry decisions. A disconnected or possibly landed write callback does not itself authorize a
new session or another read.

### Attempt attribution

A present probe proves that a matching record exists. It does not prove which attempt made it.
Recovery settles a write only when one of these holds:

- The contract declares `writeSafety.attemptAttribution` and it returns `true` for the input, proof
  and original attempt. Declare it only when the target system returns evidence unique to the attempt.
  Matching values, times or a sole match are not attribution.
- The contract declares no attribution, the operator's audited Saved answer names one transaction ID and
  the verifier returns that same ID.
- The contract explicitly declares `writeSafety.savedRecovery` with complete and stable membership
  and a typed record identity. The operator answers Saved, and Relay's fresh read finds exactly one
  record matching what the original attempt tried to write.

When a contract declares attribution and the Saved answer names an ID, both must hold.

A present result under `resolve-write-absent` contradicts the operator and parks unless the contract
independently proves attribution to the original attempt.

The third case records the operator's confirmation. Relay proves matching membership and retains the
operator as the source of the confirmation. Its rules are:

- Both parts are required. The dashboard submits the served `answer-parked-write` Saved choice.
  Admission validates the current action, run version and occurrence, then derives
  `operatorConfirmedSaved: true` on the journaled `recheck-write`. The authenticated local dashboard
  session is the trust boundary. A direct authenticated request carrying this marker attests that
  the operator answered Saved for that exact occurrence. It attests neither the rendered dialog nor
  an external observation. A command without it is a plain check and never settles, even when it
  names a transaction ID.
- The read uses the commit input rebuilt from the original attempt. If the input cannot be rebuilt or
  differs, the write parks without a read. A delegated result must come from the run's authenticated
  delegation and must have settled before the fence.
  A branch dependency takes the arm that the original attempt ran. The fenced write proves its own arm.
  Otherwise exactly one arm must have a checkpoint from before the fence for the same run, attempt and
  contract. Every other arm must have an unconditional step that has no stored result from this run or
  an earlier one, because only such a step always records a checkpoint before the write. In all other
  cases the write parks. Not saved never uses a branch dependency: the write stays parked without a read.
- No match, several matches, or a partial, capped, conflicting or unreadable result parks.
- The first fence for an always-probed contract establishes that the pre-write read found absence.
  The pre-write reader refuses ambiguous and unknown results and admission records a present result
  without fencing, except for authorized repeats. Saved stays parked for authorized repeats,
  source-bound repeats, later generations and contracts that can skip the pre-write probe. The
  [Oath Upload ServiceNow inquiry](#oath-upload-servicenow-inquiry) settles a staff answer instead.
- `saved-answer-recovery.ts` compares the declared system, subject and record identity inside the
  settling transaction against settled intents and schema-parsed checkpoints across items and runs.
  An indistinguishable earlier record parks. The common settlement path also refuses later claims
  against an operator-confirmed record using the same declared proof identity. Stop, read-time run
  version, intent version, recheck identity, generation and claim are checked in the transaction.
- The outcome keeps `proofSource: "operator-attestation"` with the audited command. Receipts, reused
  receipts and checkpoint facts name the operator as the source. Reuse treats the write as completed.
- A write that takes a transaction ID refuses a Saved answer without one. A write parked by an
  earlier Relay build cannot be settled by Saved. It stays parked.
- When several steps of a workflow commit the same contract, the prepare path of the attempt names the
  step. No match, or more than one, is refused.
- A skipped operator gate has no result. After a Relay update with an unchanged workflow contract, the
  command accepts the original attempt's own `condition-false` step record for that gate, dated at or
  before the fence, and still evaluates the gate condition. Without that record, or when the attempt
  opened that gate, it refuses the answer, and the write stays parked. Mark as failed needs no such record.
- When a Relay update changed the workflow version, the run input or the saving step, Relay refuses Saved,
  Check again and Not saved with `invalid-state` and names the system to check. The write stays parked, and
  Mark as failed still ends the run. A moved record key, or a mismatch without a contract change, fails as an error.
  The run page still shows the save and its answers. A check that needs a running worker is unavailable for a
  save that no longer fits its workflow.

No current contract declares `attemptAttribution`, because no proof carries an identifier that Relay
issued to the attempt or recorded before the click. Without the operator's Saved answer, a present
recovery probe therefore parks for:

| Commit contract | Saved eligibility and identity |
| --- | --- |
| `servicenow/submit-inquiry` | Staff answer with an HRC ticket number, bound to the original attempt without a present read. See [Oath Upload ServiceNow inquiry](#oath-upload-servicenow-inquiry). |
| `ucpath/create-termination` | Exact transaction number, subject, employment record, position, effective date and both comment fields. |
| `ucpath/create-hire` | Complete stable hire findings, subject email and transaction ID. |
| `ucpath/submit-paypath-work-study` | Stays parked because the read does not identify the reviewed position. |
| `ucpath/delete-pending-terminations` | Stays parked because absence of selected rows is set evidence. |
| `ucpath/save-emergency-contact` | Complete persisted contact set, employee and matching contact effect. An indistinguishable prior effect keeps it parked. |
| `ucpath/save-oath-signature` | Complete persisted profile, employee and signature date. An indistinguishable earlier date keeps it parked. |
| `i9/create-profile` | Stays parked because search completeness and stable membership are unproved. |
| `i9/create-remote-record` | Stays parked because membership and remote mode are unproved. |
| `kuali/save-separation-finalization` | Exact action document, employee and finalization fields. |
| `onbase/upload-import` | Complete stable document census, employee, document ID and matching PDF digest. Another unresolved import for the same employee and page keeps the write parked. |

An unreadable OnBase repeat still holds Saved unless its original import identifies a different employee.

An audited answer to a parked save supersedes an earlier Stop on that run. A parent can finish
cancelling after the answered child settles. A member under a stopped cascade
keeps the save receipt and ends cancelled when it reaches a new delegation. The stopped batch
opens no new OnBase filing. Under a stopped cascade, **Not saved** settles the proved absence in the
same transaction as the Stop and submits nothing again: the intent stays `retryable` with its evidence
and the run ends cancelled. Relay checks for the Stop after the read and again inside the fence
transaction. An `independent` delegation below the stopped run ends the cascade, so its writes may
still be filed again. The operator's Retry of a finished filing is a new authorization and still files. If sign-out stops a recheck before the read settles,
Relay returns the save to its waiting state for another answer.

**Cancel run** ends a run waiting on a parked save. The original attempt and intent stay
unchanged. Logs show **Run cancelled** and **Save unclear**. **Mark as failed** ends the run
with a permanent hold. Only Cancelled runs keep the save question after they end.

An unread answer on a cancelled run counts as worker demand for that run’s home workflow.
The command that records the answer, process capacity and startup restore all use that demand,
so a worker wakes or starts the same way an answer on an open run does. The worker request
deadline starts when the read starts, at the recorded start of that read. An unread answer
does not expire. While the answer is unread, Logs show it as sent and refuse a second answer.

A worker checks one answer against the run, attempt, generation, intent and digest recorded with
the answer, and against the command, audit and node. A later rename does not change that claim.
It can only read. **Saved** requires the operator's confirmation and a fresh matching
read. **Not saved** requires the same absence proof as on an open run. It makes the intent
retryable without starting a submission. A lost worker or an inconclusive read leaves the question
open. A stored answer whose inputs cannot be rebuilt ends that read, leaves the save unclear, and
the worker goes on. The question opens again and a new answer is accepted.
**Check again** alone cannot settle the save. The recovery event records the settlement
in the transaction that changes the intent. Logs show the answer and its time. The original
receipt keeps its warning. Relay verifies it against the original attempt and the authenticated
settlement, checking every retained generation if another run has since acquired the intent.

If two runs of the same item have parked saves, answer each one separately. Even after a proved
absence, the other save still blocks submission. An older build's absence cannot release a hold.
Check the system by hand and choose **Mark as failed** on the waiting run.

While a worker acts on **Not saved**, Relay accepts Stop until the new save starts.
It checks for Stop inside the fence transaction before storing the absence. It submits nothing
and stores no absence. The save waits again with "The run stopped before saving again. Answer again
to check it." A later answer supersedes that Stop. A queued answer or a worker acting on **Saved**
or **Check again** still blocks Stop.

A Stop of a batch follows the same rule for each member. A member that is acting on **Not saved**
waits again and needs one more answer before the batch can end. **Not saved** then stores the
absence, files nothing and ends the member as cancelled. **Saved** settles the save with its receipt,
and the member opens no new filing. If any member holds a parked save outside this exception, Relay refuses the
Stop of the batch.

A Retry replacement of a delegated run can wait for an answer too. The answer sets the step where the
run resumes. Relay accepts that step only when an applied save answer or gate answer for the same run
proves it, and refuses the replacement otherwise.

The hire read does not check the pay rate or compare the transaction action with the hire mode.
When an exact termination number settles, the receipt still treats it as an independent read-back.
The earlier-observation checkpoint scan runs inside the settlement transaction, so more retained history can lengthen the write lock.

### Stop during reuse

Recording a reused write reads Stop inside the same authority transaction as its checkpoint. A Stop
refuses with the `invalid-state` lifecycle refusal, and the run then settles as cancelled. Replaying a
checkpoint checks Stop after the presence read and writes nothing. A Stop that lands later is refused
at the next step transition or write fence.

Worker Remove and Retry control a worker process and its browser custody. Neither command supplies
resolution evidence for a write. The parked-write commands retain that authority.

An operator can start a fresh run from a failed, interrupted or cancelled run with a parked save.
Rerun leaves the original intent and attempt intact. The new run can read. Before the first
external write, including a delete or a pending termination sweep, `checkEarlierSaves` in
`src/backend/storage/sqlite/earlier-save.ts` checks attempting and parked saves. For either I-9 step,
it looks up open saves by linked run, including earlier retryable saves. Relay stops with
`EARLIER_SAVE_UNRESOLVED` when a blocking save belongs to:

- another run of the same workflow and item
- a run in the new run's Rerun source chain, including batch parents and their sources
- another run of an item found in that chain
- another Rerun of a source in that chain, even with a different item
- a batch member whose batch, or a source of it, is in that chain
- a run linked through another run of one of these items: Relay follows that run's sources and the
  runs started from it by Rerun or Retry, and the same links of every run of each item it finds, for
  the new run and for the run with the save. A deleted run counts too, because its deletion record
  keeps the run it was started from

The I-9 steps follow these links to find which runs to check. Other steps follow them only while
a save is unresolved. Relay reads the source, workflow and item of live successors once per workflow.
For I-9 it also checks deletion records with a source run in that workflow, so deleting a Rerun
cannot hide its save or a later save on the corrected item. Relay never follows
the batch of such another run, so people who only share a batch or document do not stop each other. Runs
under the same batch parent stop each other only for
the same item. A changed item, a corrected date or consent to repeat a completed step cannot bypass
the check.

The check applies to Rerun, ordinary Start and transaction previews. It runs again when Relay takes
the write fence, so the later of two saves that start together stops. It also runs after a Not saved
answer. The run then stays parked, and its card links the run with the other save. Once every
outstanding save has settled, the usual submission rules still apply, including the permanent key check.

If a source in the new run's chain was deleted, Relay stops with `EARLIER_RUN_DELETED` and the operator
starts a new run. If a source is missing without a deletion record, Relay stops with `RUN_CONTINUATION_REFUSED`.
A linked unresolved save takes precedence and is named instead.

Relay refuses to delete a run with `RUN_DELETE_SAVE_UNRESOLVED` while the same check links that run, or
a run below it, to an unresolved save. The deletion and the check share one transaction. Before a save
starts, a linking run can be deleted. Its record then carries the link.

If reading earlier saves fails during admission, preview or the fence check, Relay stops with
`EARLIER_HIRE_UNREADABLE` for a hire or `EARLIER_SAVE_UNREADABLE` for another write. It keeps a
validated intent ID when available and discards the decoder message and cause. A damaged parked
or attempting save can therefore stop a different item before Relay compares the two.
The first checkpoint read uses the same refusal, including for a source-bound start or a continuation.
If damaged continuation evidence also prevents Relay from checking which saves settled, the failure
shows an unknown write state. Once Relay proves the checkpoint belongs to the run or verifies it
against the continuation, the run keeps the exact validation error for the stored transaction outcome.
If the store detects a malformed write intent or attempt while committing the queue entry, it
rolls back the entry and reports a fixed integrity error without the damaged text or its cause.
In that case there is no new run to show in Logs.

For all writes, a foreign attempt takes priority over a parked save, including on sibling and retired
keys. Run Detail checks the linked set again. It links the run when readable and withholds Retry while
a save may still be in progress. For a terminal or absent owner it directs the operator to finish the
record in the target system. A live parked save still offers the answer path. Missing records, broken
links and unreadable owners block Retry. A deleted owner has no link. A settled non-hire keeps the
usual Retry checks. For an uncertain save whose run was deleted, ask support to check the save.

The linked-run check compares runs and items:

- An ordinary Start with another item for the same person passes this check if no stored run links the
  two items. Hires also have a separate check for the same person.
- Two items are not linked when their only connection is the batch of another run of a found item.
- Two items stay unlinked when every run of a connecting third item has been deleted, because the
  successor read uses the live workflow runs.
- Two batches are not linked through a child run that ran under both, for example the same I-9 lookup
  after an Onboarding start with a corrected email.
- Deletion records written before Relay kept the starting run name no source. If such a record is the only
  link between an unresolved save and the new run, the save is not found.
- A backup restored into a store that holds no save, deletion, generated file or held session can drop
  runs created after that backup, and their links with them. In every other store Relay refuses a restore
  that loses a run or a deletion record.

An UNKNOWN submission keeps its fence until typed positive or permitted negative evidence
settles that exact generation. Starting a run grants no permission to repeat the save.

## 4.1 Parked-write resolution

Dashboard composition uses the readable workflow registry for `recheck-write`,
`resolve-write-absent`, and `fail-read-back` on stored runs, including child-only workflows.
Direct Start planning uses `SERVER_REGISTRY`.

The command kernel accepts `recheck-write` and `resolve-write-absent` only for the current `parked-write` run and `parked` intent. Both bind run version, intent ID, generation, original attempt ID, binding digest, and `occurrenceKeyDigest`. A stale request or mismatched target changes nothing. No command accepts operator-supplied completion proof.
The dashboard's `check-parked-write` command uses an existing idle worker's control journal and session owner for a registered target-system read. Admission binds the installation, profile, operator, worker lifetime and control revision, run version, original intent generation and attempt, node, binding and occurrence digest. The service rechecks retained write authority after reading and closes its sessions before acknowledging. A deadline or unproved closure retains uncertainty. All results leave the run and intent parked, and absence never invokes the confirmed-absent or recovery path.

UCPath termination checks invoke `ucpath/read-transaction-findings` with the re-derived approved subject. The journal retains its exact schema-bound rows, Requested text and completeness, together with descriptor/implementation/claim identity and the closed recovery activity. The acknowledgement digest binds that evidence to its original target. Run Detail verifies those links, the digest and the subject before showing the table. If only the implementation fingerprint changed, the findings are unavailable and the operator can still mark the run as failed. Pending selector provenance keeps the held status UNKNOWN and resolution authority false, including an empty or capped scan. This recovery-only read records native activity notes without inventing a workflow invocation. Other supported write families retain their registered idempotency verdict; a matching target state without original-attempt attribution is ambiguous.

The check retains its actual registered task callback across task deadlines and command cancellation. Browser closure does not prove that callback exited: the worker control and retained configuration remain owned until callback settlement, including after a failed close. Expired or cancelled checks cannot publish late success.

`createWriteResolutionExecutor` provides two arms:

- `recheck-write` records an audited request on the parked intent and queues the same run at its transaction node. The lifecycle continuation requires that exact command and node. It stamps the run with the time of the answer, so the stored run matches the audited one. The worker performs a read-only check before prepare, staging, fencing, or clicking. It uses the idempotency probe by default and the saved-effect verifier for PayPath or an exact termination transaction. For a Saved answer, attributed present proof settles the intent with `proofSource: "recovery-probe"` and a confirmed match settles it with `proofSource: "operator-attestation"`. Settlement writes the checkpoint and confirmation history atomically, and continues the run. Absent, ambiguous, unknown, throwing, or invalid proof clears the request and returns the run to `parked-write` with a renewed code, message, and time. This path never authorizes retry, including contracts with stabilized negative recovery.
- When the contract allows absence recovery, `resolve-write-absent` records the operator's request and keeps the original intent parked while the worker reads the target. Proof attributed to the original attempt settles the original generation. An unattributed match keeps it parked. Before the read, the worker rebuilds the commit input from the checkpoints the original attempt had recorded at its fence and compares it with the current input. It rebuilds and compares the prepare input in the same way. A substituted, missing or changed prerequisite keeps the write parked without a read. Earlier saves, child runs and gate results of the run are read from their recorded evidence and never repeated. Only a read runs again: when it is `always-rerun`, when its record is too old, or when it uses a result that was read again. A later branch or condition must still give the recorded choice, and the original output must still produce the same commit input. A read that fails keeps the write parked and asks the operator to try again. Missing, damaged or changed evidence keeps it parked and names the system in which to finish the record. A direct branch or child-run prerequisite cannot be rebuilt, so that write also stays parked. Unless the step declares `onAbsence: "stay-parked"`, fresh absence for the exact key permits the build that queued the run to prepare, observe and fence a new generation. The absence settlement and the new fence commit in one transaction. If the new save cannot start before that fence, the write stays parked with its original attempt and accepts another answer. After a pause, the resumed run reads the target again. After a Relay update, absence keeps the write parked. An inconclusive read keeps the write parked.

A commit with `writeSafety.idempotency.recoveryAbsence.kind` set to `unprovable` can use an empty form
to start its first attempt. Once a write has been attempted, the same form cannot prove that it failed.
Relay hides the absence action and rejects the command with the contract's reason. Queued checks and
repeated negative reads leave the write parked. A prior absence settlement cannot authorize another
attempt under this policy. A recheck with exact attribution can still confirm the original write.

A transaction node can declare `onAbsence: "stay-parked"` when its contract allows absence recovery but
the step must not write twice. Not saved then reads the target and the write stays parked on every
build. A `retryable` intent stored earlier cannot start another attempt for that step. Relay offers no
Not saved choice for it. Both UCPath hire steps, the I-9 profile save and the remote I-9 record
submission declare it. An empty search cannot prove that the first save failed.

Before either I-9 save, Relay also checks for an earlier I-9 save or hire that an operator
marked absent in an older build. The same item and Rerun checks apply even if a corrected name
changes the profile key. Relay repeats the check inside the fence transaction.

`ucpath/create-hire` has a `oneOpenWrite` policy for hires of the same person. The same write key is never
submitted again, also after an acknowledged repeat warning. Another hire save of the person refuses Submit:

- While it is attempting, parked or retryable, including after Mark as failed, the refusal is `EARLIER_SAVE_UNRESOLVED`.
- Once it is committed or observed present, the refusal is `EARLIER_SAVE_NOT_REVIEWED`, unless the operator
  reviewed its transaction ID in the current review or in approved evidence retained for recovery.
  A saved hire without a readable transaction ID cannot get review credit.

Both identify the earlier save and link its run when available. Preview and normal admission check other
hires even when the same key has a saved result. Another run's attempt and a retryable hire on the same
key also identify the blocking save. A parked recheck skips normal admission.
The check inside the fence transaction decides between competing runs.

The same person means the same Employee ID, SSN or email, or the same birth date with the same first and
last name. While the earlier hire is unresolved, an equal birth date alone is enough. After a saved hire, an equal
birth date with an equal first or last name is enough. These values come from the
earlier run's `write-plan` checkpoint and, for a saved hire, its proof. When no matching plan has valid comparison
fields, an equal email in the write key or an equal subject name digest also blocks Submit, even with a saved proof.
A save with no usable comparison blocks Submit. The plan query selects only the earlier run's
`write-plan` rows for that attempt. Listing recorded UCPath saves also verifies their publications,
including committed attempts and transaction checkpoints, before filtering by task or person.
Damage there can stop an unrelated hire. Relay records `EARLIER_HIRE_UNREADABLE` with fixed text
and the intent ID when known and valid. The failure carries no exception details. Support must repair
the history before the operator starts this hire again.

The review includes transactions with a different date or position that share a candidate Employee ID, email
or birth date. The dashboard sends the choice, optional candidate and version. The server adds the transaction
IDs from the stored review. At settlement the gate requires those IDs once each in display order. An empty
review grants no credit. Missing or unreadable evidence blocks approval. Recovery can reuse an approved
answer with its retained evidence. It does not repeat the settlement check or grant credit for later findings.

When the exact target is missing, another matching transaction outside the review prevents an absent result
and a new Submit. The write plan and probe report `TRANSACTION_NOT_REVIEWED`. On a parked hire, this
keeps the hire parked. The probe can still confirm an exact target alongside another transaction.

These cases remain open:

- Relay can miss an outside hire that the UCPath search omits or that someone enters between the last scan and Submit.
- An unresolved hire reads as another person when birth date and email were both corrected and no SSN or
  Employee ID is shared. Without its checkpoint, a different email and a different form of the name are enough.
- A saved hire reads as another person when email was corrected, no SSN or Employee ID is shared, and either the
  birth date or both the first and last name changed too.
- Deleting the earlier run removes its SSN and stored name. The key email, attempt's name digest and saved proof
  still count. If the email and name digest differ and the proof does not match, a shared SSN alone cannot block
  Submit. A hire found in UCPath has no SSN or attempt digest to compare.

Queue withholds Retry for a failure naming an earlier hire. Other rows look up only the named save
and its owner. Open the run for the full comparison.

Run Detail checks linked saves and matching hires again, even after the named save settles. It counts
each intent ID once. A possible Submit takes priority. A nonterminal owner of an attempting save means
wait, even if no worker is known to be active. A terminal or absent owner rules out a pending Submit.
If the owner cannot be checked, ask support. A deleted run has no link, but its saved hire still counts.

Several saves can match different parts of the same input. Without the failed run's plan, any recorded
hire may match. In either case Relay withholds Retry and asks the operator to check every possible save
in UCPath first. Resolve each unclear result and confirm that the intended hire is distinct and missing.
Unreadable history requires support to repair it.

Only a complete comparison with one possible save gives advice about that pair. Check both people in
UCPath and answer the earlier unclear save if they match. After Mark as failed, Relay cannot submit
that hire again. If the search omits a saved hire, check the earlier transaction directly in UCPath.
File by hand only for a different, unsaved hire with no earlier save still open.

For a receipt recheck, or a Not saved answer behind an earlier save, child run or branch, the planner reads the native checkpoint history up to the original park.
After pause and resume, continuation validation still applies. Only steps before the parked transaction
can replay as prerequisites. The transaction checks its receipt and later steps follow normal admission.
The planner uses only records available before the fence and evaluates branches from those records.
A recovered run can use an approval only from its validated continuation, with compatible
input and the original gate evidence. An operator gate needs the matching applied command,
actor and result. Its audit must name the original gate and run and advance only that gate
from the parked version to the next version. Workbook choices also need a completed selection.
An intermediate row choice cannot authorize replay.
Every gate needs its native resolution event and the corresponding lifecycle command and audit
that queued the original run at that next version. A recovery run cannot supply its own resume
as evidence for an inherited gate.
A source gate needs the declared provider and attempt, with the same correlation key and
digest derived from the run input and dependency outputs. The provider, source event ID,
original run, gate and parked version identify the native resolution event. Its workflow,
attempt, trace, timestamps and result hash must match the original settlement. A rewritten
checkpoint fingerprint alone cannot authorize a probe. Neither resolver can stand in for the other.
An earlier transaction needs this run's committed proof for the same step and permanent key.
A completed child needs the original manifest, ordered membership and terminal evidence.
The worker verifies the child plan without admitting children. It never runs an earlier task
or submission to fill a gap. If a prerequisite fails verification, the same worker releases
the checked request and parks the original attempt for a fresh operator decision.
The same rule covers refusal during target admission while the claim, intent and request
are still unchanged. A committed receipt cannot return to this hold.
After confirmation, an operator gate may reuse the settled write only when the gate or
its dependent resume step requires it. If the recovered write bound its key from an
`always-rerun` read, the planner verifies that key against the original read alone.
The native record must precede the matching park, fall at or before the fence and agree
with the retained checkpoint for that run and attempt. Missing or conflicting evidence
blocks the resume. The worker runs the read again for later steps, even within its
freshness limit. A stale checkpoint still blocks a dependent submission.
After a Saved answer or Check again, a stale checkpoint blocks a later save only through a path
that has no write retained by the recheck. Reads used only by those writes do not block it.
Once the check confirms the save, the worker repeats each expired read that a later save needs, before any later step starts.
The new result must match the one the save was filed with, apart from when it was read. If it differs or the
read fails, the run fails and no later save starts. The confirmed save stays committed and is not sent again.
Later steps keep their usual admission checks.

Mark as failed sends `fail-read-back` for any waiting save. The operator is its only source. The command
binds the exact run version, intent, generation and attempt, and Relay refuses it while a worker holds the
run, another answer is queued or a `check-parked-write` read is still running. A check without a result
stops blocking after the worker request deadline. The first recorded action wins; the later one is refused.
The command records the ending on the parked intent and queues the run. The next worker claim that finds
this exact recorded ending completes the run as failed in the same transaction. It compares no build or
workflow contract, binds no input, reads no target and opens no session, so it also ends a run whose
workflow changed in a Relay update. Every other run, including one with a Saved or Not saved answer, keeps
those checks. The intent stays `parked` with its original attempt, and the failure record keeps the write
state `unknown` with the original authority reason. The command audit names the operator and time.

Stop and any later answer are refused once the ending is recorded. A run paused by the operator or by sign-out stays paused
until Resume; a run Relay paused for closing resumes at the next start only to complete this ending. A
crash before the ending commits leaves the run queued with the ending recorded. Between the command and the
claim, a clean close accepts a paused run with Mark as failed, Saved or Not saved only when the command,
its audit, the queued transition and the original attempt prove the exact answer on the current save.
To close or automatically resume a run paused for shutdown, Relay checks the latest answer for that
run and attempt. A competing answer at the same or a later run version blocks that check unless its
audit matches the stored command outcome and proves a refusal or conflict. A same-version, later or
unversioned competing save transition blocks close and startup resume even when its answer
command and audit are missing. Check again supersedes earlier answers but cannot authorize a close. If another attempting, parked or retryable save names
the same attempt, Relay refuses to close and leaves the answered run paused at startup.
When the original Submit was interrupted, Resume checks the crash record against the worker,
claim generation and original parked attempt. A later interrupted check has its own recovery record.
Manual Resume, delegated Resume and worker claims also require a current answer with one owner.
The claim check applies even if Relay stopped before recording a shutdown pause.
Mark as failed ends the run. Saved and Not saved keep their usual read and recovery rules.
If the Mark as failed audit fails authentication, Relay refuses to open the store. The start failure names the
run only when the audit's request and its saved write name the same run. When the damage appears while the store
is open, the close checks refuse shutdown, sign-out and account deletion. Quit, also with a Mac update waiting,
and account deletion name the run if the audit still reads as an applied Mark as failed for that run and save.
Other damage to the audit refuses the close without a run name. Quit anyway stops Relay, but the close is still
refused, nothing is recorded as clean and the save stays as it is.
A worker skips a queued run if the Mark as failed audit fails authentication, the transition is missing or the
stored save differs from the audit. If the link is missing or points elsewhere, Relay checks the applied command
for that run, write attempt and generation. The Queue shows the damaged record under Needs you. The run stays queued
without asking for a worker. Stop and Cancel refuse it because the save is unresolved. Resume names the run and refuses it;
resuming its batch leaves it paused. If startup finds this damage while resuming runs after the store
opens, Relay leaves that run paused and resumes the other eligible runs.
Anything missing or different refuses the close. Once Mark as failed ends the run, a clean close accepts its
unresolved intent only with this command, its audit and the matching failure record. Sign-out still
requires settled writes, so the unresolved intent refuses it. A batch member that ends this way counts as
failed for its batch. The run cannot be recovered, rerun or deleted,
and its row offers none of those actions. A retry or a later run for the same
record stops at the unresolved save, and its failure record keeps that intent's ID. A run whose workflow is no longer registered cannot be marked as failed.

A recheck optionally accepts `transactionId` only when the completion verifier is `ucpath/verify-termination`.
That verifier reads the complete employee search and checks same-date details before filtering
by the requested transaction ID. Proof must match the requested transaction ID and the permanent
key's subject and effective date. A missing or mismatched record stays parked.

`requestRecheck`, `parkRecheck`, `commitRecheckedParkedWrite`, and `settleResolvedParkedAbsence`
in `authority-database.ts` enforce intent CAS and authenticated command/audit identity. Recheck
settlement also requires the current running worker claim, the observed run version, and no Stop
request. The original parked browser attempt remains immutable. The recheck request audit and
settled intent authenticate confirmation history and canonical receipts through the `recovery-probe`
or `operator-attestation` proof source.

Before a worker claims a queued save, Relay verifies that the latest applied answer belongs to
that run, save and attempt alone. The attempt ID and generation must match the newest attempt
for that save, even if no one has answered the newer attempt. The command that queued the run
must have succeeded with the exact outcome in its audit. Relay checks the command journal in insertion order because
Check again can leave the run version unchanged. A pause or restart gives an older answer no
new authority. Missing, damaged, superseded or shared proof blocks the claim and Resume.
After a fresh read finds no save, Relay checks the answer again in the transaction that records
absence and fences the next attempt. A conflicting Check again during preparation blocks that fence.
Relay keeps the original evidence and directs the operator to ask support to check the record
without saving again.

A lost or crashed recheck claim returns claimed, validating, or running execution to `parked-write`; the intent remains parked and its request is cleared. A fresh operator command is required to check again.
An [interrupted Check](execution-and-sessions.md#113-capacity-for-a-submitted-start) supplies no
evidence of presence or absence. A completed probe and preparation followed by
a commit start before the fence cannot authorize another save. A pending Pause stays
in effect across a worker park, worker loss and a fresh answer until the operator chooses Resume.
Restoring the hold keeps the original attempt and requires a fresh operator answer.

`requireWriteResolutionBinding` checks the consumed semantic surface. Exact contract-closure identity is sufficient. When the closure changes, the module checks workflow identity, descriptor version, transaction node, canonical-input schema, re-derived permanent key, and retained binding identity. Missing evidence, schema failure, and key drift remain distinct refusal categories. There is no force or waiver arm. Settling an intent does not re-plan its run onto a changed descriptor.

`run-lifecycle-commands.ts` refuses generic retry for parked writes. Direct Cancel can end the run
waiting on its own save. A parked save still blocks a cascade unless [a worker is acting on **Not saved**](#attempt-attribution).
An `attempting` intent without a live claim blocks cancellation. A run Cancel (Stop) over a claimed `attempting` intent only marks the cascade cancel-requested: that write finishes and settles once, then its run ends cancelled at its next boundary and the cascade settles after it; the settled write is never repeated.

Emergency Contact permits versioned Retry on the current OnBase filing after both the member and the
batch have finished or settled after an operator Stop. Admission authenticates the approved record,
the member's committed UCPath Save and a filing failure before Import. A safely stopped filing
successor still requires a retained earlier failure. Any Import fence in the filing history,
an incompatible runtime configuration or a preview blocks this Retry.

Retry writes one OnBase successor in the original filing slot. The settled member, batch and any
issued receipts keep their recorded results. Worker claim authenticates the journaled scope against
the retained settlements. Stop on the successor uses the normal Import fence and UNKNOWN rules.

## 6. Settlement, history, and evidence receipts

`executeSequencedWriteCommit` composes one authority transaction around current claim validation, write settlement, and the lifecycle transition. `AuthorityDatabase.commitWriteAttempt` verifies the exact checkpoint output and confirmation instant, run/attempt/claim ownership, intent generation, attempt state, and fenced transaction identity.

The transaction stores the committed intent and attempt, the schema-bound `TransactionOutcome` checkpoint, a confirmation publication, and an `operation-confirmed` timeline event. It verifies lossless reconstruction of ledger and terminal-span facts before returning. Current storage does not use an operation outbox or a ledger-file projector.

`TransactionOutcomeSchema` distinguishes `committed` from `already-present`. It carries proof and output with their own schema hashes. A transaction checkpoint stores the outcome envelope's schema hash, not the bare output hash. The executor reads the exact durable checkpoint back and refuses a missing or mismatched row instead of inventing one from the sequencer result.

`reconstructConfirmedOperation` authenticates history through retained operation, attempt, checkpoint, and publication evidence. `createTransactionHistory` uses one SQLite read snapshot for Activity and explicit exports. It checks owner identity, authenticated deletion where needed, selection completeness, and unique operation/generation identities. Rows retain system, actor, instance, business identity, binding digest, proof source, completion kind, and fence/confirmation times. A prior-work probe is not an automation submission.

Confirmed-operation history is exempt from ordinary timeline expiry. Authorized deletion is governed by `native-run-deletion.ts` and database deletion triggers. Shared evidence remains while a retained consumer needs it; deleting a run cannot release an unresolved fence or manufacture retry authority.

`createReceiptService` reads immutable terminal result or failure, authenticated checkpoints, intents and attempts, and durable gate results. `deriveRunEvidenceReceipt` validates those authorities against the descriptor before composing a receipt. A settled transaction checkpoint without its required intent or proof schema refuses derivation. A terminal label, browser success message, typed transaction number, or log event alone cannot prove a write.

A live probe can establish that the effect was already present before an attempt. That permanent
observation has no run ID. When a transaction checkpoint reports this outcome without a run-owned
intent or an explicit reuse link, the receipt binds the original input, cited checkpoints and gate
answers to the transaction key. It requires exactly one matching observation for the same workflow,
item, task and proof. Missing or ambiguous evidence stops the receipt. No write attempt is created.

When a run settles a committed write as already present, its checkpoint output digest binds the original intent and confirmation publication IDs. The receipt reader follows that citation to recover the original completion kind after descriptor drift. A historical receipt that needs the citation refuses if it is missing or cannot be authenticated.

An omitted transaction step produces no transaction outcome or write evidence. An operator-asserted transaction number remains an assertion. It cannot be promoted into a claim that this automation submitted it.

`saved-effect-verification.ts` delivers the optional saved-effect callback after verification.
`write-sequencer.ts` delivers the optional durable-commit callback after settlement with the intent, confirmation time,
and proof digest, and exports the cancelled-save proof services. A delivery failure cannot undo durable write completion.

## Separation write protections

### 14.4 Identity gate

`match-identity.ts`, `verifyIdentityApproval`, and the registered graph distinguish independently supplied EIDs from name resolution:

- `document-eid` and `canonical-eid` require an exact UCPath actual-detail read-back and coherent declared origin. They produce `machine-verification` without a gate result.
- `name-resolved` and `operator-entered` require the operator's identity gate result even when similarity is high. The comparison derives `approvalRequired` for these two origins, and every identity gate tests that fact.
- The optional `operatorEmployeeId` run input is entered only through the declared Job Summary not-found action in Logs. It is absent from start and rerun forms. The action plans a source-version-bound rerun changing only that field, preserving execution options, omissions and private retained input. The entered EID is read exactly in UCPath; the original document EID text or absence remains unchanged in the identity packet. It never becomes a document EID or a machine-verified canonical EID.

### 14.5 Identity authority and approval evidence

The post-gate task verifies the packet digest, approved EID membership, and `chosenFrom` label. It refuses an EID the packet never showed. A document-EID or independently supplied canonical-EID packet cannot consume an operator result. An operator-entered EID cannot proceed without one. Failure correction provenance retains the source run, version, failure ID and input field in the rerun plan and consumed run authorization. The entered EID is classified as a direct identifier; its identity origin and approval requirement are decision facts in receipts and evidence. Rejection is a failed identity verification and cannot reach a write.

`identity-evidence.ts` produces the decision packet, disagreements-first comparisons, and persisted risk `approvalShape`, including `type-the-eid`. The served review names exactly one person. When the packet lists any other set of approvable EIDs, the review is unavailable and takes no answer. Disagreeing fields make the served approval confirmation destructive. The served review carries only display text, masked Employee IDs and opaque gate and person refs; the packet, its digest, the result schema hash and node ids stay server-side. The dashboard answers with `answer-identity-gate`, and command ingress resolves its refs against the run's current evidence into the canonical `resolve-gate`, refusing a stale ref. This presentation does not change the canonical packet, approved subject, schema bindings or evidence digest, and requires a fresh operator confirmation. The packet includes the write plan from `write-plan.ts`; its digest binds the planned values as well as identity. New timekeeper inputs bind the admitted profile ID and session epoch in this packet and its digest; caller-supplied names are refused. Kuali receives the exact full display name, including interior accented letters and the combined 129-character profile limit. The shared name validator rejects controls, line separators and padding; it never truncates or transliterates. Staging and save payload checks retain exact readback equality, so an external rejection cannot substitute a different name. Historical protected-store bindings remain immutable evidence. Rerun captures the currently admitted profile identity, while continuation of an existing run preserves its original write evidence.

The actual `IdentityApprovalResultSchema` carries the decision, selected EID, choice origin, and evidence digest, or a rejection reason. Actor and instant come from the durable `GateResultRecord` written by the command kernel. Approval cannot be inferred from a browser observation. Fresh staged-page binding remains required in both identity branches.

### 14.6 Approval ceremony risks

Risk 1 is a client that approves a person the review did not name. `src/dashboard/app/commands/command-compose-gate.ts` approves the one served person and refuses a review that does not name exactly one. Operator-entered EIDs use the same review as name-resolved identities: UCPath's returned person is shown before approval, with no write before the gate is resolved. The dashboard serves and composes approvals only; it offers no rejection. Only the operator's decision is composed locally; the EID origin and evidence digest come from the served packet.

`src/rules/separations/identity-approval.ts` remains the authority: an unshown EID, changed evidence digest, contradictory origin, rejection, or missing required approval refuses before a write. Fresh page binding separately prevents an approved person from being replaced by a different staged subject.

### UCPath termination and pending sweep

`smart-hr-operation.ts` stages the wizard and allows only Save and Submit at commit. `UcpathTerminationProofSchema` requires the transaction identity and admissible approval status alongside the exact subject and effective date. A `T…` number or a pre-submit `NEW` value alone is not proof.

The wizard checks the Employee ID input, record and effective date after lookup, before filling
the form and at Submit. The input does not independently identify the resolved person. Job Summary
and the saved transaction detail supply position evidence. No wizard position field is verified.

The pending sweep is a separate transaction before filing. It admits only the observed complete eligible/protected set. Eligible rows are Pending or Pushed Back termination rows. The v2 key digests stable transaction ID, EID, action, status, date, and normalized name in both partitions.

Transactions in Progress has no verified stable ID that links a row to the transaction detail.
Relay leaves every checkbox untouched and refuses Delete Selected. An empty eligible set can
proceed only when no unclassified pending action remains. Existing sweep receipts still require selected IDs to be absent and protected rows
unchanged. An empty set has a different key from a later nonempty set.

Both synthetic Smart HR drivers refuse selection and Delete Selected. The operator must
handle pending terminations in UCPath before starting again. Model tests supply independent
grid IDs to exercise hypothetical preflight evidence. Recovery tests seed a historical sweep
receipt without a Delete click. Saved verifies both receipts and finalizes Kuali after one
submission. Not saved permits one more submission. An empty set needs only a read.

Before Kuali finalization, `ucpath/verify-termination-filing-present` always re-runs and finds exactly the receipt's stable T ID with matching EID, date, name, action, admissible status, employment record, position and both comments. Missing or changed filing stops before Kuali staging. It does not re-file as repair and does not promote an asserted receipt into controlled-filing evidence.

### Kuali saved-effect proof

`src/backend/systems/kuali/driver/interpreter.ts` stages all twelve finalization fields from typed variables and checks each staged value. It waits for model update rather than treating DOM text as saved data. The commit waits for the specific `submitDocumentV2` response, binds its action and verified payload encodings, and propagates explicit refusal.

HTTP 200, `Ok`, and a success banner are not landing proof. `kuali/verify-separation-finalization` reloads the document, checks its identity, and compares every stored field exactly. Unsupported payload encodings are not guessed. The reload comparison covers all twelve fields even where payload assertions are narrower.

## OnBase Emergency Contact import

The child-only OnBase workflow extracts one verified source PDF page, probes for that exact page,
then stages the Employee Lookup keyset form. Preparation and commit read back the employee,
required keywords, document type and single-page upload queue. The write sequencer fences one
Import action; dry runs stop after preparation.

`onbase/match-import` and `onbase/verify-import` require exact retrieval filters, a fresh complete
result census, matching employee/document metadata and the downloaded PDF digest. Only an HTTP 200
`application/pdf` response may support a found or absent page. An exact digest match proves the page.
For a non-match, an unencoded body whose `Content-Length` equals its size is complete only when
the body begins with `%PDF-`. An empty body or an error page served as `application/pdf` with a
matching length stays unreadable. Trailing bytes after a `%PDF-` body stay accepted. When that
length is unavailable, a complete PDF ends with `%%EOF` in its tail after any trailing whitespace or
padding, and has `startxref` before that marker. Compare `Content-Length` to the body only when
`Content-Encoding` is absent or `identity`, because a decoded body is longer than an encoded length.
A truncated or encoded incomplete body stays unreadable. A success banner cannot prove completion.
Uncertain submission stays parked with operator-only negative recovery; no indexing delay authorizes
another Import. Retrieval selectors and the probe-to-fence budget still require live operator
acceptance before activation.

## Oath Upload ServiceNow inquiry

`servicenow/submit-inquiry` is the only contract that declares `unverifiableByPage`. A test pins that
no other contract declares it.

- The PDF digest is the permanent key and repeat is forbidden, so one PDF gets at most one Submit. No
  retry, recheck or restart submits again after a lost reply.
- The write intent, claim fence and mutation capability come before the click, as for every commit.
  The driver refuses Submit unless the staged form, reviewed bytes, one file input and exact file name
  all match.
- After the click the write always parks with `manual-confirmation-required`. A lost reply parks it as
  unknown. Both show the same check: the PDF name and what to look for in ServiceNow.
- Staff answer with `answer-parked-write` and an HRC ticket number of 6 to 20 digits, so the Queue
  card line always fits. The server binds the answer to the
  served write target, run version, original attempt and PDF digest, adds the operator and time, and
  settles an `operator-attestation` proof without a present read. A stale or repeated answer is
  refused. Every other contract refuses a ticket number and still needs a present read for Saved.
- Logs, Data, receipts and exports show "Checked by staff" with the ticket number, person and time.
  The Queue card shows "Checked by staff" with the ticket number. None of them says verified.
- Mark as failed ends the run and tells staff to file the inquiry by hand. The intent stays parked, so
  the digest still blocks another Submit.

## Verification ownership

[Guards and tests](guards-and-tests.md) owns the verification commands and guard inventory. Current architecture tests cover write-safety contracts, transaction pairing, subject-before-fence ordering, permanent-key dedupe, stabilized negative settlement, atomic write settlement, and identity authority before both commit and terminal sinks. Driver boundary tests restrict capability minting and commit implementation ownership.

The corresponding runtime tests exercise preview, parked resolution, proof verification, and recovery with temporary authority databases and controlled drivers. They do not establish current live system availability or authorize a live write.

## Not built yet

- UCPath receipt acceptance requires the served receipt to show the transaction number, post-submit confirmation screenshot, and identity observed at commit so the operator can verify the write in Relay. [Operator trust](operator-trust.md) defines receipt evidence, including a cancelled run’s original receipt.
- `observeStagedSubject` refuses artifact subject observation. The first artifact-writing workflow needs an observation arm.
- Relay cannot read a filed ServiceNow ticket or its PDF back. Automatic inquiry verification is not built.
- Separation workflow cutover still requires operator-approved controlled-write evidence for each write, safe target disposition, and measured probe-to-fence budgets.
- Kuali finalization's configured stabilized policy still needs its own controlled-write propagation confirmation before production reliance.

## Worker reset admission

Stop uses the canonical run Cancel command for the worker’s claimed and Pause-held runs.
`src/backend/runs/commands/worker-pool-commands.ts` records the resulting audit and pauses the
slot before requesting process stop. The SQLite fence checks the current claim, and refuses
when a pause or cancellation has already been requested. A Stop that arrives after the fence
leaves the retained callback and sequencer responsible for settlement. Known completion can
settle once as the run is cancelled. An uncertain effect remains parked and cannot grant
permission for another click.

Profile credential keys use OS custody through `storage/configuration/credential-key-custody.ts`.
Missing or mismatched entries refuse before decryption; ordinary reads and restores never generate
replacement keys. Ordinary credential erase/logout retains the key and authenticated erasure
history. Cancelled unpublished sign-up removes metadata and then the OS entry under its durable
abort intent; unproved deletion prevents completion. The [clock/config contract](clock-config-secrets.md)
owns the exact migration and backup rules.

UCPath hire filing proofs bind the independently read transaction, legal identity, date and position. Pending proves a filing awaiting approval; it does not mean the person has been hired. Denied, Error and Pushed Back cannot complete the write. New hires may have no assigned EID; a pre-assignment ID is never filled into the master. The entire new-hire or concurrent-hire wizard is staged and captured before fencing, and Save and Submit is clicked once.

Hire event keys retain the verified hire email, date and position across EID assignment or reviewed mode changes. Before master fills, a fresh complete read must prove the exact retained T-number and current filing status. New-hire receipt reuse also checks the independently read Tracker Profile ID against the verified I-9 profile.

Completion-proof descriptions preserve nullable scalar fields explicitly. Email syntax and refinements remain marked for server validation; the completion proof schema still decides acceptance.

Retained schema evidence keeps its original selectors and linked digests. A stopped profile-name
domain conversion validates the supported source grammar and the current registered contracts,
after exact browser/process closure and a verified same-profile authority backup. One settled
`database_upgrades` record certifies each affected frozen owner, source selector, current selector
and canonical source digest. The source includes the entire canonical input, checkpoint, result,
gate, delegation manifest or permanent write intent, preserving signer bindings and command facts.
The conversion does not rewrite those records, completion/dependency links or receipts.

The admission facade seals the complete conversion statement with domain-separated HMAC-SHA256
using the installation's existing profile pepper. Signing requires the exact stopped backed source;
verification binds the installation and profile before reading that key. Credential erasure or key
rotation does not discard the evidence seal. Restart validates the original backup and sealed
certificate, then resumes credential conversion without duplicating the evidence record.

Ordinary receipt, delegation and write-proof consumers use only this current certificate format.
They verify the seal and exact owner/source/target digest, then parse the original value with the
current contract. Missing certificates preserve the original mismatch refusal; changed, foreign,
unknown or future evidence refuses. No historical value parser or historical hash list runs in an
ordinary reader. Execution's descriptor, implementation, claim, gate, UNKNOWN and write-binding
checks remain independent requirements. Source ingress selectors, command requests and immutable
nested transaction envelopes remain original evidence rather than fresh admission authority.
