# Shared test support

This catalogue lists every shared non-test module in `tests/support/`. Fixtures contain synthetic data; resource harnesses allocate only when explicitly called. Tests of support modules sit beside them.

`config/test-data.json` owns tracked public subjects, named files and synthetic ranges through `src/backend/app/registries/test-data.ts`. Private `config/test-data.local.json` inputs are accessed through the opaque runtime input source and never shared fixtures. Preserve ranges, clocks and dataset sizes.

`tests/architecture/tooling/test-data-ownership.test.ts` owns import-purity and resource capability exceptions. Shared admission helpers bind database and credential fixtures to exact synthetic installation roots; release admission before removing roots. Credential factories stay inside deferred function bodies. `preflight/corpus` uses Chromium only for launch-refusal spies in its explicit executor. Proxy construction does not open databases. Executable process fixtures cannot be imported; their exact consumers are recorded in the ownership guard.

The fixture BFFs retain separate profile data and route closures. Both use `helpers/dashboard/served-fixtures/bundle.ts` to validate `dist/dashboard` when serving built files. Common setup bodies live in `helpers/dashboard/profiles/`; each profile supplies its authored fixture inputs and allocates its own values. Seeded lifecycle functions share `helpers/dashboard/served-fixtures/seeded-lifecycle.ts`.

`../helpers/dashboard/run-start-dialog-harness.ts` supplies per-caller Run Start DOM setup and cleanup for the dialog and omitted-step unit suites; importing it performs no DOM setup.


`createBoundProfileFixture` distinguishes raw storage setup (`pending: "storage"`) from a retained private draft (`pending: "onboarding"`). `finish()` consumes that held draft; it never reopens raw setup.
## Module catalogue

Paths are relative to `tests/support/`. Modules under `fixtures/` supply parsed inputs or fixture authority; modules under `helpers/` build harnesses or support fixture consumers; `processes/` contains executable child entrypoints.

