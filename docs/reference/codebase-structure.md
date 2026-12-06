# Codebase structure

This map names the current source, test, and documentation owners. Relay runs locally for one operator.
[Project vocabulary](terminology.md) describes workflow and dashboard terms.

## Repository folders

| Path | Contents |
| --- | --- |
| `AGENTS.md` | Repository instructions. Nearer instructions own backend, registry, system, and dashboard constraints. |
| `.agents/` | Project agent data: skill entrypoints in `skills/`, with each skill's references in its own `references/`. |
| `config/` | Runtime isolation and test-data configuration. |
| `docs/README.md` | Index of every docs page. `docs/style-guide.md` owns how pages are written and linted. |
| `docs/product/` | What Relay does, one page per feature. |
| `docs/architecture.md` | Design reasoning. |
| `docs/engineering/` | The agent loop, code quality, and branches and checks. |
| `docs/guides/` | Running locally, the Windows launcher and workflow authoring. |
| `docs/reference/` | Current contracts and this map. |
| `docs/images/` | The dashboard screenshot and SVG diagrams. |
| `docs/guard-inventory.json` | Guard owners and reasons. |
| `electron/` | Electron shell (`npm run app`): one sandboxed dashboard window, single-instance lock, and the Node 26 sidecar backend started from the published `dist/backend` generation (`npm run build:backend`) and stopped through its IPC stop receipt. |
| `scripts/build/mac-package.ts` | `npm run app:package:mac` writes ad-hoc-signed arm64 and x64 DMG and ZIP artifacts to `dist/mac-package` with a prebuilt backend generation, Node 26, and pinned Chromium. |
| `fast-duo/` | Dashboard-owned Chromium enrollment and backend-signed workflow login runtimes. |
| `scripts/` | Development, build, test, and release commands enter through the root `package.json` scripts. |
| `scripts/bench/` | Local performance probes use `queue-day.ts`, `read-lanes.ts`, and the other entry scripts listed in `README.md`. |
| `scripts/build/` | Source-tool preparation and independent checks. `backend.ts` bundles every process and thread entry into `dist/backend/`. |
| `scripts/dev/` | Dashboard launch and secure environment bootstrap. `relay-start.ts` is the plain-Node start that holds the profile bind and builds under it; `relay.ts` owns the Windows production launcher and private loopback stop broker; `relay-backend.ts` reports shutdown only after bootstrap releases its lifetime. Root `relay.cmd` selects portable Node. `tests/support/processes/relay-drain-child.ts` supplies the controlled write-drain proof. |
| `scripts/seeds/` | `scenarios.ts` seeds `empty`, `everyday`, and `needs-you` in a fresh temporary store. `seed-profile.ts` creates the synthetic sign-up. The `everyday` content also backs the docs demo. Run samples live in a read-only history archive. |
| `scripts/test/` | Shared typed CI selection/proof/timing-history policy (`ci-plan.ts`), duration-balanced CI file selection, shared full-Chromium installation preflight (`chromium-preflight.ts`), direct-execution detection, suite policy, and artifact policy; `pc.ts` owns leased PC execution and receipts, and dependency-free `pc-source.ts` owns filtered Git deltas and source identity. |
| `.github/workflows/` | `checks.yml` owns the shared fast, portable, release and full plans. `development.yml` posts the `development` result for Task pushes. `pr.yml` posts `PR metadata` for development PRs and the `development` result for non-Task heads. `full.yml` runs the full plan on each push to `staging` or operator dispatch. `staging.yml` and `production.yml` run the portable plan; staging releases require a green staging full run through `scripts/ci/full-run.ts`. Hotfix and manual releases add macOS native proofs. |
| `scripts/verify/` | Repository privacy and test-target verification. |
| `src/` | Application source enters through `cli.ts` and `dashboard/app/main.tsx`. |
| `src/backend/` | Backend services and runtime composition enter through `app/composition/runtime-composition.ts`. |
| `src/dashboard/` | The browser entry renders the operator app from `app/main.tsx`. |
| `tests/` | Tests, fixtures, helpers, and process entrypoints. |

