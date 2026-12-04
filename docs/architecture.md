# Relay architecture

Relay is a local HR automation rebuild for one operator. Its core design question is how to make browser automation inspectable and recoverable when a mistake can change an employment record. The project keeps workflow declarations, browser effects, and durable write authority separate. [Product constraints](../src/backend/AGENTS.md#product-boundaries), [write sequencer](../src/backend/runtime/writes/write-sequencer.ts).

Implementation, integration, verification, and operator acceptance are separate. The source links describe the checked-in composition.

## One machine, explicit boundaries

The React dashboard uses a typed client to call a local Hono app over HTTP and receive server-sent events. The HTTP server restricts its bind address to loopback. SQLite repositories hold runs, commands, settings, and write records. Workers use Playwright browser sessions to interact with external systems. [Client](../src/dashboard/client/index.ts), [SSE subscription](../src/backend/transports/http/subscriptions/dashboard-stream.ts), [Hono routes](../src/backend/transports/http/routes/api.ts), [HTTP server](../src/backend/transports/http/http-server.ts), [SQLite authority](../src/backend/storage/sqlite/authority-database.ts), [worker resources](../src/backend/app/composition/worker/run-resources.ts).

```mermaid
flowchart LR
  UI[React dashboard] -->|Typed HTTP requests| API[Local Hono app]
  API -->|SSE updates| UI
  API --> DB[(SQLite)]
  Worker[Worker processes] --> DB
  Worker --> Browser[Playwright sessions]
  Browser --> HR[External HR systems]
```

One operator and one machine make local persistence and process coordination a better fit than a hosted service. That choice still needs request admission: browser mutations pass Host and Origin guards before their bodies or effects are processed. Browser-safe schemas live in `src/models/`, pure decisions in `src/rules/`, and effectful work in `src/backend/`. [Constraints](../src/backend/AGENTS.md#product-boundaries), [mutation ingress](../src/backend/transports/http/routes/operator-mutation-ingress.ts), [source boundaries](reference/codebase-structure.md#workflow-ownership-and-imports).

## Events and change detection

- **Timeline.** Run spans and notes record what happened for operators. SQLite assigns the timeline cursor at append, and Logs reads the records in cursor order through a snapshot's high-water mark. [Timeline repository](../src/backend/storage/sqlite/timeline-repository.ts), [timeline paging](../src/backend/storage/events/timeline-reader.ts), [Logs query](../src/backend/runs/queries/run-logs.ts).
- **Authority change log.** SQLite triggers record which authority rows changed, including keys from the old and new row images, in the transaction that made the change. The sequence lets each reader check its own progress across connections and narrow the work to affected tables or dependencies. [Capture triggers](../src/backend/storage/sqlite/authority-change-log.ts), [reader cursors and revisions](../src/backend/storage/sqlite/authority-database.ts).
- **Dashboard stream.** The server sends read-model snapshots and patches over server-sent events. It retains a bounded replay window and stamps each change with the cursor handed to that connection. The browser ignores changes it already applied. A gap or reset ends in a fresh snapshot. [Stream hub](../src/backend/transports/http/subscriptions/dashboard-stream.ts), [browser subscription](../src/dashboard/client/subscriptions/subscription.ts).
- **Notification inbox.** The inbox durably records operator-facing notices. It deduplicates replays by source identity and folds distinct occurrences with the same dedupe key into one notice. The stream can deliver a publication after commit, and the browser deduplicates publications by source identity. [Inbox](../src/backend/runs/notifications/inbox.ts), [publication stream](../src/backend/transports/http/subscriptions/dashboard-stream.ts), [browser subscription](../src/dashboard/client/subscriptions/subscription.ts).

Separate observers watch the timeline and worker facts, notification sources, and Settings keep-awake. The timeline and Settings use authority change-log revisions as polling hints. Notification source reads can run on the dashboard read lane. [Timeline observer](../src/backend/app/composition/dashboard/timeline.ts), [notification observer](../src/backend/app/composition/dashboard/notifications.ts), [Settings observer](../src/backend/runtime/settings/settings-runtime.ts).

The dashboard read host runs read-only worker threads. The timeline observer uses the navigation lane for paged reads. Incremental consumers keep cursors, and the stream can reset a subscriber to a fresh snapshot when replay is unavailable. [Read host](../src/backend/storage/sqlite/dashboard-read-host.ts), [timeline observer](../src/backend/app/composition/dashboard/timeline.ts), [stream outbox](../src/backend/transports/http/subscriptions/stream-outbox.ts).

Read snapshots and background readers leave durable authority unchanged. A destructive sweep rechecks eligibility under the lock that performs deletion. Diagnostic retention, for example, rechecks whether the run and its writes have settled before removing the bundle's bytes. [Authority read snapshots and diagnostic sweep](../src/backend/storage/sqlite/authority-database.ts), [background reader](../src/backend/storage/sqlite/dashboard-background-read-worker.ts).

## A workflow declaration connects execution and explanation

A workflow definition declares inputs, graph nodes, task contracts, presentation metadata, and outcomes. Compilation produces a descriptor. Backend registration combines that descriptor with executable task stores. Steps organize the workflow; tasks provide the operations they use. System tasks own browser work, processing tasks own document and data work, and workflow tasks own workflow-specific decisions. [Person Lookup definition](../src/workflows/person-lookup/workflow.ts), [compiler](../src/workflow-kit/workflow-definition.ts), [workflow registry](../src/backend/app/registries/workflow-registry.ts), [task registry](../src/backend/app/registries/task-registry.ts).

```mermaid
flowchart TD
  Definition[Workflow definition] --> Descriptor[Compiled descriptor]
  Descriptor --> Executor[Run executor]
  Tasks[Registered task implementations] --> Executor
  Descriptor --> Explorer[Explorer projection]
  Descriptor --> Views[Run and Logs metadata]
  Executor --> Driver[System driver]
  Registry[Semantic UI registry] --> Driver
```

Explorer derives its ordered timeline from the registered definition and checks it against the compiled graph. Run-detail queries also use descriptor metadata. The driver layer translates semantic operations into browser interactions. UI registries classify elements as observations, navigation, preparation, or external commits. Keeping these declarations separate makes workflow intent inspectable without loading browser implementations into the dashboard. [Explorer query](../src/backend/runs/queries/explorer.ts), [run detail](../src/backend/runs/queries/run-detail.ts), [UI effect vocabulary](../src/models/ui/contracts.ts), [UCPath registry](../src/backend/systems/ucpath/driver/ui-registry.ts).

The static source policy serves the public Person Lookup, Separations, Onboarding, Work-Study, Emergency Contact, and I-9 Check PDF entry points. Check in UCPath is Assistant-only. OCR, I-9 Lookup, OnBase, and CRM Document Download are hidden. The I-9 Check person child has no source entry. The dashboard reports unlisted workflows as unavailable. A served failure stays visible as a failure. [Source policy](../config/dashboard-workflow-sources.json), [source selection](../src/dashboard/app/workflow-sources.ts), [dashboard contract](../src/dashboard/AGENTS.md#rules).

Person Lookup step modules declare Logs-only fields such as Drop reason in Search and CRM in Cross-check. Explorer omits Logs-only fields from its example rows. The Logs query uses the retained observations and declared display mapping. [Search step](../src/workflows/person-lookup/steps/searching/step.ts), [cross-check step](../src/workflows/person-lookup/steps/cross-verify/step.ts), [Explorer review spec](../src/backend/runs/queries/explorer-review-spec.ts), [Logs query](../src/backend/runs/queries/run-logs.ts).

Ordinary operator commands use a separate durable path: HTTP validates the request and actor, operator ingress fixes provenance and replay identity, and the command service calls the kernel. The kernel journals and audits accepted application within SQLite authority transactions. Start planning binds inputs and configuration before enqueue. Keeping this path separate from assistant replies prevents a proposal from becoming execution authority merely because it rendered successfully. [Command route](../src/backend/transports/http/routes/commands.ts), [ingress](../src/backend/runs/commands/operator-command-ingress.ts), [service](../src/backend/runs/commands/command-service.ts), [kernel](../src/backend/runs/commands/command-kernel.ts), [start planner](../src/backend/runs/start/plan.ts).

## A recorded intent precedes an external write

The transaction sequencer separates preparation from commitment. Its dry-run path previews preparation without creating a write intent, acquiring a write fence, or calling the external commit. The real path independently rejects both a dry-run execution context and a durable dry-run envelope. Dry runs can still retain local run evidence. [Sequencer](../src/backend/runtime/writes/write-sequencer.ts), [dry-run results](../src/backend/runs/provenance/evidence-receipt.ts).

Before a real commit, the sequencer persists an `attempting` intent and attempt under the run claim. Only a successful fence permits it to mint the mutation capability passed to the commit task. The intent binds the business key, run, attempt, generation, and subject evidence. This is the journal-before-write boundary. [Fence and capability](../src/backend/runtime/writes/write-sequencer.ts), [write contracts](../src/rules/write-safety/write-safety.ts).

```mermaid
flowchart LR
  Prepare[Prepare and probe] --> Fence[Persist intent and attempt]
  Fence --> Commit[External commit]
  Commit --> Proof{Outcome evidence}
  Proof -->|Valid proof| Receipt[Complete with receipt]
  Proof -->|Unknown or ambiguous| Park[Park write and retain fence]
```

SQLite cannot atomically commit an action in another website. If a click's result is UNKNOWN, the system parks the write rather than assume failure and click again. Generic retry refuses parked intents. Recovery can accept valid positive proof or, where the contract permits it, stabilized negative evidence before granting a fresh generation. Operator resolution also requires typed evidence. A receipt records the supported outcome; it is not a claim that the remote action and SQLite shared a transaction. [Intent policy](../src/backend/runtime/policies/durable-intent.ts), [recovery](../src/backend/runtime/writes/write-recovery.ts), [saved verification](../src/backend/runtime/writes/mandatory-saved-verification.ts), [receipt derivation](../src/backend/runs/provenance/evidence-receipt.ts).

## Restart safety includes workers and configuration

Workers renew the exact run claim on a cadence. Losing the claim aborts execution. Worker leases, pool membership, and browser ownership carry identities and generations so replacing a process does not silently inherit an earlier process's authority. [Worker loop](../src/backend/runtime/workers/worker-loop.ts), [worker slots](../src/backend/storage/sqlite/worker-slots.ts).

Ordinary startup accepts the current database schema. An explicit stopped upgrade validates the old authority, obtains and verifies a backup, then applies the migration. Backup verification checks bytes, checksum, source identity, and database contents. Startup does not replace an incompatible database with an empty one. [Schema versions](../src/models/config/authority-schema-versions.ts), [startup standing](../src/rules/storage/person-startup-standing.ts), [upgrade](../src/backend/storage/maintenance/upgrade.ts), [backup verification](../src/backend/storage/sqlite/backup-service.ts).

Settings belong to the same authority as the database. Readers authenticate saved settings against commands, audits, and configuration snapshots. Worker resources use the run's retained snapshot and verify its fingerprint. Private credentials have a separate local file store; database backup and restore do not replace that credential authority. [Settings storage](../src/backend/storage/sqlite/settings-storage.ts), [run resources](../src/backend/app/composition/worker/run-resources.ts), [credential store](../src/backend/storage/configuration/credential-store.ts), [configuration contract](reference/clock-config-secrets.md).

## Account integration, OCR custody, and assistant limits

The account service implements OAuth authorization-code sign-in with PKCE S256, state and nonce checks, a loopback callback, token refresh, and a Responses OCR request. Tokens remain in the private credential repository. Dashboard composition and account routes connect the account service to Settings with token-free account projections. [Account service](../src/backend/accounts/chatgpt-account-service.ts), [credential repository](../src/backend/storage/configuration/chatgpt-credential-repository.ts), [composition](../src/backend/app/composition/dashboard/dashboard-wiring.ts), [routes](../src/backend/transports/http/routes/chatgpt-account.ts), [wire schemas](../src/models/dashboard/chatgpt-account.ts).

The OCR adapter validates request schema, source bytes and digest, singleton-PDF input, and invocation metadata. After admission and source checks, `ocr/extract-form-page` records `formType`, `sourcePage`, `pageKind`, `pageFingerprint`, `record`, `source`, `readAt`, and `sourceSha256`. [Adapter](../src/backend/processing/providers/chatgpt-ocr-adapter.ts), [task](../src/backend/processing/ocr/tasks/extract-form-page.ts), [contract](../src/models/processing/ocr/extract-form-page.ts).

The executor classifies recorded observations, then finalizes provenance against the parsed output before constructing a checkpoint. Every output leaf needs matching recorded evidence. The SQLite repository persists the checkpoint with run, attempt, claim generation, schema and implementation fingerprints, provenance, and observation origins. Undeclared observations or contradictory recorded values cannot produce a successful checkpoint. [Observation classification](../src/backend/logs/observed-data.ts), [provenance](../src/backend/runs/provenance/task-provenance.ts), [executor](../src/backend/runtime/execution/run-execution-task.ts), [checkpoint repository](../src/backend/storage/sqlite/authority-database.ts).

Classification and custody serve different purposes. At the restrictive transform boundary, `record.answers` and `source.modelId` are sensitive HR values with `drop`; `record.blockingPaths` uses `count`. The classified local-evidence path retains complete admitted values, including read, absent, and unreadable answers. A diagnostic transform is therefore not evidence that the local checkpoint or observation store contains no sensitive values, and local custody grants no provider or public-export permission. [Classification](../src/models/trust/evidence-classification.ts), [transform and local retention](../src/rules/redaction/redaction.ts), [custody assertions](../tests/models/trust/evidence-classification.integration.test.ts).

The assistant panel uses a controller and the dashboard-owned typed client to POST to guarded Hono routes. The service runs a tool loop over the ChatGPT account: the operator's text is sent with Employee IDs replaced by opaque `[[E…]]` references and SSNs, emails, phone numbers and long digit runs masked; read tools return counts, closed values and references, never names, IDs or cell values. Tools come from plugins under `src/backend/assistant/plugins/`; the namespace schema allows up to 23. Attachments are staged per chat: images and PDFs reach the model as originals, decoded text is masked like the operator message, and spreadsheet inspection exposes structure. [Service](../src/backend/assistant/service.ts), [references](../src/backend/assistant/references.ts), [tool limit](../src/models/dashboard/assistant/messages.ts), [spreadsheet inspection](../src/backend/assistant/plugins/spreadsheets/index.ts), [route](../src/backend/transports/http/routes/assistant.ts), [controller](../src/dashboard/surfaces/assistant/assistant-controller-model.ts).

Proposal tools put the plan in the reply as sentences and bullets; Relay runs it only on a short explicit operator yes, never on a model call. Workflow starts and reruns go through the existing start planner with one fresh plan per row (dry run when supported, a live read when the workflow has no transaction node); pause, resume and cancel use the run commands. Each row is claimed once and must still match the reviewed plan; an unproved outcome is UNKNOWN and never retried. A read-only session can start under a session claim without a separate confirmation. A session that prepares transaction previews requires Full access and a workflow that supports dry run. [Composition](../src/backend/app/composition/dashboard/assistant.ts), [typed proposals](../src/backend/assistant/typed-proposals.ts), [sessions](../src/backend/assistant/authorization.ts).

```mermaid
flowchart LR
  Panel[Assistant panel] --> Client[Typed dashboard client]
  Client --> Route[Guarded Hono route]
  Route --> Loop[Tool loop: masked text, references]
  Loop -->|Read tools| Owners[Existing read owners]
  Loop -->|Proposal tools| Reply[Proposal in the reply]
  Reply -->|Operator types yes| Effect[One claimed command per row]
  Loop -->|start_session| Session[Read-only session with Stop]
```

Worker composition creates the ChatGPT OCR adapter and binds it under `ocr.extract`. It also supplies the durable child-run executor to run execution. [Worker composition](../src/backend/app/composition/worker-compose.ts), [worker resources](../src/backend/app/composition/worker/run-resources.ts), [child executor](../src/backend/runtime/execution/durable-child-executor.ts).

## Verification and release are separate from implementation

Vitest declares unit, integration, architecture, and performance projects. Architecture guards enforce source boundaries and registration rules. These checks address different failure modes; their presence does not prove that a real HR workflow is accepted. [Test configuration](../vitest.config.ts), [architecture guards](../tests/architecture/), [performance checks](../tests/perf/).

The declared commands are `npm run typecheck`, `npm run lint`, `npm run test:unit`, `npm run test:integration`, `npm run test:architecture`, `npm run test:coverage`, and `npm run test:perf`. Coverage selects the unit, integration, and architecture projects. CI runs unit, integration and architecture on Ubuntu, with macOS runners for the files that need macOS. Ready Staging and Production pull requests build the web bundle for performance and smoke checks. Development full CI merges coverage across its routine and native shards. [Package scripts](../package.json), [Development workflow](../.github/workflows/development.yml), [Staging workflow](../.github/workflows/staging.yml), [Production workflow](../.github/workflows/production.yml), [shared CI](../.github/workflows/checks.yml).

The [Git instructions](../AGENTS.md#pr-instructions) own branch, review and release procedures. [Repository governance](repository-governance.md) describes the `development`, `staging` and `production` required gates. Task, fix and chore branches start from `origin/development` and open one pull request into `development`; the fast check runs on Task pushes and on fix and chore pull requests. Staging runs the portable plan on `development` pull requests and also checks the `main` sync pull request. Production accepts `staging` or `hotfix/*`.

## What the rebuild changes

The repository describes `hr-automation` as the first version and Relay as its replacement. The current code makes that evolution concrete: Person Lookup preserves multiple-match and failed-check states; workflow declarations drive execution metadata; the write sequencer records authority before external effects. The tradeoff is more explicit contracts and recovery work in exchange for fewer silent guesses. This is a comparison grounded in Relay's current source and its stated provenance, not an audit of the earlier repository. [Project provenance](../README.md#where-it-came-from), [identity rules](../src/rules/matching/person-lookup.ts), [workflow definition](../src/workflows/person-lookup/workflow.ts), [write sequencer](../src/backend/runtime/writes/write-sequencer.ts).

## Interview questions

**Why SQLite?** One local operator needs durable transactions and inspection without a hosted database. The difficult boundary is the external website, where the intent and recovery protocol matter. [Constraints](../src/backend/AGENTS.md#product-boundaries), [authority](../src/backend/storage/sqlite/authority-database.ts), [sequencer](../src/backend/runtime/writes/write-sequencer.ts).

**How do you prevent duplicate submissions?** Persist the intent before the click, bind authority to a generation, retain uncertain outcomes, and refuse generic retry until the exact write is resolved. [Sequencer](../src/backend/runtime/writes/write-sequencer.ts), [intent policy](../src/backend/runtime/policies/durable-intent.ts).

**What is complete?** Separate implemented code, integrated composition, verified behavior, and operator acceptance. Person Lookup being served does not certify other workflows or the current availability of external systems. [Source policy](../config/dashboard-workflow-sources.json), [activation requirements](https://github.com/users/julianthant/projects/5).