| Module | Concept |
| --- | --- |
| `helpers/browser-owner.ts` | Builds the expected browser owner argument and starts a detached process that ignores SIGTERM for forced-stop tests. |
| `helpers/owned-child.ts` | Owns the direct child and its POSIX group. Descendants that leave the group or start a new session are outside its scope. Release requires proof the group is gone and time left on the deadline. |
| `helpers/owned-child-deadline.ts` | Runs one step of the owned child until its deadline and aborts it when the deadline passes. |
| `helpers/windows-job-request.ts` | Starts and cleans up Windows job fixtures and checks worker replies. |
| `helpers/windows-browser-peer.ts` | Connects two worker peers to a shared browser and checks their tabs. |
| `processes/windows-job.ts` | Runs the Windows job tests’ child processes, including workers and browser launchers. |
| `processes/owned-child-probe.ts` | Exercises readiness and shutdown failures in the owned child integration tests. |
| `helpers/separations-journey-ucpath.ts` | Fake UCPath for Separations journeys. It keeps its transactions and submit clicks in control files, so a restarted dashboard process reads the same state, and it can lose one submit. |
| `helpers/backend/journey-worker-controls.ts` | Lets a journey hold the UCPath person search, make a sign-in wait for a Duo push, or start a worker with Duo not set up. |
| `helpers/backend/onboarding-journey-preload.mjs` | Loads the synthetic I-9 launch contract in the isolated Hire and roster Dashboard journeys, their read lanes and their fake-system worker. |
| `helpers/onboarding-journey-sessions.ts` | Fake CRM, UCPath and I-9 sessions for Onboarding journeys. |
| `helpers/onboarding-journey-data.ts` | Synthetic hire email and the two possible matches used by Onboarding journeys. |
| `helpers/checkout-git.ts` | Initializes temporary Git repositories for checkout binding and profile copy tests. |
| `helpers/chatgpt-status-fixture.ts` | Parses synthetic account states into the strict ChatGPT status envelope shared by dashboard tests. |
| `helpers/predecessor-profile-credentials.ts` | Captures disposable profile credential custody and installs predecessor fixture bytes after closure; credential authentication runs only in the explicit installer callback. |
| `helpers/backend/predecessor-separations-rerun.ts` | Owns a disposable persisted Separations parent and completed Kuali transaction for certified Rerun and stopped-upgrade proofs; caller owns cleanup. |
| `helpers/exclusive-session-leases.ts` | deferred isolated SQLite authority for exclusive browser-session lease tests |
| `helpers/interleaving-harness.ts` | Replays an async open with close at each wrapped dependency and reports any retained resources. |
| `helpers/browser/fake-onbase-page.ts` | synthetic OnBase import/retrieval page with exact filters and saved-PDF evidence |
| `fixtures/backend/dashboard-lane-reads.ts` | lane-read fixtures (sleeping, cached, process-fact, history, write and stuck-transaction reads) and the lane entry that serves them beside Relay's reads |
| `fixtures/read-lanes.ts` | G2 startup reports and eligibility receipts, plus G4 contention samples and runs. |
| `fixtures/bench/out-of-order-cpu-profile.ts` | Inspector CPU profile whose negative timeDeltas record samples out of order |
| `fixtures/bench/v8-heap-sampling-profile.ts` | Trimmed Node `HeapProfiler.getSamplingProfile` replies read while sampling continues: node 125068 keeps its `selfSize` with no sample, and a second reply adds sample 32894 naming a node missing from the tree |
| `fixtures/cancelled-save.ts` | receipt-classified write workflow and queued run for cancelled-save answers. |
| `helpers/backend/cancelled-save-harness.ts` | Cancels a parked save, records a Not saved answer, and settles that answer on the receipt fixture. |
| `fixtures/child-execution-workflows.ts` | canonical child workflow definitions for lifecycle and crash tests |
| `fixtures/child-execution-write-workflow.ts` | child write workflow with durable attempting and UNKNOWN controls |
| `helpers/assistant-function-fixtures.ts` | synthetic assistant function descriptors and recording call owners |
| `helpers/assistant-m1-history-fixture.ts` | in-memory SQLite with the prepared M1 history and M2 proposal owners over their candidate statements |
| `helpers/assistant-scenario.ts` | scripted assistant conversations over seeded history with synthetic provider requests and token budgets |
| `helpers/assistant-scenario-provider.ts` | scripted provider replies and request budgets |
| `helpers/assistant-scenario-runtime.ts` | scenario stores, tools and command effects |
| `helpers/assistant-session-claims.ts` | in-memory session claims with the durable once-only rules, and the real session owner over fake plan, submit and run ports |
| `helpers/assistant-typed-proposals.ts` | the typed-proposal owner over the real M2 store with fake plan, submit and run ports |
| `fixtures/dry-run-gate-evidence.ts` | Scenario manifests and gate evidence for dry-run execution and evidence tests. |
| `fixtures/person-task-contracts.ts` | Synthetic read, prepare and commit contracts for task model tests. |
| `fixtures/person-lookup-presentation.ts` | fictional served Person Lookup presentation evidence |
| `fixtures/person-lookup-workflow-presentation.ts` | Expected Person Lookup timeline and manual forms for the workflow descriptor unit test. |
| `fixtures/person-lookup-log-snapshots.ts` | fictional served Person Lookup run-log snapshots (success, multiple matches, no match, CRM off, failed) for log projection tests |
| `fixtures/ucpath-person-org.ts` | Serializes synthetic Person Org assignments into the grid cells used by driver and Person Lookup tests. |
| `fixtures/process-eid-page.ts` | Synthetic UCPath transaction page states with exact lookup, pending employee ID and conflicting identity evidence. |
| `fixtures/process-eid.ts` | Synthetic captured roster, transaction result and task contexts for Process EID. |
| `fixtures/crm-doc-download.ts` | Synthetic CRM identities, retained worksheet rows and the document journey driver. |
| `fixtures/crm-idocs.ts` | Retained CRM identity, email changes and unsupported displayed-field cases. |
| `fixtures/crm-pdf.ts` | Complete synthetic PDF bytes for CRM viewer tests. |
| `fixtures/oath-signature.ts` | Synthetic approved OCR signer, CRM witness and UCPath Oath Signature evidence. |
| `helpers/backend/oath-signature-world.ts` | Real signer workflow executor with deterministic CRM and UCPath drivers. |
| `helpers/backend/oath-signature-recovery.ts` | Real command kernel for current and stale signer recovery requests. |
| `fixtures/ui/ucpath/oath-profile.html` | Synthetic Person Profile with staged and persisted oath date rows. |
| `fixtures/i9-check.ts` | synthetic OCR-derived I-9 inputs and UCPath identity/retention evidence |
| `fixtures/i9-check-start.ts` | admitted synthetic I-9 PDF pages, review snapshots and source coordinates |
| `fixtures/advisory-prompt-fixtures.ts` | advisory prompt fixtures |
| `fixtures/cross-date-search-corpus.ts` | cross date search corpus |
| `fixtures/daily-records-evidence.ts` | Synthetic Daily Records receipts, checkpoints and retained run inputs. |
| `fixtures/dashboard/diagnostic-jpeg-fixture.ts` | diagnostic jpeg fixture |
| `fixtures/dashboard/fixture-activity.ts` | fixture activity |
| `fixtures/dashboard/fixture-bootstrap.ts` | fixture bootstrap |
| `fixtures/dashboard/fixture-day.ts` | fixture day |
| `fixtures/dashboard/fixture-detail.ts` | fixture detail |
| `fixtures/dashboard/fixture-diagnostic.ts` | fixture diagnostic |
| `fixtures/dashboard/fixture-empty-day.ts` | empty served day wire and its date for day-hook suites |
| `fixtures/dashboard/fixture-explorer.ts` | fixture explorer |
| `fixtures/dashboard/fixture-gate.ts` | fixture gate |
| `fixtures/dashboard/fixture-identity.ts` | fixture identity |
| `fixtures/dashboard/fixture-notifications.ts` | fixture notifications |
| `fixtures/dashboard/fixture-operation-authority.ts` | fixture operation authority |
| `fixtures/dashboard/fixture-profile.ts` | fixture profile |
| `fixtures/dashboard/fixture-queue.ts` | fixture queue |
| `fixtures/dashboard/fixture-run-captures.ts` | fixture run captures |
| `fixtures/dashboard/fixture-settings.ts` | fixture settings |
| `fixtures/dashboard/fixture-start.ts` | fixture start |
| `fixtures/dashboard/fixture-storage.ts` | fixture storage |
| `fixtures/dashboard/fixture-wire-error.ts` | fixture wire error |
| `fixtures/dashboard/run-detail/context-data.ts` | context data |
| `fixtures/dashboard/run-detail/gates-park.ts` | gates park |
| `fixtures/dashboard/run-detail/logs-captures.ts` | logs captures |
| `fixtures/dashboard/run-detail/receipts-failures.ts` | receipts failures |
| `fixtures/dashboard/run-detail/section-wire.ts` | section wire |
| `fixtures/dashboard/run-detail/timeline.ts` | timeline |
| `fixtures/dashboard-stream-seams.ts` | dashboard stream seams |
| `fixtures/descriptor-fixtures.ts` | descriptor fixtures |
| `fixtures/diagnostic-image-fixtures.ts` | diagnostic image fixtures |
| `fixtures/docs-existence.ts` | Synthetic npm scripts, docs indexes, and codebase-map paths for the docs existence check. |
| `fixtures/explorer-seams.ts` | explorer seams |
| `fixtures/image-geometry.ts` | image geometry |
| `fixtures/intake-kernel-seams.ts` | unstored configuration identity for command tests |
| `fixtures/intake-workflow-fixture.ts` | intake workflow fixture |
| `fixtures/integration/separations-run-fixtures.ts` | canonical Separations run fixtures |
| `fixtures/integration/settings-runtime-corruption-fixtures.ts` | settings runtime corruption fixtures |
| `fixtures/integration/source-bound-fixtures.ts` | source bound fixtures |
| `fixtures/kuali-finalization-queries.ts` | Kuali Action List and Save queries for finalization tests |
| `fixtures/kuali-receipt-fixture.ts` | committed Kuali receipt evidence and retained contract variants |
| `fixtures/kuali-receipt-write.ts` | paired Kuali write intent and committed attempt |
| `fixtures/ledger-projection-fixtures.ts` | ledger projection fixtures |
| `fixtures/named-file-output-workflow.ts` | shared named file output contract and descriptor for native publication and receipt coverage |
| `fixtures/operator-command-fixtures.ts` | operator command fixtures |
| `fixtures/paypath-filing-evidence.ts` | retained Work-Study result, its committed PayPath write and a cancelled variant |
| `fixtures/phase1c-command-fixtures.ts` | Command examples |
| `fixtures/phase1c-contract-fixtures.ts` | Shared identifiers and contract fixtures |
| `fixtures/phase1f-run-fixtures.ts` | phase1f run fixtures |
| `fixtures/plan1-browser-operation.ts` | plan1 browser operation |
| `fixtures/plan1-operation-workflows.ts` | plan1 operation workflows |
| `fixtures/plan1-separation-operation.ts` | plan1 separation operation |
| `fixtures/preflight/corpus.ts` | corpus |
| `fixtures/preflight/runtime-fixture.ts` | runtime fixture |
| `fixtures/preflight/served-runtime.ts` | served runtime |
| `fixtures/preflight-seams.ts` | preflight seams |
| `fixtures/receipt-run-fixtures.ts` | Person Lookup exit and identity gate receipt histories |
| `fixtures/receipt-run-person-lookup.ts` | Person Lookup claims and retained receipt checkpoints |
| `fixtures/receipt-run-provenance.ts` | shared receipt fixture fingerprints and field observations |
| `fixtures/red-on-base-cases.ts` | Synthetic test source for added, changed, unchanged and unparseable declarations in Git history. |
| `fixtures/reference-check-graph.ts` | shared expected reference comparison and review nodes in pinned workflow graphs |
| `fixtures/rerun-values-fixtures.ts` | rerun values fixtures |
| `fixtures/run-launch-fixtures.ts` | run launch fixtures |
| `fixtures/dashboard/run-dialog-machine-fixtures.ts` | synthetic Run dialog plans, commands, warnings and events with the transition helpers its model suites share |
| `fixtures/dashboard/run-launch-draft-fixtures.ts` | synthetic launch-draft workflows, rerun snapshot and copied-value candidates |
| `fixtures/run-lifecycle-fixtures.ts` | run lifecycle fixtures |
| `fixtures/run-operations.ts` | run operations |
| `fixtures/settings-operation-fixtures.ts` | settings operation fixtures |
| `fixtures/sign-in-refusal-probes.ts` | observed sign-in text that proves a refusal record copies none of it |
| `fixtures/source-bound-read-fixtures.ts` | source bound read fixtures |
| `fixtures/start-step-omission-fixtures.ts` | start step omission fixtures |
| `fixtures/worksheet-check-phrasings.ts` | Reviewed worksheet check phrasings and the reading each must get, shared by the planner and Assistant composition suites |
| `fixtures/workflow/step-omission-terminal-fixtures.ts` | step omission terminal fixtures |
| `fixtures/workflow-definition-fixtures.ts` | workflow definition fixtures |
| `fixtures/workflow-layout-fixtures.ts` | Synthetic workflow trees, step helper imports and layout violations. |
| `fixtures/write-prerequisite-fixtures.ts` | Write workflow prerequisites with checkpoint and always-rerun policies |
| `fixtures/write-sequencer-contracts.ts` | Write task contracts and probe outcomes |
| `fixtures/write-sequencer-descriptors.ts` | Write workflow variants and queued runs |
| `fixtures/write-sequencer-fixtures.ts` | write sequencer fixtures |
| `fixtures/write-sequencer-protected-document-fixtures.ts` | write sequencer fixtures keyed by a protected document number |
| `fixtures/workbook-reference-choice.ts` | captured roster candidates, exact command target and retained native Logs states |
| `fixtures/dashboard/roster-conflict-choice.ts` | two Onboarding roster rows that disagree about one hire, with the served decision the browser gallery shows |
| `fixtures/dashboard/roster-conflict-run.ts` | the Onboarding run the browser gallery shows waiting on two roster rows that disagree, with its real stages, the same run when both rows share a row number, the same run when several values differ, and the same run waiting on four rows |
| `helpers/exact-file-metadata.ts` | deferred Linux filesystem metadata overrides that inject exact high IDs into real file operations; restore before fixture cleanup |
| `helpers/windows-private-path-fixture.ts` | deferred owned Windows private directory and DACL-only synthetic ACL mutation |
| `helpers/windows-profile-template.ts` | Creates and closes one synthetic Windows profile per suite, then admits a fresh copy of that seed for each test case. |
| `helpers/windows-runtime-job.ts` | Assigns staged Windows probes and IPC children to a job and confirms all descendants have exited before cleanup. |
| `helpers/admission-fixture.ts` | admission fixture |
| `helpers/fixture-onboarding.ts` | synthetic profile onboarding and sign-in |
| `helpers/credential-keychain-fake.ts` | process-local fake keychain and child custody snapshots |
| `helpers/credential-retention-proof.ts` | validates child proof messages and selects logout scenarios |
| `helpers/credential-keychain-process-preload.mjs` | resolves keyring imports to the fake before child fixture evaluation |
| `helpers/caching-compiler-host.ts` | content-checked shared parsed compiler sources and fresh Programs |
| `helpers/backend/copied-profile-settings.ts` | saves settings, queues runs, holds admission and reads them back in a synthetic person store and its disposable copy |
| `helpers/backend/cross-date-search-harness.ts` | cross date search harness |
| `helpers/backend/dashboard-harness.ts` | dashboard harness |
| `helpers/backend/dashboard-authority.ts` | in-memory dashboard authority and worker state |
| `helpers/backend/dashboard-run-seeds.ts` | run records and timeline events |
| `helpers/backend/dashboard-evidence-seeds.ts` | failures, receipts and notifications |
| `helpers/backend/authority-accounting-assistant.ts` | assistant table mutations |
| `helpers/backend/worksheet-check-roster.ts` | Roster workbook, captured rows and chat used by the Assistant worksheet check suites |
| `helpers/backend/authority-accounting-mutations.ts` | ordered authority mutation cases |
| `helpers/backend/authority-accounting-records.ts` | synthetic authority rows |
| `processes/credential-source-retention-worker.ts` | finite inherited-worker/current and controller/stopped source-close faults; fake keychain before backend imports; parent awaits actual child close |
| `processes/duo-credential-worker.ts` | canonical Duo reservation concurrency and real process-loss recovery; verifies the fake keychain before backend imports |
| `processes/chatgpt-credential-worker.ts` | inherited-lifetime ChatGPT transaction exclusion; requires the fake keychain |
| `processes/failure-resolution-peer.ts` | failure resolution peer |
| `helpers/backend/http-route-harness.ts` | http route harness |
| `fixtures/release/main-installation.ts` | Stopped format 9 installation, quit records and shutdown backup for release preflight. |
| `fixtures/storage/retained-historical-data.ts` | Historical runs, settings and evidence, including the schema 30 store for release preflight. |
| `fixtures/storage/retired-integrity-notice.ts` | Stored notification whose publications carry the retired `integrity-check` concern. |
| `fixtures/storage/retained-workbook-merge.ts` | Authenticated completed merge record retained for historical replay and retired-action route proofs. |
| `helpers/backend/served-database-surfaces-fixtures.ts` | served database surfaces fixtures |
| `helpers/backend/settings-activation-fixture.ts` | settings activation fixture |
| `helpers/backend/trust-authority-fixture.ts` | trust authority fixture |
| `helpers/browser/fake-login-page.ts` | fake login page |
| `helpers/canonical-run-reader.ts` | canonical run reader |
| `helpers/names-check-cases.ts` | Shared branch, worktree, and pull request title cases for the shipped names:check command. |
| `helpers/ucpath-findings-page.ts` | synthetic Smart HR list/detail navigation, identity, pagination and refusal evidence shared by findings and lifecycle checks |
| `helpers/chatgpt-account-fixtures.ts` | synthetic ChatGPT account fixtures |
| `helpers/chatgpt-response-stream.ts` | pure synthetic Responses added, delta, done and completion event builders for OCR and assistant transport tests |
| `helpers/dashboard-model-fixtures.ts` | dashboard run detail, queue, pagination and artifact data |
| `helpers/dashboard/fixture-bff.ts` | fixture bff |
| `helpers/dashboard/profiles/bundle-setup.ts` | bundle profile setup |
| `helpers/dashboard/profiles/date-navigation-server-setup.ts` | date navigation server profile setup |
| `helpers/dashboard/profiles/diagnostic-jpeg-fixture-setup.ts` | diagnostic jpeg fixture profile setup |
| `helpers/dashboard/profiles/fixture-activity-routes-setup.ts` | fixture activity routes profile setup |
| `helpers/dashboard/profiles/fixture-bff-setup.ts` | fixture bff profile setup |
| `helpers/dashboard/profiles/fixture-bootstrap-setup.ts` | fixture bootstrap profile setup |
| `helpers/dashboard/profiles/fixture-day-setup.ts` | fixture day profile setup |
| `helpers/dashboard/profiles/fixture-detail-routes-setup.ts` | fixture detail routes profile setup |
| `helpers/dashboard/profiles/fixture-detail-setup.ts` | fixture detail profile setup |
| `helpers/dashboard/profiles/fixture-diagnostic-setup.ts` | fixture diagnostic profile setup |
| `helpers/dashboard/profiles/fixture-explorer-routes-setup.ts` | fixture explorer routes profile setup |
| `helpers/dashboard/profiles/fixture-explorer-setup.ts` | fixture explorer profile setup |
| `helpers/dashboard/profiles/fixture-gate-setup.ts` | fixture gate profile setup |
| `helpers/dashboard/profiles/fixture-identity-setup.ts` | fixture identity profile setup |
| `helpers/dashboard/profiles/fixture-notifications-setup.ts` | fixture notifications profile setup |
| `helpers/dashboard/profiles/fixture-profile-setup.ts` | fixture profile profile setup |
| `helpers/dashboard/profiles/fixture-queue-routes-setup.ts` | fixture queue routes profile setup |
| `helpers/dashboard/profiles/fixture-queue-seeds.ts` | queue rows and worker cards for dashboard profiles |
| `helpers/dashboard/profiles/fixture-queue-setup.ts` | fixture queue profile setup |
| `helpers/dashboard/profiles/fixture-run-captures-setup.ts` | fixture run captures profile setup |
| `helpers/dashboard/profiles/fixture-settings-routes-setup.ts` | fixture settings routes profile setup |
| `helpers/dashboard/profiles/fixture-settings-setup.ts` | fixture settings profile setup |
| `helpers/dashboard/profiles/fixture-shell-routes-setup.ts` | fixture shell routes profile setup |
| `helpers/dashboard/profiles/fixture-start-routes-setup.ts` | fixture start routes profile setup |
| `helpers/dashboard/profiles/fixture-start-setup.ts` | fixture start profile setup |
| `helpers/dashboard/profiles/fixture-storage-routes-setup.ts` | fixture storage routes profile setup |
| `helpers/dashboard/profiles/fixture-storage-setup.ts` | fixture storage profile setup |
| `helpers/dashboard/profiles/run-detail/context-data-setup.ts` | context data profile setup |
| `helpers/dashboard/profiles/run-detail/gates-park-setup.ts` | gates park profile setup |
| `helpers/dashboard/profiles/run-detail/logs-captures-setup.ts` | logs captures profile setup |
| `helpers/dashboard/profiles/run-detail/receipts-failures-setup.ts` | receipts failures profile setup |
| `helpers/dashboard/profiles/run-detail/timeline-setup.ts` | timeline profile setup |
| `helpers/dashboard/profiles/seeded-bff-setup.ts` | seeded bff profile setup |
| `helpers/dashboard/profiles/seeded-services-setup.ts` | seeded services profile setup |
| `helpers/dashboard/run-start-dialog-harness.ts` | run start dialog harness |
| `helpers/dashboard/served-fixtures/bundle.ts` | bundle |
| `helpers/dashboard/served-fixtures/date-navigation-server.ts` | date navigation server |
| `helpers/dashboard/served-fixtures/diagnostic-gallery-origin.ts` | diagnostic gallery origin |
| `helpers/dashboard/served-fixtures/fixture-activity-routes.ts` | fixture activity routes |
| `helpers/dashboard/served-fixtures/fixture-bff.ts` | fixture bff |
| `helpers/dashboard/served-fixtures/fixture-detail-routes.ts` | fixture detail routes |
| `helpers/dashboard/served-fixtures/fixture-explorer-routes.ts` | fixture explorer routes |
| `helpers/dashboard/served-fixtures/fixture-queue-routes.ts` | fixture queue routes |
| `helpers/dashboard/served-fixtures/fixture-settings-routes.ts` | fixture settings routes |
| `helpers/dashboard/served-fixtures/fixture-shell-routes.ts` | fixture shell routes |
| `helpers/dashboard/served-fixtures/fixture-start-routes.ts` | fixture start routes |
| `helpers/dashboard/served-fixtures/fixture-storage-routes.ts` | fixture storage routes |
| `helpers/dashboard/served-fixtures/seeded-bff.ts` | seeded bff |
| `helpers/dashboard/served-fixtures/seeded-identity.ts` | seeded identity |
| `helpers/dashboard/served-fixtures/seeded-lifecycle.ts` | seeded lifecycle |
| `helpers/dashboard/served-fixtures/seeded-services.ts` | seeded services |
| `helpers/dashboard/settings-harness.tsx` | settings harness |
| `helpers/database-foundation/fixtures.ts` | fixtures |
| `helpers/duo-ceremony-cleanup.ts` | shared Duo fixture cleanup queue and reverse-order drain |
| `helpers/duo-ceremony-fixtures.ts` | duo ceremony fixtures |
| `helpers/electron-backend-fixture.mjs` | lets only the Electron test checkout's bundled sidecar bind a disposable signed-out workspace |
| `helpers/electron-checkout.ts` | builds the Electron test's throwaway shell copy and private backend bundle |
| `helpers/failure-resolution/fixtures.ts` | fixtures |
| `helpers/geocode/nominatim-client.ts` | nominatim client |
| `processes/onboarding-native-orphan-owner.ts` | canonical Chromium orphan after owner SIGKILL; child PID from owned IPC is a bounded test-only exit observation; unproved exit retains the contained run |
| `helpers/geocode/nominatim-parent.ts` | parent-owned geocode queue and IPC disconnect |
| `helpers/integration/storage-recovery-fixture.ts` | storage recovery fixture |
| `helpers/kuali-finalization-data.ts` | Kuali finalization inputs and queued runs |
| `helpers/kuali-finalization-harness.ts` | Kuali finalization setup, claims and cleanup |
| `helpers/kuali-finalization-fixtures.ts` | kuali finalization fixtures |
| `helpers/native-path-picker-driver.ts` | owned native picker dialog driver and process readiness |
| `helpers/executor-sessions.ts` | manual scheduler, drivers and session factory |
| `helpers/phase1f-executor-harness.ts` | phase1f executor harness |
| `helpers/protected-secret-source.ts` | protected secret source |
| `helpers/registered-workflows.ts` | registered workflows |
| `helpers/run-integration-world.ts` | per-caller run database, clock and lifecycle setup |
| `helpers/search-workflow-definition-fixtures.ts` | search input and workflow definition builders |
| `helpers/seeded-dashboard-world.ts` | run records, queued events and dashboard seed builders |
| `helpers/separation-identity-packet-fixture.ts` | synthetic separation identity approval packet |
| `helpers/separations-session-drivers.ts` | Kuali and UCPath fake sessions for one Separations run |
| `helpers/separation-task-fixtures.ts` | separation task inputs, context and refusal fixtures |
| `helpers/separations-composition-data.ts` | separation inputs, pending rows and scope outputs |
| `helpers/separations-composition-fixtures.ts` | separations composition fixtures |
| `helpers/settings-storage-doctor-fixtures.ts` | settings storage reports and resize observer fixture |
| `helpers/storage/transaction-history-fixture.ts` | transaction history fixture |
| `helpers/synthetic-database-admission.ts` | synthetic database admission |
| `helpers/synthetic-storage-admission.ts` | synthetic storage admission |
| `helpers/test-data/test-data-source.ts` | test data source |
| `helpers/timeline-write-fixture.ts` | timeline write fixture |
| `helpers/write-fence-fixture.ts` | claimed write-fence setup and caller-supplied corrupt SQLite seeding |
| `helpers/trust/trust-wire-fixtures.ts` | trust wire fixtures |
| `processes/run-record-race-worker.ts` | run record race worker |
| `processes/worker-composition-child.ts` | real worker composition concurrency fixture |
| `processes/worker-stub-cli.ts` | worker stub cli |
| `helpers/browser/session-factory-fixtures.ts` | fresh browser factory and worker session runtime |
| `helpers/workflow/flow-task-fixtures.ts` | flow, graph and scenario task contracts |
| `fixtures/intake-manifest.ts` | Historical import manifests |
| `helpers/dashboard/activity-report-fixtures.ts` | empty and populated Activity report input |