`npm run build:observer-policy` prepares the ignored Windows observer policy artifact under
`node_modules/.cache/relay/`; runtime package prehooks and the Vitest/Vite configs call it. [Guards and tests](guards-and-tests.md#contract-fingerprints-and-build-id)
owns the contract fingerprint and build id.
`npm run web:build` produces the dashboard bundle in `dist/`. `npm run build:backend` bundles every entry that
`src/backend/app/host/backend-entry.ts` registers into a generation folder, `dist/backend/<hash of its bytes>/app/`, each behind an `<entry>.js` file beside `app/` that
turns on Node's compile cache; packages stay in `node_modules`. `dist/backend/current` names the published generation. Only `buildRelay` writes `dist/backend`, and only while it holds
the profile launcher bind; any other build goes to a private folder outside `dist/backend`. `npm run dashboard:prod` and `relay.cmd` run
`scripts/dev/relay-start.ts` under plain Node: it takes the bind first, builds in a short-lived tsx child that receives the bind, and
only then imports and runs that generation's launcher on it. A generation is written in a staging folder, renamed to its name and never
changed again; replacing the `current` pointer file is the one switch. A running Relay starts every process from its own generation. A start
that loses the bind waits on the bind for the generation the owner names, reopens the owner from it, and never launches. So the production backend runs with no tsx; development runs the TypeScript source through tsx. Every process and thread start resolves
its entry through `backend-entry.ts`.
Briefs, receipts, and task evidence live in the main checkout's gitignored `.work/` folder. The [Conventions](../../AGENTS.md#pr-instructions) own worktree naming and lifecycle.

`src/backend/runtime/writes/recovery-activity.ts` owns retained-run recovery read activity, action notes and required captures. `src/models/run/recovery-activity.ts` owns its exact operation identity and task-compatible note path.

`src/backend/systems/ucpath/driver/transaction-findings-operation.ts` owns the shared Smart HR result-list/detail read and its complete-only operational projection. `src/models/ui/ucpath-transaction-findings.ts` owns findings, displayed Requested time and population accounting. The UCPath UI registry keeps candidate findings recipes outside its verified registry until live match counts and visibility are confirmed.

`src/backend/runs/queries/run-detail/ucpath-findings.ts` verifies retained registered-task findings, their held-check acknowledgement and closed recovery activity for a parked termination. `runtime/writes/recovery-activity.ts` runs that read within the existing bounded session/capture owner. `src/models/dashboard/ucpath-findings.ts` owns the wire shape; `src/dashboard/surfaces/run-detail/logs/ucpath-found-model.ts` maps it into the existing table. Pending selector provenance grants no resolution authority.

`src/models/dashboard/run-detail.ts` composes the Run Detail response and exposes the timeline, identity gate, parked write, captures, and Logs schemas in `src/models/dashboard/run-detail/`.

`src/models/ocr/review-record.ts` owns canonical record fields and operator-added source provenance shared by review revisions, OCR commands and approved members; the leaf schema keeps workbook reference models independent of review graph initialization.

`src/models/run/display-name.ts` owns the browser-safe run display-name schema; command and run records share that leaf.

`src/backend/runs/queries/activity-timing.ts` owns successful-root timing shared by the Analytics summary and population producers. `src/backend/runs/queries/activity-analytics.ts` assembles the Activity report, including volume, outcome splits, failure-step counts and median duration.

`src/backend/runs/queries/storage.ts` owns the composition-scoped verified backup observation and compact bootstrap projection; `src/backend/storage/sqlite/storage-doctor.ts` owns backup verification and the ordered storage health-cause classification.

`src/models/dashboard/workbook-library.ts` owns spreadsheet catalogue and action wire shapes.
`src/backend/storage/sqlite/workbook-library.ts` names the `WorkbookLibrary` repository interface used by the authority.
`src/models/dashboard/run-outputs.ts` owns intended workbook and worksheet ZIP output facts shared by retained plans and Confirm.
`src/backend/storage/sqlite/workbook-library-repository.ts` owns catalogue and content revision checks, action receipts, Sync key witnesses and per-workflow last-used source selections. `src/backend/storage/sqlite/workbook-library-upgrade.ts` identifies active runs that block retirement of workbook revisions. `src/backend/storage/sqlite/workbook-migrations.ts` defines the library's schema migrations and forward conversions, including migration 38's `workbook_payloads`: each distinct workbook is stored once as canonical JSON addressed by its sha256, and the library, creation, named-version and snapshot rows name it by `workbookDigest`. `src/backend/storage/sqlite/workbook-storage-shared.ts` holds the storage helpers used by the repository and migrations. `src/models/config/authority-schema-versions.ts` owns the authority application id and schema-version lists; SQLite migrations re-export those bindings. `src/models/config/authority.ts` owns the authority table registry and upgrade-record schemas. `src/backend/storage/sqlite/migrations.ts` owns the build-envelope schema version and the migration statements.

`src/models/profiles/profile-identity.ts` owns the derived name/initials runtime shape.
`src/backend/storage/configuration/protected-settings-upgrade.ts` owns stopped source authentication and
protected-value retirement; `src/backend/storage/maintenance/protected-settings-upgrade.ts` sequences its
verified backup and canonical replacement before runtime composition.

## Source tree

```text
src/
├── backend/{accounts,app,assistant,logs,processing,profiles,runs,runtime,storage,systems,
│            transports,workbooks}/
├── dashboard/{app,assets,client,ds,kit,lib,public,state,surfaces}/
├── models/{artifacts,config,dashboard,events,failures,fields,intake,notifications,ocr,people,
│           preflight,processing,profiles,providers,run,runtime,sessions,storage,systems,task,trust,
│           ui,validation,workflow,workflows,write-safety}/
├── rules/{activity,commands,crm-doc-download,i9-check,identity,intake,kronos,matching,normalization,
│          notifications,onboarding,preflight,redaction,runs,separations,sessions,spreadsheets,
│          storage,time,ucpath,validation,work-study,workflow,write-safety}/
├── workflow-kit/validation/
├── workflows/{crm-doc-download,emergency-contact,emergency-contact-member,i9-check,
│              i9-check-start,i9-lookup,ocr,ocr-page,onbase,onboarding,person-lookup,
│              separations,ucpath-check,work-study}/
└── cli.ts
```

A deepened module keeps its moved implementation in private files that only its own folder imports;
callers and tests use its interface file. A deepening ticket lists its module folder,
interface files and private file globs in `tests/architecture/tooling/helpers/module-interfaces.json`
in the same pull request.

### Backend

`storage/maintenance/account-deletion.ts` owns captured local-account erasure and startup continuation.
`storage/maintenance/custody-availability.ts` owns the Windows maintenance refusal shared by backup/export, restore, retirement, upgrades, layout migration and ready-account deletion. Normal reads and initial profile cleanup remain outside that contract.
`runtime/browser/native-browser-focus.ts` activates the exact owned Duo process and captured Relay return target on macOS and Windows.

Paths in this table are relative to `src/backend/`.

| Path | Ownership |
| --- | --- |
| `assistant/` | The tool-calling agent turn (`service.ts`), opaque references and operator-text masking (`references.ts`), structured reply source-contract resolution and server constructors (`replies.ts`), tool plugins per domain with the registry and hash-pinned workflow facts (`plugins/`), private profile-token authorization, once-consumable canonical actions and the session start owner with its claim port. Profile SQLite owns grants, chats and actions, and the conversation history the service accepts, replays and settles. |
| `accounts/` | ChatGPT OAuth, verified account and usage state, and the shared Responses OCR/assistant transport. The private `chatgpt-responses-decoder.ts` bounds and reconciles stream events and builds value-free diagnostics. `chatgpt-account-service.ts` owns the request, reader and usage updates. Account-specific model catalogs and bounded strict namespaced function turns use the same selected-account owner; production functions require their current canonical availability and authorization gates; absent verified model policy refuses inference. Browser-safe account and sign-in lifecycle schemas live in `models/dashboard/chatgpt-account.ts`; HTTP routes own the latest account attempt. |
| `app/` | Installed runtime bootstrap and assembly enter through `composition/runtime-composition.ts`. `bootstrap/preview-dashboard.ts` owns the standalone preview backend and serves the admitted temporary seed read-only. `config/launch-workspace.ts` checks launch paths without initializing an installed runtime. |
| `app/composition/` | Storage, dashboard, and worker dependency assembly. `profile-runtime.ts` supplies the signed-in profile runtime's settings, credential inventory, and storage diagnostics. `profile-credential-inventory.ts` composes credential maintenance assessment, including stopped machine-control inventory; `storage/maintenance/profile-inventory.ts` owns canonical copy/resource membership and retained browser-root validation shared with stopped READY-profile upgrade. Its required `ProfileBrowserClosure` port binds browser work to the actual runtime admission or the finite flat-store lease. `storage/maintenance/upgrade.ts` runs profile SQLite upgrade and the separate stopped machine-control upgrade. `startup-person-stores.ts` binds runtime dependencies for registered-person startup maintenance. Ordinary sign-in remains current-only. `shutdown-backup.ts` supplies stopped-machine custody, startup standing and browser closure to shutdown backup. `storage/maintenance/existing-data-backup.ts` owns the raw-byte flat native6 archive writer for startup migration and stopped CLI backup; registered-person SQLite backups remain in `upgrade.ts`. `storage/maintenance/existing-data-backup-files.ts` owns strict schema2 flat archive source/receipt membership, private copy and independent verification without opening authority databases. `storage/maintenance/cancel-queued-runs.ts` owns digest-bound offline cancellation of never-claimed flat native6 queues, using the finite `AuthorityDatabase.cancelQueuedRunsNative6` transaction and shared run transition/row-update primitives; `storage/maintenance/process-closure.ts` supplies the current startup and offline process/open-file/cwd absence checks. `storage/admission/bootstrap-admission.ts` runs the verified flat-store start-clean migration before profile composition; `storage/admission/installation/flat-start-clean.ts` owns its durable deletion intent. `storage/admission/installation/installation-adoption.ts` owns empty-registry publication. |
| `app/composition/dashboard/` | `compose.ts` retains the public exports. `runtime-contracts.ts` owns runtime and input contracts. `runtime-startup.ts` owns the public runtime wrapper and reverse startup unwind; `runtime-resources.ts` owns synchronous environment and authority preparation. `worker-process.ts` owns worker launch, control and spawning. Its private `worker-process-capacity.ts` computes demand and selects available members. `profile-session-routes.ts` owns public profile, session and onboarding routes and application HTTP binding. `shutdown-custody.ts` owns runtime detach, application stop and backup custody classification. `timeline.ts` owns timeline admission and polling. `write-safety.ts` binds write resolution, canonical artifacts, intake parsing and trust readers. `notification-wiring.ts` binds notification publication and route projections. `queue.ts` binds the queue projection to its store reads and process facts, and folds the navigation replica on its first Queue-day read. `run-detail.ts` composes the run-detail reads on main and in the lane. `read-lane-entry.ts` starts the dashboard lane with a closed list of read-module loaders. `copy-samples.ts` serves a copy profile's seeded sample Sessions cards and refuses every command on a sample run. `dashboard-reads.ts` composes the shared queue, activity, and notification readers. `shell-reads.ts` composes the shell bootstrap, calendar and search readers. `preview-store.ts` opens the seed and its bound archive read-only. `storage/sqlite/read-lane-admission.ts` pairs the archive and timeline sidecar. The private `history-archive-admission.ts` validates the archive binding and reads its timeline behind `isolated-history-store.ts`. `preview-run-read.ts` serves Run Detail reads in the preview process. `preview-reads.ts` mounts the existing read routes, and `preview-preflight.ts` explains which run prerequisites require sign-in. `dashboard-wiring.ts` owns installed startup orchestration, worker and command wiring, shell and API assembly, HTTP startup and observer polling. |
| `app/registries/` | Workflow module composition from `src/workflows/registry.ts`, task, step-proof, and test-target registration. `task-registry.ts` composes system, processing, and workflow task stores. |
| `logs/` | Spans, observed data, artifacts, and diagnostics. `debug-events.ts` owns repository-backed debug persistence and redaction. `emergency-faults.ts` constructs boot faults for the native local timeline spool. `duo-diagnostics.ts` writes closed Duo codes and timings under the admitted machine root’s `logs/`, rotating four files of at most 256 KiB each; request and profile identifiers never enter these files. |
| `logs/diagnostics/` | Diagnostic capture and retention. |
| `processing/` | Extraction, normalization, OCR, provider calls, roster processing, and spreadsheets. Task families register beside their implementations. `providers/nominatim-owner.ts` owns the parent serial geocode queue and worker IPC client; `providers/geocode-adapters.ts` owns provider request/response mapping. `ocr/tasks/read-approved-records.ts` exposes that read to workflow graphs. `providers/chatgpt-ocr-adapter.ts` owns the fixed OCR model and scoped page reader shared by the canonical provider adapter and the fixed Settings diagnostic. |
| `profiles/` | Control-authenticated registry, credential inventory and session authority. `profile-runtime.ts` composes selected-profile storage and work activity. Its private `profile-runtime-logout.ts` owns logout, cold continuation, and shutdown custody. `profile-session.ts` owns private draft/session publication and the Duo re-enrolment operation with its commit hold, `login-change.ts` owns the Relay login change and its interrupted-change restore, `profile-onboarding.ts` owns issued draft attempts and verified method receipts for sign-up and re-enrolment drafts, and `onboarding-duo.ts` defines the provider capability contract. Browser enrollment lives in `runtime/browser/onboarding-duo-provider.ts`. `profile-errors.ts` owns shared profile refusals. Native verifier publication and its cryptography live in `storage/configuration/verifier-store.ts` and `storage/configuration/synthetic-verifier.ts`. Browser-safe schemas live in `models/profiles/`. |
| `runs/lifecycle/startup-crash-recovery.ts` | Startup process-closure receipts, dead-worker run reconciliation and previous-day pristine queue cancellation before work admission. |
| `runs/` | Run commands enter through `commands/command-service.ts`, with lifecycle changes owned by `lifecycle/run-record-service.ts`. |
| `runs/commands/` | `command-kernel.ts` coordinates operator command admission, dispatch, and settlement. `command-arms.ts` checks the command partition, `command-application.ts` and `command-refusal.ts` construct outcomes, and `command-replay.ts` authenticates replay and unsettled admission. `run-command-context.ts` handles run and workflow identity and lifecycle results. `start-command.ts`, `run-lifecycle-commands.ts`, `gate-command.ts`, `write-resolution-command.ts`, `intake-commands.ts`, `notification-commands.ts`, `worker-pool-commands.ts`, and `settings-command.ts` apply their respective commands. |
| `runs/commands/write-command-target.ts` | Projects opaque write occurrence tokens and resolves them through private intent authority at HTTP ingress. |
| `runs/queries/explorer.ts` and `explorer-review-spec.ts` | Definition-derived Explorer catalog and operator review: run options, scoped session requirements, ordered page/source cards and declared outcomes. |
| `runs/queries/run-detail/read-lane.ts` | Run Detail lane dispatch, refusal mapping and single-snapshot panel batches. `src/models/dashboard/run-panel-batch.ts` bounds batch requests and responses. |
| `runs/commands/command-refusal.ts` | Shared command rejection construction; runtime recovery imports it directly. |
| `runs/lifecycle/` | Import `run-record-service.ts` for run creation, claims, recovery, and settlement. Its private modules handle queued cancellation, recovery, and terminalization. `run-lifecycle-outcome.ts` supplies their shared refusal and journal helpers. |
| `runs/projections/` | Import `run-queue-projection.ts` for Queue days, rows, Activity and Logs reads. It coordinates the modules in its private `run-queue-projection/` folder. `run-timeline-fold.ts` folds timeline events and indexes observed log entries for the Logs observer. |
| `runs/projections/run-queue-projection/` | `projection-activity.ts` serves indexed and fixture Activity reads. `projection-day-cache.ts` certifies and reuses days, and `projection-day-reads.ts` frames navigation reads and waits for the authority fold. `projection-day-builder.ts` assembles days and their proof with worker cards from `projection-worker-cards.ts`. `projection-row-reads.ts` opens snapshot-scoped reads, and `projection-rows.ts` assembles rows with `projection-row-evidence.ts` and `projection-row-pipeline.ts`. `projection-worker-authority.ts` owns the published worker authority and its background and foreground observations. `projection-logs.ts` owns the Logs cursor, generation, health and timeline fold, and `projection-background-poll.ts` routes each paged background read to the Logs and the worker authority. `projection-authority-fold.ts` owns the authority position, cursor, generation, health and fold waits, and `projection-publications.ts` decides the row patches or snapshot each refresh publishes. `projection-types.ts` defines the read contracts. |
| `runs/provenance/` | Import `evidence-receipt.ts` for receipts and `task-provenance.ts` for task evidence. Only `evidence-receipt.ts` imports `receipt-persistence.ts`, which reads retained evidence and inserts the derived receipt. |
| `runs/queries/` | Import the read owner for each resource, such as `run-detail.ts` for detail or `canonical-runs.ts` for admitted run reads. |
| `runs/start/` | Import `plan.ts`, `rerun.ts`, or `recovery-plan.ts` to build the corresponding start candidate. |
| `runs/trust/` | Canonical run readers and receipt services. |
| `runs/start/recovery-plan.ts` | Checkpoint continuation admission and completed-transaction validation. Rerun planning and readback live in `rerun.ts` and `rerun-values.ts`, with shared source-plan validation in `rerun-source.ts`. |
| `storage/sqlite/run-continuation.ts` | Owns the shared run-bound checkpoint reader and validates durable continuation issuance and exact retained checkpoints and gates. `run-continuation-delegation.ts` authenticates original child groups for failed-child replacement and terminal evidence reuse. |
| `runtime/` | Browser sessions, checkpoints, execution, gates, policies, preflight, scheduling, settings, workers, and writes. `browser/browser-session-factory.ts` owns authenticated worker session acquisition and reuse. `browser/command-browser.ts` owns profile-scoped manual command acquisition, cancellation and proven native/authentication closure. `browser/native-browser.ts` owns Playwright persistent-context launch, native probing and page/context close proofs; its probe port supplies storage with closure results without raw browser access. `browser/profile-browser-closure.ts` composes that driver with storage registry custody. `browser/onboarding-duo-provider.ts` owns browser enrollment for the profile onboarding contract. `browser/fast-duo-extension.ts` stages their allowlisted extension files. `browser/workflow-duo-provider.ts` brokers public assertions under the current admitted worker or command ceremony scope. `workers/worker-session-state.ts` owns the per-system worker browser session state, its transition table and the health derived from it. |
| `runtime/preflight/report-service.ts` | Dashboard and workflow readiness reports, with one command replay namespace and a shared single-flight and start window for reruns. |
| `runtime/browser/` | `browser-session-factory.ts` serves worker leases. `workflow-browser-server.ts` owns worker attachments and login turns, scoped by `app/composition/dashboard/workflow-browser-scope.ts`, and `workflow-browser-client.ts` carries CDP and login requests over worker IPC. `parent-login-mutex.ts` serializes workflow and manual Sync sign-ins in the dashboard. `shared-browser-host.ts` manages tab lifetime and `workflow-browser-chromium.ts` launches the registered native profile. `command-browser.ts` serves standalone command scopes. |
| `runtime/execution/` | `run-executor.ts` admits and drives a claim and settles interruption or failure. `run-execution-plan.ts` validates continuations and prepares replay. `run-execution-walk.ts` traverses the graph and builds terminal results. `run-execution-task.ts` owns task attempts, provider wiring, and checkpoints. `run-execution-contract.ts` defines the execution and delegation ports, `run-execution-outcome.ts` defines outcomes and control errors, and `run-execution-write.ts` defines the write port, park signal, and PayPath recheck lookup. |
| `runtime/workers/` | Import `worker-pool.ts` for worker membership or `worker-loop.ts` to run a worker. The pool keeps idle retirement policy in the private `worker-pool-idle.ts` module and the bounded wait for an exited member's settlement in the private `worker-pool-settlement.ts` module. |
| `runtime/writes/` | Import `write-sequencer.ts` to stage and settle a fenced write or `write-recovery.ts` for retained recovery. The sequencer and recovery share `bounded-task.ts` and `idempotency-probe.ts`. |
| `runtime/writes/write-sequencer/` | Private modules own transaction staging, probes, failure evidence, task diagnostics, and shared port types. `transaction-admission.ts` resolves retained intent and probe eligibility, and `transaction-preview.ts` projects the dry run. `write-settlement.ts` records write outcomes or parks uncertainty, `settled-write-reuse.ts` replays matching retained writes, and `inline-write-recovery.ts` corroborates the current run's retained intent. `write-fence.ts` builds the durable fence and applies the compare-and-swap. `saved-effect-verification.ts` checks the result on the retained driver. |
| `storage/` | Admission, artifacts, configuration, events, maintenance, and SQLite persistence. `artifacts/artifact-sink.ts` owns shared sink contracts and conflicts; `artifact-sink-projector.ts` owns destination locking and atomic head/ack settlement. `named-file-output-sink.ts` publishes retained artifacts to absent named destinations. `app/composition/worker/artifact-output.ts` binds publication to the source run's retained documents or I-9 tracker setting; the retention sink preserves its journal and derives the nine-column I-9 worksheet. `maintenance/browser-root-upgrade.ts` owns the stopped forward conversion to compact registry handles, verified metadata backup, exclusive directory moves and exact journal recovery. `browser-root-contract.ts` owns its strict persisted schemas; `maintenance/profile-custody.ts` owns retained browser membership and resource-closure rules shared by registry and inventory. `browser-roots.ts` owns the bounded external browser-root registry, durable launch/native intents, canonical worker/onboarding/command paths, native acquisition authority, and scoped profile cleanup under actual admission custody. Its probe port has no runtime implementation dependency; callers supply the native driver, and stopped control upgrade forwards that same explicit probe factory.  `maintenance/fixed-layout.ts` owns fixed-root forward journal schemas, exact move-prefix/tree checks, and operation-bound person activation claims. `maintenance/startup-person-stores.ts` owns registered-person startup standing, automatic restore, crash repair, forward upgrades, and startup coordination for the fixed-layout move. `admission/installation/fixed-layout-publication.ts` owns the lifetime-bound publication proof, directory moves and source fences. SQLite owns backup-checked configuration publication. `app/config/runtime-isolation.ts` resolves the platform host workspace (`LOCALAPPDATA/Relay` on Windows, the OS home application-data folder on POSIX); assets retain their repository root. `maintenance/flat-start-clean.ts` owns the finite flat credential layout, archive-bound deletion plan and exact replay membership; installation owns journaled effects and empty publication. `file-identity.ts` owns platform-specific exact metadata reads and shared in-memory and JSON file-identity comparisons; credential-safe-file exposes those identity operations with its file API. `private-path.ts` owns shared observed-path privacy policies, private directory/stage creation, file replacement and retained-resource flushes. `windows-private-path.ts` owns the lazy Windows native bridge, SID/DACL rules, exact NTFS identity/reparse validation and checked native resources; both Windows SQLite observers execute a checked CommonJS build of the shared policy. `windows-observer-policy.ts` binds that source build to its canonical inputs and digest; `scripts/build/windows-observer-policy.ts` prepares and checks it. POSIX observers run plain CommonJS with their original local checks. Callers retain path membership, content and operation identity checks. |
| `storage/admission/` | Import `bootstrap-admission.ts` for machine startup and `admission.ts` for bound runtime admission. Its private `copy-verifier.ts` checks the physical file and digest for read-only copies. |
| `storage/admission/admission/` | Private modules behind `admission.ts`. `admission-record.ts` holds the admission's private record and its binding. `path-checks.ts` builds the `checks` facet of scope and path checks; `liveness-scope.ts` owns the profile scope checks and the read-lane refusal. `machine-lease.ts` builds the `machine` facet of installation-lease pass-throughs, offline maintenance and the stopped control upgrade; `browser-registry.ts` builds the `browserRegistry` facet of browser-root registry custody. `profile-access.ts` captures a registered profile's access claim and its verify closure; `profile-issuance.ts` builds the `profiles` facet that issues profile admissions from that claim, and `profile-registration.ts` adds that facet's registration publication, startup registration proofs and canonical credential ownership checks; `profile-restore.ts` builds the `restore` facet and the restore custody of an issued profile; `pending-logout.ts` builds the `logout` facet of pending-logout settlement, completion and snapshot custody; `ready-upgrade.ts` builds the `upgrade` facet of stopped and startup profile upgrades and layout moves, `authority-backup.ts` adds its authority backup checks and `settings-upgrade.ts` its protected-settings upgrade and evidence-schema conversion seal. |
| `storage/admission/installation/` | Private installation control, registry, layout and stopped operation owners. Import the installation interface from `storage/admission/installation.ts`. |
| `storage/artifacts/` | Import `artifact-sink.ts` for publication contracts and `server-verified-artifact-reader.ts` for admitted reads. |
| `storage/configuration/` | Settings and canonical private credential persistence. `canonical-credential-store.ts` owns the three encrypted protected-settings, Duo and ChatGPT records, the external key/generation/counter/retirement head, and durable create/erase operations. `credential-store.ts`, `duo-credential-store.ts` and `chatgpt-credential-repository.ts` expose the purpose-specific records; `duo-signing.ts` owns public assertion validation and Node cryptography. `protected-settings-upgrade.ts` owns the stopped protected-document grammar, retirement transform and credential command-identity inspection. `credential-conversion.ts` verifies supported stopped predecessor credentials and their independent credential-free SQLite backup before conversion. `credential-key-custody.ts` owns OS keychain entries and non-secret key metadata. `credential-safe-file.ts` supplies private file reads, exact mutex custody and operation proofs. |
| `storage/events/` | Native timeline writers, readers, and emitters. `log-mutations.ts` owns the mirror protocol, `log-writer.ts` owns thread lifecycle and commit acknowledgements, `log-writer-batch.ts` owns flush triggers, and `log-writer-thread.ts` owns live writes to the two log databases. `local-debug-log.ts` owns the capped local timeline spool, verified import, development stderr mirror and closed profile-selection diagnostics. Recovery-scoped notes bind their exact durable activity and keep original action timestamps. |
| `storage/maintenance/` | Import `startup-person-stores.ts` for registered-person startup, `upgrade.ts` for offline upgrades, or `shutdown-backup-launch.ts` for shutdown backups. |
| `storage/sqlite/` | Database authority, repositories, migrations, process locks, backup inspection, recovery status, and deletion custody. `artifact-references.ts` owns recursive artifact identity and consumer traversal for deletion and managed inventory. `database-identity.ts` owns the application-ID and immutable installation/person binding digest. `timeline-repository.ts` owns ordered event persistence. `profile-local-databases.ts` owns the timeline and dashboard log schemas, FTS maintenance, and reconciliation against committed authority rows. `worker-slots.ts` authenticates reservation and retirement lineage for both live custody and isolated maintenance snapshots; `src/models/run/worker-control.ts` owns worker browser-observation schema and control refusal error. `readonly-authority-snapshot.ts` owns isolated source snapshots. `authority-database.ts` coordinates the admitted connection and its transaction and snapshot scopes. `authority-database/repository-binding.ts` assembles its repositories through the private factories in `authority-repositories/`. `authority-repositories.ts` owns the repository and hook contracts. `authority-connection.ts` owns the writable SQLite connection policy (foreign keys, secure deletion, WAL, full synchronous, busy timeout) shared with workbook-library test connections. `authority-errors.ts` owns connection refusals and stored-data integrity classification. `authority-stored-rows.ts` owns row validation and composite invariants, and `authority-run-evidence.ts` authenticates stored timeline, terminal, and write evidence. `authority-change-admission.ts` validates the closure of logged changes or the whole store. `authority-dashboard-snapshot.ts` captures an admitted dashboard snapshot and its worker facts. `dashboard-read-host.ts` owns the dashboard read lanes: read-only worker threads with their queues, waiters, cache and WAL checkpoint window. `read-lane-admission.ts` owns the lane start record and the admission each lane issues itself. `dashboard-read-lane.ts` is the storage-only lane entry its own tests start; the dashboard starts `app/composition/dashboard/read-lane-entry.ts`. `authority-inspection.ts` attests native schemas and images, `authority-upgrades.ts` applies migrations and verifies upgrade records, and `authority-stopped-reads.ts` owns read-only snapshots and inventories. `authority-change-log.ts` owns migration 31: the `authority_changes` log its capture triggers fill for every writer, the `run_references` link from JSON run ids to their source rows, and each table's dependency keys as trigger SQL. Both tables are derived, outside the table registry. `failure-note-removal-migration.ts` owns migration 34: it strips the note from stored failure-resolution commands, outcomes and audits and recomputes their request digests; the resolved failure keeps its note, and stopped inspection reads older rows through the same conversion. `startup-file-proof.ts` hashes the database and WAL in an isolated process for startup inspection reuse. Each `AuthorityDatabase` connection keeps a cursor in the log, admits peer commits through the logged closure, attests the schema on every schema-cookie move, and falls back to the whole-store check after a gap or prune. `sqlite/evidence-schema-upgrade.ts` validates stopped profile-name-domain evidence and plans frozen-owner certificates, and retires stored run inputs of the pinned earlier input generations (`RETIRED_INPUT_GENERATIONS`) as unchanged, unparsed history; `maintenance/evidence-schema-upgrade.ts` owns its closure, verified backup and replay sequencing. `AuthorityDatabase` publishes and reads the sealed conversion records in the upgrade journal, at most one per conversion id. `models/storage/evidence-schema-admission.ts` owns those value-free certificate, retirement and source digest contracts. `offline-restore.ts` owns automatic same-person backup selection and interrupted replacement replay. `restore-write-fences.ts` refuses evidence loss; `same-person-restore-candidate.ts` binds immutable identity and runtime roots. `maintenance/automatic-restore-files.ts` binds retained files and exact recovery membership. `maintenance/shutdown-backup-launch.ts` owns the pending quit-time backup record, detached finisher launch and stopped registered-person backup. `maintenance/clean-shutdown-backups.ts` prunes shutdown pairs only with three provably newer verified keepers and protects upgrade archives. `maintenance/isolated-library-import.ts` imports or refreshes a verified person backup's Spreadsheets library in a signed-up staging or development person; [the installation reference](clock-config-secrets.md#isolated-library-import) documents its call. `maintenance/session-backups.ts` takes one verified in-session backup per hour while the dashboard runs, copied and inspected on a worker thread, and keeps only the newest. The pure `storage/source-closure.ts` owns `AuthoritySourceClosureUnprovedError` and private failed-resource retention without authority or resource accessors. |
| `storage/sqlite/authority-database/` | Private database jobs reached through `authority-database.ts`. `stopped-inventories.ts` reads profile maintenance and incomplete-onboarding inventories and browser custody for stopped profiles and restore candidates. `flat-archive-inventory.ts` verifies a flat archive's settings and fixed paths. `flat-queued-run-cancellation.ts` captures and cancels a flat native6 database's queued runs under an exclusive installation lease. Its private `flat-queued-run-settlement.ts` writes each cancelled run's transition and evidence in the same transaction. `fixed-layout-activation.ts` publishes and verifies the fixed-layout Settings activation. `registered-person-startup.ts` classifies and inspects registered startup stores and repairs the run-search projection. `stopped-upgrades.ts` inspects, applies and compacts stopped upgrades and reauthenticates startup logout operations. `evidence-schema-inspection.ts` plans stopped evidence conversions, and `evidence-schema-conversion.ts` records and reads the sealed conversions. `read-only-inspections.ts` admits the read-only copy, identity, span-root and timeline-page inspections. `recovery-evidence-inspections.ts` visits the timeline with its recovery evidence and reads a preserved suspect's recovery evidence at any openable schema. `pending-logout.ts` resumes and settles profile logout. `pending-logout-custody.ts` owns the source, publication and completion proofs, including the transaction's preimage and postimage. `history-lanes.ts` owns history attachment and checkpoint custody. `change-position.ts` reads the authority change cursor and proves retained intervals for table and run readers. `queue-day-reads.ts` owns queue day counts, attempts and their change-window reads. `activity-reads.ts` reads application activity, dependency visibility and terminal evidence. `run-summary-reads.ts` owns summary and calendar reads, schema inspection, and search projection registration and rebuilds. `profile-custody.ts` reads admitted profile, browser and authentication custody and retained references. `diagnostic-retention.ts` sweeps ordinary diagnostic files and records retained bundles. `run-deletion-files.ts` resumes and settles artifact file deletion from the committed run tombstones. `crash-recovery.ts` handles interrupted runs and their leases. `run-terminalization.ts` settles successful and failed runs and lifecycle evidence. `terminal-evidence-checks.ts` validates execution and terminal evidence, `stored-terminal-dependencies.ts` verifies stored checkpoints and dependencies, and `terminal-result-rows.ts` writes result and failure rows. `write-confirmations.ts` settles confirmed writes and proved present or absent parked writes with their durable evidence. `native-rows.ts` decodes and stores native rows through the connection statement caches. `read-snapshots.ts` owns read snapshot lifetime, projection memo reads and peer-source validation. `transaction-scope.ts` owns write transactions, savepoints and post-commit callbacks. `native-open.ts` admits and opens native connections, with `native-schema.ts` owning schema checks and migration. `startup-checkpoints.ts` checks and publishes startup checkpoint evidence. `native-closure.ts` owns native shutdown and committed backup reads. `repository-binding.ts` assembles the private repositories through their narrowed ports. `native-repository-binding.ts` binds the native read and mutation protocols, and `assistant-repository-binding.ts` binds assistant storage to the admitted profile and epoch. |
| `storage/sqlite/authority-repositories/` | Private repository factories; import `authority-database.ts` instead. The folder holds the diagnostic bundle, notification, start plan, Duo ceremony lease, worker pool, and run session factories, plus `run-outcome-records.ts` (run state facts, failures, dry-run and gate results, settlements, confirmed transactions, config snapshots, and deleted runs), `evidence-receipts.ts` (OCR extractions, evidence receipts, and run checkpoints), `command-journal.ts` (commands, command audits, and command identity admission), and `lifecycle-journal.ts` (run lifecycle commands and audits). `lifecycle-command-lookups.ts` batches a read snapshot's lifecycle commands for the journal. `delegation-dependencies.ts` holds delegation manifests and dependencies with their retry and settlement, `delegation-read-memo.ts` holds the delegation reads one read snapshot or write transaction may reuse, and `delegation-operations.ts` binds the delegation authenticators to the database's own repositories, so neither module holds them all. `write-intents.ts` holds the write intent and attempt repositories, and `write-intent-rows.ts` holds their row reads and writes with the fence and business-key admission, which the database's own write commits share. `run-rows.ts` holds the run row reads, the one run-row write and the guarded mutation, which the database's own lifecycle transitions share; `run-admission.ts` holds the application admission holds and the enqueue that honours them; `run-claims.ts` holds worker claims, their temp claim routes and the heartbeat renewal; `run-queries.ts` holds the run reads, the canonical run page and run deletion; `run-mutations.ts` holds the guarded lifecycle, cancellation, pause and envelope edits. `native-operations.ts` binds the operations that need the native handle to the open database, so the shared connection contract carries no handle. Only the coordinator and its private repository binding import the factories. Each factory declares the connection members it uses from the shared internal connection contract. `connection.ts` is that contract. |
| `systems/` | Browser-system sessions, drivers, UI registries, and tasks. CRM, I-9, Kuali, New Kronos, OnBase, and UCPath have driver implementations. Old Kronos and ServiceNow have unwired drivers. SharePoint has a workbook download driver used by the library. I-9 owns name-based employee search and Section 2 summary reads; its UCOP login uses the shared UCSD SSO and backend Fast Duo path. |
| `systems/crm/` | Import `task-registry.ts` for CRM tasks or `session-provider.ts` for its authenticated session. |
| `systems/kuali/` | Import `task-registry.ts` for Kuali tasks or `session-provider.ts` for its authenticated session. |
| `systems/kuali/driver/` | Import `interpreter.ts` for the Kuali browser driver and `ui-registry.ts` for semantic UI entries. The registry composes the RRSS identity, read, finalization, and Action List rows. |
| `systems/new-kronos/` | Import `task-registry.ts` for New Kronos tasks or `session-provider.ts` for its authenticated session. |
| `systems/new-kronos/driver/` | `interpreter.ts` owns the employee search, timecard visit, and subject and range proof. Its private `timecard-grid-reader.ts` pairs the panes by row UID, validates headers and cells, and reads the virtualized grid. |
| `systems/ucpath/` | Import `task-registry.ts` for UCPath tasks or `session-provider.ts` for its authenticated session. |
| `systems/ucpath/driver/` | Import `interpreter.ts` for the UCPath browser driver and the operation-specific UI registry for semantic lookup. `ui-registry.ts` composes the Person Org, Smart HR template, Smart HR search and Smart HR receipt rows. `person-org-operation.ts` owns search policy, identity checks, and assignment selection. Its private `person-org-page.ts` adapter implements search, drill, and Return to Search through the existing page port. `person-org-detail.ts` reads dates and rows from employment instances using the detail recipe exported by `ui-registry.ts` from `ui-person-org-detail.ts`. |
| `systems/browser-shared/` | Shared sign-in, authenticated application, and action-note behavior. `ucsd-sso-guard.ts` owns the browser-context guard installed at launch and used to bind credential submission to the proved SSO form and POST. |
| `systems/ui-task-links.ts` | Explorer task attribution from system registries. |
| `transports/` | CLI commands bind through files such as `cli/transactions.ts`, and dashboard HTTP binds through `http/http-server.ts`. |
| `transports/cli/` | CLI dispatch and command handling. `storage-command.ts` handles storage doctor, upgrade, and span-root repair and formats their output. |
| `transports/http/` | `http-server.ts` mounts dashboard HTTP routes and SSE subscriptions. `routes/operator-mutation-ingress.ts` owns same-origin loopback Host and Origin admission for browser mutations, including Preflight reruns. `routes/queue-reads.ts`, `routes/shell-reads.ts` and `routes/preflight-reads.ts` register the read routes shared by the installed and preview dashboards. |
| `transports/http/subscriptions/` | `dashboard-stream.ts` admits subscriptions and routes projection changes and notification arrivals. `stream-outbox.ts` owns the bounded subscriber queue, envelope delivery, overflow reset, and shared replay retention. `stream-snapshot.ts` owns day snapshot requests, framing, retry, and settlement at the folded baseline. `stream-sync-rows.ts` reads and publishes notification status, notification list, and Settings rows. `stream-run-panel.ts` owns serialized panel reads, retries, and committed-note delivery. |
| `workbooks/` | Typed workbook library: current content, ordered durable keyed writes, cell ownership, operation receipts, immutable creation proofs and run reference snapshots. `sharepoint-sync.ts` binds manual Sync to a fresh profile/settings/credential command and the authenticated SharePoint download. |
| `systems/sharepoint/driver/interpreter.ts` | Canonical workbook URLs, account authentication and GUID-pinned workbook reads through an owned command browser. The workbook composition injects its bounded browser transport. |
| `systems/browser-shared/command-session.ts` | Command input, browser scope and callback contracts shared by runtime acquisition and workbook composition. The runtime retains native custody and private Duo cleanup handles. |
| `processing/providers/sharepoint-browser-transport.ts` | Serializable same-origin Fetch streaming for SharePoint JSON proofs and workbook bytes, with exact response checks, byte bounds and reader cleanup. |
| `workbooks/workbook-library-error.ts` | Shared workbook failure class, used by library services, stored-data validation and transport adapters. Error codes and display text remain in `models/failures/error-catalog.ts`. |
| `workbooks/workflow-workbook-service.ts` | Creates a table workbook or patches a captured reference through the admitted library provider, composed in `app/composition/worker/run-resources.ts`. Original records and operation receipts supply replay proof. |
| `runs/workbooks.ts` | Authenticates captured workbook references, run-bound patches, native receipt events, Logs row choices and live-revalidated resolution commands. |
| `runs/workbook-references.ts` | Reads retained reference envelopes and authenticates worksheet evidence for run decisions. |

### Dashboard and shared packages

| Path | Ownership |
| --- | --- |
| `src/cli.ts` | CLI entrypoint. |
| `src/dashboard/app/` | `dashboard-app.tsx` composes renderer navigation, commands, and workflow data-source selection. `navigation/run-navigation.ts` validates exact served day/run destinations for notifications, search and linked Queue chips before opening Logs. |
| `src/dashboard/client/` | Shared backend transport, entered through `index.ts`, `queries.ts` and `commands.ts`, plus subscriptions. |
| `src/dashboard/ds/` and `src/dashboard/kit/` | Design system and specimen preview. `ds/ui.tsx` is the barrel; `primitives/` and `theme/` implement it. `kit.html` opens the preview, `kit/kit-page.tsx` composes it, and `kit/sections/` holds the specimens. |
| `src/dashboard/ds/primitives/` | Shared controls, tables, and overlays are exported to callers through `src/dashboard/ds/ui.tsx`. `primitives-panel.tsx` owns the Panel family, its card variants, and the Compare primitives. |
| `src/dashboard/state/` and `src/dashboard/lib/` | Resource hooks, bootstrap, day and served clock state; framework-free utilities live in `lib/`. `state/queue-wiring-adapter.ts` owns the Queue producer and its typed handlers. `state/activity-wiring-adapter.ts` owns Analytics population projection, snapshot-bound browse/export and exact run-detail admission. `state/spreadsheet-wiring-adapter.ts` owns saved workbook reads, drafts and versioned Save. |
| `src/dashboard/state/run-wiring-adapter.ts` | Run Logs panel state and command wiring. `run-log-adapter.ts` reads, validates, retains and projects log snapshots. `run-log-notes.ts` supplies operator-facing state labels, refusal text and run-level notes. |
| `src/dashboard/surfaces/` | The [surface guide](../../src/dashboard/surfaces/AGENTS.md) names the component and model entries. `surfaces/shared/` holds cross-feature components. Run-detail Logs presentation lives under `run-detail/logs/`; the Logs sample and the spreadsheet mock library live under `tests/support/fixtures/dashboard/`. The notification rail reads one `InboxWiring` (`notifications/notification-rail-model.ts`). The test composition injects sample Logs, notifications, search, Sessions and Analytics through `WorkflowComposition.harness`, `sessionsHarness` and `useActivityReport` in `app/workflow-sources.ts`. Intake session resources live in `state/intake-wiring-adapter.ts`; command verification lives in `intake/intake-command-model.ts`. |
| `src/dashboard/surfaces/intake/` | `intake.tsx` owns the roster review session shell. `source.tsx`, `mapping.tsx`, `validation.tsx`, `manifest.tsx`, `rerun.tsx`, and `outcome.tsx` render its stages. `intake-model.ts` owns presentation facts and text, and `intake-command-model.ts` owns command verification. |
| `src/dashboard/surfaces/queue/` | `queue.tsx` renders the served day list. `queue-row.tsx` renders a row and its footer, with member lists in `queue-members.tsx` and chips and attempt selection in `queue-chips.tsx`. `queue-model.ts` owns Queue list and member presentation. `queue-row-model.ts` projects row presentation from the served surface. |
| `src/dashboard/surfaces/run-detail/` | Import `log-panel.tsx` for Run Detail or `log-panel-model.ts` for its served states. |
| `src/dashboard/surfaces/run-start/` | Import `run-start.tsx` for Confirm and `run-launch.tsx` for launch and rerun presentation. The dialog wires `run-start-sections.tsx` and `run-start-footer.tsx` to `run-start-lifecycle-model.ts`. The kit renders typed input and References and exposes the manual omission form from `run-start-omission-facts.tsx`. |
| `src/dashboard/surfaces/settings/` | Import `settings.tsx` to render the Settings routes backed by served resource and draft models. |
| `src/dashboard/surfaces/shell/` | Import `hub-shell.tsx` for the loaded dashboard shell and its navigation, account, and assistant controls. |
| `src/dashboard/assets/` and `src/dashboard/public/` | Bundled assets and static public files. The Logs preview lives under `public/logs-preview/`. |
| `src/models/` | Browser-safe schemas, contracts, and API shapes. System and workflow task contracts live under `systems/` and `workflows/`; canonical fields and the shared spreadsheet field catalog live under `fields/`. `fields/registry.ts` owns the canonical field table. `fields/field-match.ts` resolves normalized labels and aliases to canonical field IDs. `fields/field-definition.ts` seals entries, `fields/field-coercers.ts` owns shared coercers, and `fields/header.ts` owns header normalization and the SSN schema. `failures/error-origins.ts` owns the closed constructor-bound cause vocabulary and its value-free serializer shared by backend events and browser reports. `failures/error-catalog.ts` owns task-code normalization for durable failures and their served recovery declarations. It is the sole importer of the five private error row fragments for assistant and ChatGPT, profile and Duo, storage and workbooks, runs and workers, and remaining task codes. |
| `src/models/dashboard/` | Import the served wire schema from its resource module, such as `projection.ts` for day projections, `notification-wire.ts` for notification rows and their projections, or `run-detail.ts` for detail. |
| `src/models/intake/` | Import `wire.ts` for intake HTTP contracts, `session.ts` for retained session facts, and `manifest.ts` for durable and terminal manifest schemas. |
| `src/rules/intake/` | `manifest-build.ts` owns manifest assembly, rerun comparison, and enqueue readiness. `row-validation-identity.ts` derives rejection IDs and input hashes. `manifest-row-issues.ts` checks the row and totals invariants shared by both manifest schemas. |
| `src/models/run/` | Import `record.ts` for authoritative run state or `summary.ts` for read-side run facts. |
| `src/models/systems/` | Import the task contract named for the system and operation, such as `ucpath/search-person-org.ts`. |
| `src/models/ui/` | Import `driver.ts` for the shared driver contract and operation modules such as `ucpath-hire.ts` for system-specific UI facts. |
| `src/models/workflow/` | Import `graph.ts` for workflow nodes and `canonical-input.ts` for admitted workflow inputs. |
| `src/models/workflows/` | Import workflow-specific task and result contracts directly, such as `separations/result.ts`. |
| `src/models/storage/storage-status.ts` | The one storage status definition: health causes, recovery inspection, restore candidates and eligibility, backup health and backup service state, span reconciliation, protected-settings and upgrade-journal inspections, doctor counts and authority, and the bootstrap storage summary. The backend doctor report (`backend/storage/sqlite/recovery-contracts.ts`) and the dashboard wire (`models/dashboard/storage.ts`, `models/dashboard/bootstrap.ts`) are built from these same schema objects. |
| `src/models/storage/file-identity.ts` | Exact JSON file-identity values shared by credential, installation and logout witnesses: safe numbers or canonical decimal strings. |
| `src/models/people/hire-employee.ts` | Validated hire employee facts shared by Onboarding planning and system write targets. |
| `src/models/ui/ucpath-hire.ts` | Hire targets, complete findings, staged wizard states, permanent keys and independently verified filing proofs. Each hire task contract lives in its canonical `models/systems/ucpath/<task>.ts` file; `hire-contract.ts` shares read/subject metadata. `backend/systems/ucpath/driver/hire-operation.ts` and `hire-ui-registry.ts` own the hire browser family; `rules/ucpath/hire-verdict.ts` refuses incomplete or uncertain discovery. |
| `src/models/ui/i9-creation.ts` | Separate profile and remote-record targets, staged states, permanent keys and saved-effect proofs. `backend/systems/i9/driver/creation-operation.ts` owns their browser operations; the I-9 store binds their prepare, commit, probe and verification tasks. |
| `src/rules/runs/run-timeline-owner.ts` | Recorded node ownership shared by Queue, Run Detail, Assistant Logs and committed live notes. |
| `src/models/dashboard/queue-revision.ts` | Applies a heartbeat's row revision to a held Queue row: revision, update time, pause control and action versions. The client applies `advance-queue-revision` day patches with it. |
| `src/models/dashboard/queue-parent.ts` | Queue visibility classification shared by native summaries, projections and browser consumers. Queue surfaces carry one nullable parent fact; stored run shapes remain scheduling authority. |
| `src/models/dashboard/activity.ts` | Activity report, volume, AS1 report selection, and AP1 population, browse and export schemas. |
| `src/rules/activity/` | `activity-volume.ts` owns the calendar limits and instant grammar used to build reporting periods and buckets. `activity-time-zone.ts` validates reporting zones. `activity-stats.ts` derives report statistics and display text. |
| `src/models/workflows/person-lookup/result.ts` | Person Lookup terminal result schema shared by its definition, retained CRM proof and OCR outcome fold. |
| `src/models/config/` | Settings grammar, isolation shape, and immutable configuration snapshots. `authority-schema-versions.ts` owns the authority application id and schema-version lists. `person-preferences.ts` owns the strict person appearance/shell values and neutral defaults; snapshot preference fingerprints are independent of execution config fingerprints. |
| `src/models/config/dashboard-workflow-sources.ts` | Closed source policy for public, Assistant-only, and hidden dashboard workflows. Its startup parser checks source values against the workflow declarations. |
| `src/models/workflow/review-spec.ts` | Strict step-owned Explorer page, line, field-source and branch-label declarations. `src/models/dashboard/explorer-review-spec.ts` owns their generated wire shape. |
| `src/models/workflow/dry-run.ts` | Browser-safe preview stage accounting, typed sample provenance and reserved sample detection. |
| `src/workflow-kit/fingerprints.ts` | Pure, browser-safe workflow contract and task implementation fingerprints, and `WORKFLOW_KIT_VERSION`. `backend/runtime/build-id.ts` owns the worker-scoped app build id. |
| `src/models/events/` | Timeline, stored confirmed-action, and confirmation-proof schemas. |
| `src/models/dashboard/assistant-usage.ts` | Pure per-call and turn token accounting shared by assistant replies, account transport and numeric debug events. |
| `src/models/trust/` | Import `evidence.ts` for receipt evidence, `failure.ts` for failures, and `scenario.ts` for scenarios. `evidence-classification.ts` owns classification schemas and lookups and is the sole importer of the frozen domain row lists in `evidence-classification/`. Shared builders live in `evidence-classification/support/` and use `ucpath-read-evidence.ts` for Person Org and Check in UCPath. |
| `src/rules/identity/logical-item.ts` | Browser-safe logical-item derivation, shared with runtime identity minting through `identifiers.ts`. |
| `src/rules/identity/stable-uuid.ts` | Browser-safe deterministic UUID derivation shared with the runtime `identifiers.ts` entry; native and browser callers use the same digest and UUID bits. |
| `src/rules/runs/run-status.ts` | Shared run status and task/category state derivation for Queue, Logs, Activity and native summary filtering. |
| `src/rules/storage/backup-health.ts` | Backup health derived from the doctor's candidate inspection: `current`, `stale`, `missing` or `invalid`, with the newest candidate deciding an invalid verdict. `backend/storage/sqlite/storage-doctor.ts` reports it; nothing stores it. |
| `src/rules/storage/credential-head.ts` | Canonical credential head state derived from the head and credential operation files, and its frozen transition table with the store's refusal codes. `backend/storage/configuration/canonical-credential-store.ts` and the installation and account-deletion readers ask it instead of reading the head's `state` field. |
| `src/rules/storage/person-startup-standing.ts` | One person's startup standing for a runtime lifetime and its transition table. `backend/storage/maintenance/startup-person-stores.ts` writes it at each startup step and reads it for sign-in refusal, shutdown backup, logout resume and the layout move. |
| `src/rules/storage/restore-eligibility.ts` | Whether one verified backup is restorable: its schema must be one automatic restore opens, the current authority must be inspectable and the backup must prove the current person. `backend/storage/sqlite/storage-doctor.ts` asks it per candidate. |
| `src/rules/storage/upgrade-journal.ts` | Authority schema upgrade journal: the state derived from the `database_upgrades` rows and the transition table each writer checks before it appends `baseline` or `settled`. |
| `src/rules/` | Import pure decisions from their owner, such as `runs/run-status.ts` for status or `time/clock.ts` for time. |
| `src/rules/commands/` | Parse command requests through `parse-command.ts`. Import schemas for composition and type inference, records, results, and effects through `commands.ts`. Private `families/` files hold the request schemas and union, `command-records.ts` holds records and results shared across families, and `command-effects.ts` classifies command effects. |
| `src/rules/separations/` | Import Separations rules and shared schemas through `index.ts`. |
| `src/rules/separations/separation-dates.ts` | Separation planning, timecard windows, and date reconciliation. |
| `src/rules/time/separation-calendar.ts` | Separation date format validation, UTC calendar arithmetic, and Pacific calendar days. |
| `src/rules/write-safety/` | `negative-settlement.ts` evaluates recovery probe evidence and owns the settlement schemas. `write-safety.ts` owns binding proofs, digests, and intent and attempt records. |
| `src/workflow-kit/` | Import `workflow-definition.ts` to define or compile a workflow and `task.ts` to declare a task. |
| `src/workflow-kit/workflow-definition.ts` | `defineWorkflow` and `compileWorkflow`. |
| `src/workflow-kit/workflow-review-validation.ts` | Private review checks against the compiled descriptor and authored steps. |
| `src/workflow-kit/workflow-projections.ts` | Private descriptor helpers for runtime nodes, steps, omissions, start rows, timelines, purposes, and gates. |
| `src/workflow-kit/workflow-terminal.ts` | Terminal and preview dependency resolution and run-result authorization for workflow descriptors. |
| `src/workflow-kit/workflow-delegation.ts` | Private delegation target binding, child start-row checks, and delegation refresh authorization for workflow descriptors. |
| `src/workflow-kit/validation/` | Workflow roles, source paths, implementation bindings, scenario coverage, and the build manifest. |
| `src/workflows/` | The backend registry imports workflow definitions and task modules from `registry.ts`. |
| `src/workflows/separations/` | The registry imports the Separations workflow and task modules through `index.ts`. |
| `src/workflows/separations/steps/` | The Separations graph imports each step definition from its `<step>/step.ts` file. |

### Workflow ownership and imports

`src/models/systems/crm/documents.ts` owns CRM document shapes; the matching `search-document-records.ts`
and `read-idocs.ts` files own their task contracts and Explorer source links.
`src/workflows/crm-doc-download/` owns CRM document batches, retained worksheet row resolution and one ZIP per worksheet.
Its `tasks/read-worksheet-archives.ts` verifies retained PDFs and creates the archive collection;
`steps/package-worksheets/step.ts` binds that task and owns its proof. The workflow publishes
`worksheet-archives.collection` through the existing blocking documents sink. Shared run-bound
reference reads live in `backend/workbooks/` and the `workbooks.library` provider; tasks accept
lookup keys while the native run owner supplies the exact retained library and named version.

`src/workflows/work-study/` opens UCPath PayPath Actions for one Employee ID, plans the work-study
transaction (effective date, reason JRL, pool F, matching comments) and files it through one stop-after-prepare
Save transaction; the plan rule lives in `src/rules/work-study/plan.ts` and the duplicate and receipt verdict over
SS Smart HR transaction findings in `src/rules/work-study/transaction-verdict.ts`. `src/models/ui/ucpath-paypath.ts`
owns the PayPath read, staging, Save driver surface and refusals; the four Save contracts live in
`src/models/systems/ucpath/{stage,submit,match,verify}-paypath-work-study.ts`.
`backend/systems/ucpath/driver/paypath-operation.ts` and `paypath-ui-registry.ts` own the PayPath browser family.

`src/workflows/onbase/` registers a child-only per-person Emergency Contact PDF import with source-page and import-document step proofs. Its system store and semantic driver live in `src/backend/systems/onbase/`; `src/backend/storage/sqlite/exclusive-session-leases.ts` owns the durable identity-session lease and its migration. The browser factory holds that lease through proven browser closure; uncertainty and process loss do not expire it.
Its task implementations live in `tasks/read-source-page.ts`, `stage-import.ts`, `match-import.ts`, `upload-import.ts` and `verify-import.ts`, matching each contract's task ID for implementation fingerprints.
The corresponding contract files live under `src/models/systems/onbase/` with those same task names;
`import-document.ts` owns their shared import schemas, policy, examples and saved-document validation.

`src/workflows/person-lookup/` and `src/workflows/separations/` each contain `workflow.ts`,
`task-registry.ts`, `index.ts`, and `tasks/`. The workflow definition is browser-safe. The index declares
registration, importing the definition, backend task store and retained proofs. `src/workflows/registry.ts`
lists every registration by hand; no dashboard entry imports it.
`src/models/ocr/stored-extraction.ts` owns immutable extraction storage envelopes: validated source-bound page readings and explicitly unbound source evidence. The native artifact repository reads exact extraction IDs and retains every deliberate reading version.
`src/models/ocr/review.ts` owns uploaded PDF records, canonical review revisions and selected approval snapshots.
`src/backend/storage/sqlite/ocr-review.ts` owns their native repository and migration.
`src/backend/runs/lifecycle/ocr-checkpoint-publication.ts` admits OCR resource ownership and publishes readings with checkpoints;
`ocr-review-authority.ts` authenticates review journals, snapshots and OCR recovery references.
`src/backend/runs/commands/ocr-source-service.ts` owns uploaded PDF admission, authorized source-page bytes and read-only command settlement.
`src/backend/runs/lifecycle/approved-ocr-records.ts` owns approved snapshot, native member-record and bulk source reads. It authenticates current worker/task custody, operator ancestry and exact native OCR outcomes through the snapshot authority. `src/backend/processing/ocr/review-authority.ts` owns the transport-facing reader port and refusal error; it depends only on model types. Worker composition injects its operations into the thin `ocr-approved-snapshot-adapter.ts` and `ocr-review-adapter.ts` provider codecs. Bulk sources retain original terminal review metadata separately from corrected selected records.
`src/backend/runs/queries/ocr-review.ts` projects the existing review section, served through the existing typed client.
`src/models/workflow/delegated-record.ts` owns stable review-owner/record references and their child histories.
`src/backend/runs/queries/ocr-record-members.ts` binds OCR records to authenticated original delegation scope and projects Queue lines.
`src/dashboard/surfaces/run-detail/review/review.tsx` owns the shared record cards, served OCR review and mock review adapter;
`state/review-wiring-adapter.ts` owns its lazy exact-run reads. Workflow mocks supply their own data and editing rules to the same cards.

The child-only `src/workflows/ocr/` and `src/workflows/ocr-page/` folders use the same layout.
Their indexes generate production child modules and task stores; OCR delegates page readings to
OCR Page and form-specific identity lookups to Person Lookup or I-9 Lookup. Only declared parent edges admit these children;
neither has a public start surface. Their retained proofs live at `ocr/steps/source-pages/step.ts`
and `ocr-page/steps/read-page/step.ts` and enter `STEP_PROOF_MODULES` through their registrations.

`src/workflows/ocr/steps/source-pages/step.ts` also owns the generic approved-record graph builder: one awaited
OCR child, authenticated snapshot retrieval, then ordered member delegation. Target, selection
policy and member mapping belong to each consuming workflow. `src/workflows/emergency-contact/`
uses it for the PDF operation; `src/workflows/emergency-contact-member/` authenticates the approved
OCR record and native child lineage before contact acquisition, then owns one employee's contact
plan and transaction. Both retain step proofs and schema-owned results.
The local `ocr.approved-snapshot` and `ocr.review` capabilities are issued by
`worker/run-resources.ts`; they have no endpoint or configurable provider.

`src/workflows/onboarding/` composes snapshot-bound CRM planning, UCPath identity search, delegated I-9 lookup, complete transaction findings and an operator hire-path gate, protected profile/remote-record creation, hire filing and fresh receipt verification, and run-bound master result cells. Its five retained proofs cover CRM data, UCPath search, I-9 search, the write sequence and the roster reference check.
Onboarding uses served data under the [dashboard workflow source policy](../../config/dashboard-workflow-sources.json).
`steps/hire-review/step.ts` owns the reviewed write sequence and its proof recipe. `src/rules/onboarding/hire-result.ts` derives the terminal outcome from those outputs, using the result schema in `src/models/workflows/onboarding/result.ts`. Other step definitions own their typed entries and proofs. `tasks/` contains one implementation per pure workflow task ID; `src/rules/onboarding/` validates the reviewed path and cross-checks receipts before constructing master commands. `roster.ts` binds the captured whole legal and lived name cells and declares the EID and transaction output fields; `roster-name.ts` splits those names against the CRM record. `src/backend/runs/workbooks.ts` owns native row-choice authentication and the shared run-bound patch/ownership/receipt seam. System drivers own the three independently fenced effects and fresh saved-detail reads; UNKNOWN submissions remain parked.

`src/workflows/i9-check/` is child-only: it reads UCPath for one OCR-derived person and returns a retention row. Its three groups have typed tasks and retained proofs under `steps/<key>/step.ts`.
Its pure contracts live in `src/models/workflows/i9-check/read-match-outcome.ts` and
`read-retention-row.ts`; `check.ts` owns their shared identity/retention schemas and policy.
`src/workflows/i9-check-start/` is the public PDF parent, with document review, roster-reference and retention step definitions and proofs. It delegates original PDFs to admitted OCR, authenticates corrected approved selections, retains each source coordinate, and runs the existing person child once per approved EID. It publishes one results workbook and the configured tracker through the shared workbook and xlsx services. Pure batch derivations live in `src/rules/i9-check/batch.ts`; canonical document/person/result shapes live in `src/models/workflows/i9-check/`, and parent task contracts mirror their IDs in `src/models/workflows/i9-check-start/`.
Shared workbook publication and revision-bound reads use `src/models/processing/workbooks/{read-result,read-reference}.ts` and the processing workbook store. `src/models/processing/workbooks/reference-fields.ts` owns the shared reference check contracts. `src/workflow-kit/reference-check.ts` owns field matching and comparison messages, and the workflow compiler generates comparison stages and review gates from each workflow's declaration. `src/backend/runs/workbooks.ts` authenticates the run's retained reference before late-discovered keys can be read; callers cannot select another library or worksheet. Captured-reference writes require an explicit planning declaration. Onboarding declares its roster for name binding, row choice and verified result patches through the captured reference. The public I-9 parent selects served data. I-9 Lookup is hidden and the person child has no source entry; both remain admitted through declared parent edges. I-9 Check supports a dry run: `save-workbook` declares `stop-before-publish`, so a dry run previews the results workbook without saving it and leaves the tracker untouched.
`src/workflows/i9-lookup/workflow.ts` is child-only; Onboarding declares its parent edge in the registered workflow definition. It uses
the I-9 system store, then retains its typed result through `tasks/read-result.ts` in the workflow
store. Its one `lookup` timeline checkpoint groups both tasks. The registered harness at
`steps/lookup/step.ts` reuses that exact group. Results contain `signerName`, `i9Status`, and record
IDs when a summary was read.
Its `index.ts` declares the store and the retained proof. `src/workflows/registry.ts` lists it in
`CHILD_ONLY_WORKFLOWS`, separately from `PUBLIC_WORKFLOWS`. A caller must
declare its delegation edge to resolve a child.

The [Spreadsheets import dialog](../../src/dashboard/surfaces/spreadsheets/design/sheets-v2-import.tsx) accepts
SharePoint workbook links. The [spreadsheet wiring adapter](../../src/dashboard/state/spreadsheet-wiring-adapter.ts)
sends them through the typed client to `POST /api/v1/workbooks/import`.

Person Lookup has five chunk harnesses at `src/workflows/person-lookup/steps/<step>/step.ts`:
`searching`, `cross-verify`, `active-status`, `crm-dates`, and `reference-check`.
Separations has five chunk harnesses at `src/workflows/separations/steps/<role>/step.ts`:
`identity-check`, `kronos-timecard`, `kuali-extraction`, `kuali-finalization`, and `ucpath-transaction`.
`src/workflow-kit/validation/source-layout.ts` derives definition and scenario paths from workflow roles.
A derived scenario path does not imply that a scenario file exists.

Renderer code consumes shared models, rules, workflow-kit modules, and browser-safe workflow definitions.
Workflow definitions and step harnesses do not import backend task implementations.
Backend composition loads workflow definitions and task registries. System and processing task registries
sit beside their owning families. Shared packages and renderer code do not load workflow `tasks/`.

## Tests and evidence

| Path | Ownership and entry |
| --- | --- |
| `tests/architecture/` | Repository invariants enter through the Vitest architecture project and `npm run test:architecture`. |
| `tests/architecture/dashboard/` | Dashboard contracts include `dashboard-wire-boundary.test.ts` for the browser import and schema boundary. |
| `tests/architecture/logs/` | Log privacy and diagnostics are checked through `redaction-surface-scan.test.ts` and `terminal-failures.test.ts`. |
| `tests/architecture/logs/helpers/` | Log guards import `redaction-surface-audit.ts` for scanner probes and `assistant-tool-egress.ts` for assistant output checks. |
| `tests/architecture/logs/helpers/redaction-surface-audit/` | The redaction audit uses private schema, custody, settings, census and canary modules. Catalogs own declarations for Assistant, workbook and intake, command results, Run Detail, run start, Queue and stream, workflow definitions, operator administration, reporting, run evidence, and notifications. The notification catalog derives publication origins. The Assistant plugin registry test uses the schema walker directly. |
| `tests/architecture/runs/` | Run invariants include `operator-mutation-admission.test.ts` for command ingress and `atomic-write-outbox.test.ts` for settlement. |
| `tests/architecture/runtime/` | Runtime guards include `driver-lease-boundary.test.ts` for driver access and `bounded-task-deadline.test.ts` for execution budgets. |
| `tests/architecture/storage/` | Storage guards cover SQLite table and transaction ownership, authority boundaries, lifecycle SQL, and recovery. Start with `table-sql-owner.test.ts` for table and transaction ownership. |
| `tests/architecture/tooling/` | Repository tooling guards include `guard-manifest.test.ts` for coverage and `folder-guides.test.ts` for navigation. |
| `tests/architecture/tooling/helpers/` | Tooling guard helpers. `development-ratchet.ts` reads the development baseline and rejects per-entry and per-group increases for `source-size-ceilings.test.ts` and `shape-lint.test.ts`. |
| `tests/architecture/workflow-kit/` | Workflow definition guards include `descriptor-coverage.test.ts` and `strict-boundary-schemas.test.ts`. |

The [root codebase instructions](../../AGENTS.md#project-overview) own test naming and source mirroring.
The resulting layout is:

```text
tests/
├── architecture/{app,dashboard,logs,models,processing,runs,runtime,storage,support,systems,tooling,workflow-kit}/
├── backend/{accounts,app,assistant,logs,processing,profiles,runs,runtime,storage,systems,
│            transports,workbooks}/
├── dashboard/{app,client,ds,lib,state,surfaces}/
├── fast-duo/src/
├── {models,rules,scripts,workflow-kit,workflows}/
├── perf/
├── smoke/
├── support/{fixtures,helpers,processes}/
├── types/
├── cli.integration.test.ts
├── vite.dashboard.config.test.ts
└── vitest.config.integration.test.ts
```

`tests/architecture/test-layout.test.ts` checks canonical filenames and mirrors against existing tracked source.
Architecture, performance, type, and support trees are exempt from source mirroring.
`tests/architecture/logs/helpers/run-panel-leaf-origins.ts` carries the audited route field origins into streamed and batched Run Detail panels.
Architecture fixtures and helpers stay beside their owning guard families.
`shape-lint.test.ts` runs `.oxlintrc.shape.json` over `src/`, `scripts/`, `tests/`, and `electron/`.
Its baseline freezes each existing count by rule and file. Lower or remove an entry when its count
falls. The shared development ratchet allows a frozen violation to move when its rule's total stays
within the development total.
Module behaviour tests mirror their source owners. For example, worker loop and session
tests live under `tests/backend/runtime/workers/`, and backup, doctor, and restore
tests live under `tests/backend/storage/sqlite/`.
Shared fixtures, fresh-authority builders, and child-process entrypoints live under `tests/support/`.

- `tests/support/duo-ceremony-setup.ts` registers the shared Duo fixture cleanup for every Vitest project; the fixture owner stays process-safe.

Shared composition setup lives in `tests/support/helpers/backend/{capability-wiring-world,write-recovery-world,dashboard-child-world,worker-loop-world}.ts`
and `tests/support/helpers/dashboard/mounted-rerun-world.ts`; each test owns its allocation, hooks, and cleanup.
`tests/support/compiled-process{,-setup,-loader}.ts` owns test child JavaScript preparation,
launch imports and content-addressed loading; `guards-and-tests.md` owns its cache contract.
`tests/support/helpers/backend/runtime-lifetime.ts` owns temporary kernel listeners for tests;
`tests/support/helpers/backend/public-profile-shell.ts` owns fresh public-profile roots and the canonical signup/Duo request sequence shared by shell and first-run completion proofs.
`tests/support/helpers/backend/served-assistant.ts` owns the signed-in dashboard fixture shared by the Assistant composition suites. `compose.assistant-ucpath-check.integration.test.ts` proves the served Assistant reads the settled job row.
`tests/backend/runs/lifecycle/run-record-service.write-parking.integration.test.ts` owns write-park journal and event atomicity.

| Behavior | Test owner |
| --- | --- |
| Committed write-resolution refusal | `tests/backend/runtime/writes/write-recovery.committed-refusal.integration.test.ts` |
| Dashboard rerun launch | `tests/dashboard/surfaces/run-start/run-launch.rerun.integration.test.ts` |
| Executor snapshot refusal | `tests/backend/runtime/execution/run-executor.snapshot-refusal.integration.test.ts` |

`tests/support/fixtures/ui/<system>/` contains the 16 sanitized selector manifests for CRM, Kuali,
New Kronos, and UCPath. The semantic registries name these fixtures; architecture tests and the UCPath
registry test read or assert their paths.
`src/backend/systems/ucpath/driver/contact-page.ts` adapts the standalone contact editor to the
shared contact-set interpreter and the single UCPath driver. Pure mapping, complete-set fingerprints,
primary-plan decisions and exact presence rules live in `src/rules/ucpath/emergency-contact.ts`. Candidate recipes live in
`UCPATH_PENDING_CONTACT_RECIPES` outside the verified UI registry; the synthetic contact HTML
fixture proves adapter behavior, not live selector validity. Contact read, prepare and comparison
contracts use their task-ID suffix modules under `src/models/systems/ucpath/`, with shared schemas and idempotency in `contact-contract.ts`; their implementations live under
`src/backend/systems/ucpath/tasks/`, one file per task ID. `contact-verdict.ts` owns the shared protected
probe fold. Preparation can demote one uniquely bound primary and add the declared primary contact.
The production adapter supplies the contact Save port; the shared driver consumes the retained
prepared plan under mutation-capability checks. [Write safety](write-safety.md) describes its Save
and persisted-read path.
Check in UCPath also uses `contact-other-phones.ts` to read the additional phone grid after the
shared contact expansion. Its fixture-backed selectors are pending live read-only verification.
`tests/architecture/systems/fixtures/selector-evidence-bindings.json` owns selector-binding inputs.
`tests/architecture/dashboard/fixtures/pending-wire-bindings.json` owns dashboard wire exceptions.

`tests/support/processes/failure-resolution-peer.ts` runs the independent annotation writers;
`tests/support/helpers/failure-resolution/fixtures.ts` owns their launch and closure.

`tests/support/helpers/dashboard/mock-world/` holds fixture servers and the sample dashboard composition.
`tests/support/fixtures/dashboard/workflow-mocks/` holds the sample workflow runs, Queue, review and Records models.
Fixture servers that serve built frontend files validate the regular dashboard bundle.
The state gallery is under `tests/smoke/`.
`tests/perf/` holds dashboard performance checks. `tests/types/` holds compile-time inputs and their checks.
The private `config/test-data.local.json` input is ignored. Runtime state and artifact roots are declared
in `config/runtime-isolation.json`; test fixtures are separate from that operator state.

## Not built yet

- Per-workflow served activation follows the workflow briefs. The [source policy](../../config/dashboard-workflow-sources.json) lists current served, hidden, and Assistant-only entries.

Person Lookup folds UCPath/CRM identity and employment facts in `rules/matching/person-lookup.ts`.
`rules/matching/ucpath-person.ts` owns shared appointment preference. CRM discovery and exact
selected-record verification live in the CRM driver and their corresponding system tasks.

`storage/admission/admission-identity.ts` owns issued identity membership, validation and the shared profile browser-root refusals; constructor-only registration is enforced by the admission identity guard. `admission/lifetime-lock.ts` owns the dedicated loopback listener, one-shot workspace initialization, issued fixed-layout publication transfer, and IPC handle transfer; controller close waits for each owned child process's actual `close` event. `admission/process-root.ts` owns the fixed process-root maintenance fence, old-build artifact refusal and shared control-path ancestry checks. `admission/flat-worker-custody.ts` selects, verifies and hashes the flat worker-custody files and retains unproved descriptor closure. `admission/installation.ts` supplies its validated locator read. Under `admission/installation/`, `control-files.ts` owns checked control-file reads and atomic replacement, `root-ownership.ts` owns fixed root validation and owner markers, `locator-records.ts` owns locator decoding and the finite default-source lifetime scope, and `lease-custody.ts` owns issued leases, local/native admission and the synchronous installation mutation lock. `startup-control-recovery.ts` authenticates and removes stale startup control files through one-shot workspace custody.

The same installation folder keeps continuity schemas and predecessor conversions in `profile-control-formats.ts` and profile-publication evidence and registry witnesses in `profile-registry-evidence.ts`. `authority-restore-evidence.ts` validates the restore journal, source files and credential witnesses. `authority-restore-lease.ts` holds the journal and registry settlement sequence under the exclusive restore operation. `installation-types.ts` holds the lease and mutation contracts. The public coordinator sequences preflight, one-shot startup cleanup, custody and lease assembly.

`registry-file-witness.ts` observes exact registry files and directory membership, including the Windows path witness. `profile-registry-proof.ts` owns operation-local and dashboard read proofs and their mutation invalidation. Stopped machine-control upgrades use `control-upgrade-receipt.ts` for journal formats and steps, `control-upgrade-files.ts` for retained files and their read proofs, and `control-upgrade-source.ts` for source binding and publication-stage validation. `stopped-control-upgrade.ts` holds the exact upgrade operation. `control-upgrade-inventory.ts` owns issued claims and binding proofs, `control-upgrade-browser-plan.ts` prepares browser custody and `control-upgrade-run.ts` verifies backups and publishes the conversion.

`runs/lifecycle/startup-crash-recovery.ts` coordinates stopped Logout2 recovery through `RunRecordService`; composition supplies that recovery and the native browser-closure port while SQLite owns the atomic settlement and custody boundary. `admission.ts` keeps `RuntimeAdmission` as the single storage-capability facade. It privately captures registered profile setup/runtime state and issues runtime, settlement and exact-operation stopped-maintenance admissions; ordinary storage and credential effects recheck current access. The [installation and maintenance reference](clock-config-secrets.md#installation-roots-boot-and-maintenance) documents its access and lifetime checks. `installation/registry-publication.ts` publishes registry, pending-operation, and Duo-purpose continuity under the installation mutation lock. `installation/machine-registry.ts` routes registry replay and issues operation-bound nonrecovering reads. `installation/profile-onboarding-finish.ts` owns verifier and registry publication for Finish. `installation/profile-draft.ts` reclassifies or erases incomplete drafts, and `installation/profile-account-deletion.ts` owns account deletion. `installation/stopped-profile-logout.ts` owns exact logout publication and completion. `installation/stopped-profile-upgrade.ts` binds stopped person upgrades, and `installation/profile-control-preflight.ts` owns the supported startup format conversions. `installation/profile-registry-evidence.ts` validates operation headers and browser registry formats at startup, and `installation/registry-file-witness.ts` checks the native logout database identity. `configuration/credential-safe-file.ts` supplies exact nonce/inode/bytes file locking for this control and the distinct profile locks in `profiles/registry.ts`. The current registry uses installation ID and revision with logical operation digests. Its existing stopped converter journals registry/control/marker together; general persisted inode/device continuity and recertification are absent, while exact credential, Duo and restore operation proofs remain.

Rehearsal declarations remain in `models/trust/dry-run-scenario.ts`; verification-only evidence
assertions and graph checks live in `tests/support/helpers/dry-run-scenario-fixtures.ts`.
Workflow execution uses the signed-in dashboard Run and its canonical start-plan, command and worker owners.

### Assistant model preference

`src/rules/commands/commands.ts` owns assistant action bindings and command attribution alongside canonical command identity. `src/backend/storage/sqlite/command-record-row.ts` validates stored attribution. `src/backend/storage/sqlite/run-search-index.ts` owns authenticated search-copy rebinding.

`src/models/config/assistant-model-preference.ts` owns model slug and preference validation shared by command and Assistant schemas. `src/models/dashboard/assistant.ts` is the public interface for the preference, message, attachment, proposal, and turn edit contracts in `src/models/dashboard/assistant/`. `src/backend/storage/sqlite/assistant-model-preference.ts` owns the authenticated preference singleton and command/audit history checks. The existing command kernel and command service own the operator-only asynchronous preparation boundary and compare-and-swap mutation; account/composition preparation is required before that command becomes available.

`src/rules/spreadsheets/workbook-io.ts` owns shared library XLSX/CSV import and export, including deterministic intake export through `@shbernal/ts-xlsx`. Its sibling `workbook-color.ts` owns color and fill handling, XLSX input preparation, and metadata checks. Its sibling `spreadsheet-inflate-limit.ts` refuses an xlsx whose parts inflate past one shared byte limit, counted while the bytes inflate, before workbook XML is parsed. Its sibling `workbook-size.ts` shares populated-cell and grid limits with saved-workbook validation. Its sibling `cell-text.ts` holds `cellText` with no library import, so the dashboard's first screen reads cell text without the XLSX and CSV libraries. Its sibling `column-mapping.ts` finds worksheets with the same header row and copies one worksheet's column mapping to them, for the dashboard and the copy-mapping route. Imported formulas or metadata outside the editable model mark the workbook for named master-edit refusal. The dashboard editor owns editing/rendering behavior and consumes this browser-safe boundary.

`src/rules/spreadsheets/reference-rows.ts` compares captured values for matching keys across selected worksheets and reports conflicts that need a row choice. Its sibling `ocr-roster.ts` captures the OCR roster across the selected worksheets and binds the chosen rows to that capture.

`transports/http/routes/debug-responses.ts` observes terminal HTTP failure responses through the existing debug writer.

Task contract modules follow each task ID suffix: Emergency Contact uses `models/workflows/emergency-contact/read-result.ts`; its member uses `read-approved-contact.ts` and `read-contact-plan.ts`, with shared plan data in `contact-plan.ts`. OCR snapshot and record tasks use separate `models/processing/ocr/read-approved-snapshot.ts` and `read-approved-record.ts` modules; `approved-snapshot.ts` owns their shared transport protocol. UCPath contact tasks each use their task suffix module, while `models/systems/ucpath/contact-contract.ts` owns shared contact schemas, policy and idempotency.

`src/backend/storage/sqlite/run-settlement-row.ts` owns the physical result settlement columns, retained terminal context and current settlement selection shared by native reads, summaries and search. Results and receipts retain immutable applied-version identities; active runs expose no earlier settlement as their current output.

`src/backend/storage/sqlite/run-checkpoint-reads.ts` owns checkpoint lookup queries and selects the owning store for item history reads. `isolated-history-identities.ts` admits a shared checkpoint key only across distinct run owners in an attached archive and native store. Staged refresh requires disjoint keys. `log-database-reconcile.ts` gives imported checkpoint publications a separate identity in the copy's mirrored Logs.

`src/backend/storage/sqlite/run-state-facts.ts` owns confirmed admission, claim and step records.
`src/backend/runs/projections/run-state-presentation.ts` joins those records for Queue, worker cards and notifications.

`src/backend/storage/sqlite/delegation-refresh.ts` owns same-row read-only parent refresh admission, accepted retry cohorts and their native wakeup evidence. The workflow factory also proves aggregate accounting boundaries for parents with writing children and no own effects. `delegation-authority.ts` authenticates envelope-preserving manual Resume, current member accounting and strict unwritten-member Retry. The run service admits descriptor authority and reports synchronous parent version changes through the command audit; dependency reconciliation settles the cohort. The native journal reads Resume separately from continuation issuance. The executor reuses retained upstream evidence and publishes fresh accounting at the current claim generation.

`src/backend/storage/sqlite/delegation-authority.ts` owns current and retained membership selection, revision/reuse custody and scoped authentication proofs. `src/rules/commands/lifecycle-command-id.ts` owns deterministic initial and revised invocation identities shared by factories and native admission.

`app/composition/dashboard/assistant.ts` adapts the dashboard's query owners into the assistant plugin dependencies. `dashboard-wiring.ts` composes them with the selected profile's currentness check. `src/backend/storage/sqlite/assistant-history.ts` owns the conversation and message tables, their migration, acceptance and settlement, decision captions, imports, startup settlement and expiry. `dashboard/surfaces/assistant/assistant-history-model.ts` is the browser's async client and cache of the served history: chat list, drafts, restored transcripts without action or verification authority, and the one-time import of the old tab history.
The authority database binds `createAssistantM1HistoryRepository` for structured payloads, accepted-turn accounting, and reply correlation. Dashboard composition binds the service that reads and settles that history.

`src/backend/runs/queries/run-retry.ts` owns read-only Lookup batch-root Retry eligibility. The Queue composition supplies it through the projection authority port. Native commands retain mutation authority.