| `helpers/credential-persistence-fixtures.ts` | fresh protected credential request and crash fixtures |
| `helpers/credential-doctor-fixtures.ts` | native credential doctor fixture and inventory |
| `helpers/test-target-registry-fixtures.ts` | registry subjects and recording public inputs |
| `helpers/backend/note-scope-fixtures.ts` | note and terminal event fixture inputs |
| `helpers/backend/owned-vite-probe-fixtures.ts` | owned local Vite probe server |
| `helpers/dry-run-scenario-fixtures.ts` | fresh rehearsal manifest and scenario exports |
| `helpers/dry-run-evidence.ts` | assertions for observed dry-run evidence |
| `helpers/dry-run-runner.ts` | verification-only orchestration and result persistence |
| `helpers/dashboard/smoke/control-rules.ts` | button and disabled-control checks |
| `helpers/dashboard/smoke/focus-rule.ts` | keyboard focus walk and browser probes |
| `helpers/dashboard/smoke/viewport-rule.ts` | viewport and text clipping checks |

| `helpers/dashboard/search-page-fixtures.ts` | fresh authored zero-match search page |

| `helpers/kuali-finalization-input-fixtures.ts` | pure raw Kuali finalization inputs |

| `helpers/backend/notification-inbox-world.ts` | notification inbox world |
| `helpers/workflow/omission-definition-fixtures.ts` | omission definition fixtures |
| `helpers/dashboard/identity-ceremony-fixtures.ts` | identity ceremony fixtures |
| `helpers/dashboard/static-assets.ts` | static asset fixture serving for both BFF profiles |
| `helpers/backend/run-claim-fixtures.ts` | run claim fixtures |
| `helpers/backend/separation-start-fixtures.ts` | separation start fixtures |

| `helpers/dashboard/client-day-fixtures.ts` | client day fixtures |
| `helpers/dashboard/day-subscription-harness.ts` | day-stream envelopes and a fake transport harness for subscription phase suites |
| `helpers/dashboard/activity-wiring-fixtures.ts` | Activity population selections, browse results and a scripted Activity client |
| `helpers/dashboard/inbox-wiring-harness.ts` | notification rows, a scripted inbox command server and the mounted inbox wiring harness |
| `helpers/dashboard/spreadsheet-wiring-harness.ts` | saved workbook records and a scripted workbook library client |
| `helpers/dashboard/awaiting-queue-fixtures.ts` | awaiting queue fixtures |
| `helpers/backend/stream-backpressure-fixtures.ts` | stream backpressure fixtures |
| `helpers/storage/backup-fixtures.ts` | backup fixtures |
| `helpers/ucpath-job-rows.ts` | Workforce Job Summary rows built from fixture cells, shared by separation identity and gate fixtures |
| `helpers/ucpath-pending-row-fixtures.ts` | Keiichiro pending rows and deterministic driver transaction rows |
| `helpers/storage/admission-child-fixtures.ts` | admission child fixtures |
| `helpers/backend/preflight-port-fixtures.ts` | preflight port fixtures |
| `helpers/held-start-readiness.ts` | start readiness that waits until the test releases it |
| `helpers/backend/command-kernel-harness.ts` | command kernel harness |
| `helpers/backend/command-kernel-plans.ts` | kernel descriptors, start plans and command fixtures |

| `processes/profile-onboarding-abort-worker.ts` | Owned-controller canonical abort crash-prefix cases in `backend/profiles/profile-session.onboarding-native-recovery.integration.test.ts` |

| `processes/command-custody-worker.ts` | Isolated command browser launch/close and stale Duo-release custody proofs, launched only by `backend/runtime/browser/command-browser.integration.test.ts` |
| `processes/owner-image-close-retention.ts` | Owner-image reader close failures (pinned reader and full owner doctor pass) keep the image and refuse admission release, launched only by `architecture/storage/readonly-authority-snapshot.test.ts` |
| `processes/owner-image-heartbeat-peer.ts` | Separate-process worker heartbeat peer that commits during a claim's doctor pass, launched only by `backend/storage/sqlite/storage-doctor.heartbeat-claim.integration.test.ts` |
| `fixtures/historical-pending-sweep.ts` | Seeds a committed UCPath sweep for Separations recovery and receipt tests without selecting or deleting pending rows. |
| `fixtures/historical-run.ts` | Seeds retained run records for historical command and recovery proofs. |
| `fixtures/onboarding-module.ts` | Synthetic Onboarding module with the remote I-9 task bound to its live fixture contract. |
| `fixtures/onbase-filing-parent.ts` | Synthetic parent that files through the unchanged Emergency Contact delegate for OnBase executor tests. |
| `helpers/backend/onbase-execution-world.ts` | Runs OnBase filings through the synthetic parent with the real executor and write sequencer. |
| `fixtures/onboarding-remote.ts` | Fixture-only remote I-9 commit contract for synthetic execution; production remote creation remains preview-only. |
| `helpers/backend/onboarding-write-world.ts` | Runs production profile-only and preview proofs, hire-only proofs, and explicitly synthetic remote write proofs in isolated stores. |

## File fixtures

- `fixtures/documents/synthetic-sample.pdf`
- `fixtures/preflight/environment-doctor.json`
- `fixtures/spreadsheet/color-filtered-roster.xlsx`
| `helpers/backend/kernel-stub-command-fixtures.ts` | createKernelStubCommandFixtures shared fixtures |
| `helpers/backend/kernel-reject-member-run.ts` | kernelRejectMemberRecord shared fixtures |
| `helpers/backend/person-lookup-start-fixtures.ts` | createPersonLookupStartFixtures shared fixtures |
| `helpers/backend/person-lookup-provenance-checkpoint.ts` | createPersonLookupProvenanceCheckpoint shared fixtures |
| `helpers/storage/confirmed-retention-fixtures.ts` | openConfirmedRetentionDatabase shared fixtures |
| `helpers/storage/old-build-artifact.ts` | plantOldBuildArtifact old-build lock-root record |
| `helpers/backend/person-lookup-receipt-database.ts` | openPersonLookupReceiptDatabase shared fixtures |
