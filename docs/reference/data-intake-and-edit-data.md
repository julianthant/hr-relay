# Data intake, OCR, records, and Edit Data

This reference describes spreadsheet preparation, OCR admission, artifact records, and values offered for Rerun. [Dashboard surfaces](dashboard-surfaces.md) describes the mounted controls.

| Concern | Owner |
| --- | --- |
| Canonical fields and cell coercion | `src/models/fields/` |
| Projection metadata, roster mappings and stored manifests | `src/models/intake/` |
| CSV and XLSX parsing | `src/backend/processing/spreadsheet/` |
| OCR form vocabulary, instructions, and admission | `src/models/ocr/` |
| Processing tasks | `src/backend/processing/{extraction,ocr,roster,normalization}/` |
| Durable artifact records | `src/backend/storage/sqlite/` |
| Content-addressed bytes and workbook publication | `src/backend/storage/artifacts/` |
| Context Data and Rerun values | `src/backend/runs/queries/data.ts`, `src/backend/runs/start/` |

[Task contract](task-contract.md) owns task effects and observations. [Workflow model](workflow-model.md) owns execution and checkpoint replay. [Write safety](write-safety.md) owns transaction authorization and uncertain writes. [Operator trust](operator-trust.md) owns evidence and egress.

## 1. Canonical fields and intake projections

`src/models/fields/registry.ts` assembles `CANONICAL_FIELDS` from identity, name, contact, position, organization and employment fields. Each entry carries its label, schema, aliases, examples, classification and coercer. `src/models/fields/field-definition.ts` defines the closed `CanonicalFieldIdSchema`. Its `defineCanonicalField` validates each example through its coercer and schema. It rejects incompatible classification/transform pairs and ambiguous normalized aliases. Fields without a verified tighter shape carry an `auditNote` rather than an invented restriction.

`src/models/fields/cell-coercion.ts` owns `CellLocation`, `CellCoercionError`, and shared parsing. `eid` accepts the canonical UCPath identifier `/^10\d{6}$/` after digit normalization. `ppsEid` is a separate field. Dates become ISO `DateOnly` values. `parseUsOrIsoDate` accepts US slash or dash forms and resolves two-digit years against `CellLocation.readAt`: the 2000s interpretation unless more than a year ahead, otherwise the 1900s interpretation. It does not infer dates from bare Excel serials.

`defineIntakeProjection` in `src/models/intake/projection.ts` binds workflow input paths to factory-defined canonical fields. Each resolved leaf must be the same schema object as the canonical field, including through supported wrappers and unions. Copies with equivalent validation are refused. A union path must resolve to the same schema object in every arm containing it. A missing or omissible arm makes the target non-required.

The projection fingerprint includes target id, canonical id, requiredness, and schema hash. `intakeProjectionRegistry` in `src/workflow-kit/validation/workflow-module-audit.ts` checks factory provenance and descriptor input-schema identity.

Person Lookup maps `emplId` to `eid` and `name` to `fullName`. OnBase Lookup also declares a projection. Explorer shows projection metadata. The Run dialog reads the workflow's start capabilities separately.

## 2. Operator column mapping

Import a file or sync a SharePoint workbook in Settings → Spreadsheets. Check the header and
map the fields for each worksheet. For a workflow that supports saved rows, choose the saved
spreadsheet, worksheet and rows in the Run dialog. The start plan captures the selection and
checks its revision on confirmation. See [Saved workbook reference data](#saved-workbook-reference-data).

### 2.1 Column identity and mapping shape

`src/models/intake/mapping.ts` defines `DetectedColumnSchema`, `ColumnBindingSchema` and `ColumnMappingSchema`. Roster matching uses these schemas to locate mapped columns.

A column has its original header, normalized header, duplicate occurrence, current index, samples, and `sourceColumnId`. The id is base64url canonical JSON of `{normalizedHeader, occurrence}`. Duplicate headers remain distinct. The index locates a cell only after column identity resolves.

A binding records `targetFieldId`, `canonicalFieldId`, `sourceColumnId`, and `confirmedAt`. Bindings key on target paths, so two paths may share one canonical concept. A mapping also records workflow, projection fingerprint, layout fingerprint, header row, columns, and `savedAt`.

In `src/models/intake/mapping-snapshot.ts`, `headerFingerprint` hashes sorted normalized-header/occurrence pairs. It ignores column order while preserving duplicate counts. Stored manifests also retain a separate mapping snapshot hash.

### 2.2 Retained imports

`src/backend/storage/sqlite/imported-artifacts.ts` keeps preparation and submitted JSON on one `artifacts` row. The session and manifest schemas validate these records. The dashboard does not open intake sessions. Importing a library spreadsheet and starting a run from saved rows use the workbook and start-plan paths.

### 2.3 Library mappings

`src/rules/spreadsheets/column-mapping.ts` prepares library column bindings. The dashboard checks
mapped values with `spreadsheetValueMatches` in `spreadsheet-fields-model.ts`. For a nonblank
canonical value it runs the field coercer and schema. Worksheet mappings determine which
saved spreadsheets a workflow can use.

## 3. Spreadsheet and PDF extraction

`src/backend/processing/spreadsheet/spreadsheet-grid.ts` is the shared CSV/XLSX edge. It uses strict `csv-parse` parsing and `read-excel-file`. CSV has one sheet named `default`; XLSX defaults to its first worksheet. Unknown worksheets, empty sheets, and unreadable files are explicit refusals.

At this edge, date-formatted XLSX cells use UTC calendar components, numbers become decimal text, booleans become `true`/`false`, and nullish cells become blank text. Non-finite numbers also become blank text. Unexpected cell objects throw. XLSX rows are padded to the widest row. CSV inconsistent field counts fail in its parser.

`rankHeaderRows` in `src/rules/intake/header-discovery.ts` considers the first 20 rows. Structure determines candidates; aliases provide a capped bonus. Preselection requires confidence 0.7 and margin 0.1. Ambiguity yields `headerRowIndex: null`, not an inferred mapping.

The registered `extraction/extract-spreadsheet` task uses the same grid edge. It returns columns, rows, header candidates, sheets, and `skippedRows`, with at most three samples per column. Its explicit header selection additionally refuses blank rows and rows without data beneath them as `invalid-header-selection`.

`extraction/extract-pdf-pages` in `src/backend/processing/extraction/tasks/extract-pdf-pages.ts` rasterizes content-addressed PDF bytes to content-addressed PNG pages at scale 2. It passes a copy of the input bytes to `pdf-to-img`, which resolves the WASM decoder from its installed PDF.js dependency. Errors are `unreadable-pdf`, `empty-document`, and `page-out-of-range`. A requested page window is never clamped. `pageCount` describes the whole document; `sourcePage` retains the original one-based page number. This task does not read AcroForm fields.

## 4. OCR, roster matching, and generated records

### 4.1 Form instructions and OCR admission

`src/models/ocr/form-registry.ts` registers `oath`, `emergency-contact` and `i9`. `src/models/ocr/form-spec.ts` defines the oath and I-9 fields and checks each form. Page kinds are `oath`, `emergency-contact`, `i9-section1`, `i9-section2`, `boilerplate`, `unrelated`, and `blank`. Each form owns its fields, mandatory paths, page-kind applicability, and extraction notes. `buildExtractionInstruction` in `instruction.ts` derives the prompt and answer skeleton from that registry.

`admitOcrExtraction` in `src/models/ocr/extraction.ts` calls `admitRecord` in `src/models/ocr/record-admission.ts` for record checks. The gate strictly parses form, source provenance, `readAt`, source digest/page, classification, and nullable record. The provenance union retains `provider`, `local-agent`, and `operator`; it does not grant access or change admission rules.

On a data page, every declared path has a raw reading or a typed absence: `not-on-form`, `blank`, or `illegible`. Missing and extra paths refuse. An off-section field accepts only `not-on-form`. A wrong-form or dataless page is admitted with `record: null`, not fabricated answers.

OCR admission uses the canonical field coercers and schemas. Invalid readings remain `unreadable` with raw text and a reason. Missing or unreadable mandatory fields populate `blockingPaths`. Empty `blockingPaths` means ready for review, not approved.

`answersFingerprint` hashes canonical reading facts, excluding producer, time, and confidence. `pageFingerprint` includes classification. `extractionsAgree` also checks form, source digest, and source page. Answer fingerprints alone do not identify a page.

### 4.2 The OCR task and connection refusal

`ocr/extract-form-page` builds the generated instruction, calls the `ocr.extract` capability, and passes its response to the shared gate. The task output is `AdmittedExtraction`, not a separate provider shape. Its declared errors are `provider-unavailable`, `incomplete-extraction`, and `unreadable-page`. The contract's default freshness limit is four hours with overrides forbidden.

`createProviderClient` in `src/backend/processing/providers/provider-client.ts` requires the registered OCR adapter policy. With no adapter, an OCR call returns `unavailable` / `adapter-unavailable` / `OCR provider not connected`. The task reports `provider-unavailable`. Only the client can record `ocrDispatch: "adapter-absent"` before issuing a request ID. An adapter response with the same message carries no such evidence.

Worker composition registers `ChatGptOcrAdapter` against its issued profile and account owner. The adapter validates artifact bytes, singleton PDFs and response metadata before returning a submitted extraction to the task's admission gate. Its fixed backend model is `gpt-6.1-sol`, independently of assistant preference. Production uses Subscription. Development and staging use the current Settings access choice for Start readiness and OCR. An account or model refusal stops the operation. Each account establishes a single-use operation before page reads and checks profile custody and cancellation before publishing a response. The subscription account also checks account revision and permits its authenticated initial refresh.

Settings Test OCR uses the same page reader and selected account with one fixed synthetic PDF held only in memory. Its exact schema-validated reference identifies those bytes for one invocation; it never publishes a disk artifact. It returns safe completion metadata after extraction admission and known-content verification. It accepts no operator document and creates no workflow checkpoint or business receipt. Composition does not establish live account/model availability or enable a workflow's served switch.

The retained CLI helpers in `src/backend/transports/cli/ocr.ts` generate instructions and admit supplied JSON. They do not implement the subscription connection or authorize agent operation of the HR app.

### 4.3 Stack classification and grouping

`src/models/ocr/stack.ts` validates a `ClassifiedStack`; it does not perform image classification. Duplicate `sourcePage` values refuse. `groupStack` needs only page number, kind and subject name, and puts each supplied page in a subject, `unidentified`, `otherForms`, or `dataless` bucket.

`personMatchKey` lowercases and sorts alphabetic name tokens, drops single-letter tokens, and requires at least two tokens. Matching is exact across the whole supplied stack. It does not pair adjacent pages or infer fuzzy name matches.

A subject is `complete`, `duplicate`, or `incomplete`. Duplicates take precedence, while `missingKinds` still names absent sections. An I-9 comprises Section 1 and Section 2 pages; an orphan section remains visible as incomplete. `reportStack` exposes classified/accounted totals and kind counts. The schema does not prove the supplied classifications cover every page of the original PDF.

### 4.4 Durable extracted records

The provider-free contracts in `src/models/workflows/ocr/` bind an original PDF and every rendered
page in a fingerprinted source manifest. Page accounting retains one ordered child outcome per
original page, including failed, cancelled and blocked children. Each successful reading binds its
manifest, original page, image and explicit reading invocation. Replay keeps that extraction ID;
a deliberate rereading uses a new invocation. Manual readings retain operator assertion provenance.
The immutable review seed retains raw fields and absences, separate duplicate records, roster source
evidence and match proposals, and explicit unresolved identity work. Source binding and review seeds
support all three canonical forms. The child-only production definitions in
`src/workflows/ocr/` and `src/workflows/ocr-page/` compose full-document rendering, subscription or
manual page readings and all-settled page accounting. Each form declares its lookup in the form
registry: Emergency Contact and Oath use Person Lookup; I-9 uses the I-9 official-signer lookup.
The generic descriptor has two lookup edges derived from the review; the form's unused edge emits an explicit
empty join. Requests deduplicate identical search inputs while retaining every contributing record
ID. Person and signer results retain their distinct output schemas. Neither grants approval.
Page children are hidden unless failed; lookup children are inline. Record-group lineage remains
the delegation owner's responsibility.

`src/backend/app/composition/worker/run-resources.ts` admits the retained run before OCR capabilities are issued;
the checkpoint publisher verifies its exact claim, delegated page and lookup membership and operator
start authority. `sourceRunId` is an optional assertion and must match the actual OCR run when supplied.
Page checkpoints publish immutable readings in their authority transaction.

The native `artifacts` table stores `imported`, `extracted`, and `generated` rows. `AuthorityDatabase.authority.ocrExtractions.insert` accepts only a validated `OcrPageReading` and stores its exact source-bound `extractionId`, full page input and admitted extraction. Reusing the same reading identity and content returns `existing`; changing any content at that identity refuses with `ocr-extraction-replay-conflict`. A deliberate reread uses a new `readingId` and appends a separate extraction. `get(extractionId)` reads exactly that version. `findBySource(imageSha256)` returns every retained version in page/ID order, never a selected latest reading.

`src/models/ocr/stored-extraction.ts` owns the current stored evidence union. `source-bound` retains original-PDF, rendered-image, manifest and reading identities. `unbound-source` preserves an extraction and its original artifact ID when those bindings were never recorded; it cannot supply missing PDF or reading provenance. New repository inserts cannot create unbound evidence. Migration 12 wraps existing extraction payloads in that explicit state without changing their extraction content or artifact identity. The stopped upgrade validates the source format and verifies a backup before conversion; ordinary readers accept only the current envelope.

`src/backend/storage/sqlite/extracted-artifact-row.ts` checks every stored extraction against its native columns. `artifacts_extracted_immutable`, `artifacts_no_replace` and `artifacts_retained` protect updates, replacement and deletion. The existing artifact authority, inspection, backup and deletion inventories retain both evidence states.

`src/models/ocr/review.ts` owns PDF upload records, canonical review revisions and exact selected approval snapshots. `src/models/ocr/operator-record.ts` assigns operator record IDs and validates corrections.
The native OCR repository stores them in `ocr_source_uploads`, `ocr_review_revisions` and
`ocr_approved_snapshots`. Uploads accept PDFs up to 25 MiB through the guarded typed client and
the existing content-addressed writer. Source-page reads admit the current person, run, revision
and original page before preparing a verified byte lease, then revalidate after preparation.

`add-ocr-record` creates an unselected operator-added record under the existing command transaction
and expected-review-revision CAS. Its stable ID includes the original PDF digest and creation command
identity. Record provenance retains that command, its server creation time and exact form-specific
page bindings; I-9 retains both section bindings. Blank fields use canonical form admission and block
approval until resolved. Corrections can change the fields and bound original pages, preserving the
creation identity and reading date. These records use the existing JSON revision/snapshot authorities;
no separate table or database migration is needed. Original extractions, lookup outcomes and the review
seed remain unchanged. Source projections identify operator-added records without claiming a lookup.
Authenticated rebuilds retain them only while their bound source-page evidence remains unchanged.

The final OCR result checkpoint publishes revision 1 with the actual run identity. OCR rebuilds
its derived review and result tasks when it resumes. Changed authenticated child outcomes publish
a later checkpoint-origin revision from one complete seed. Each record retains corrected fields,
discard and asserted EID when its source extraction, record facts and own lookup evidence are
unchanged. Changes to another record or grouping issues do not reset those choices. Changed or
removed record evidence invalidates that record's earlier choices. Served Logs and the review
section identify the affected page and revision until the operator edits that record again.
Unchanged child evidence leaves the current revision and its corrections intact. Machine rebuilds
refuse after an approval snapshot exists.
Failed page and lookup retries use native delegation refresh for parked review and completed
read-only parents. The accepted cohort wakes the same parent once; revised lookup manifests retain
unchanged fresh reads and admit new records without rewriting the original membership or settlements.
Operator retry refuses while the OCR parent holds a worker claim. A queued parent that has already
admitted lookups cannot retry a page until it parks; authenticated delegated recovery retains its
separate continuation authority. Corrections, discard and restore refuse while a replacement awaits
a rebuilt review, so an accepted edit cannot disappear at publication.
Creation, corrections, discard and restore append immutable revisions with expected-revision CAS and command replay.
New mutations refuse with `OCR_REVIEW_REFUSED` once an authenticated approval snapshot exists,
including delayed edits whose OCR revision still matches after the gate queues the run. The check
and revision append share the command authority transaction. Exact replay of previously applied
commands and read-only historical reconciliation remain available after approval.
The same transaction advances the canonical run version through its lifecycle service so existing
Queue and selected-detail subscriptions replace their reads. The `review` section serves source
pages, fields, provenance, issues, current revision and immutable snapshots; `people` remains unavailable.
Read-only command-result queries reconcile uncertain creation or correction without replaying it.

Records authenticates the original review checkpoint through its protected native publication and
the revision's full-checkpoint digest. The publication binds the original schema hash and value
together; later schema additions do not rewrite that evidence or substitute today's schema hash.
The retained value must still parse through the current review schema. Workflow replay and snapshot
release keep their separate current-build and freshness checks.

Under Documents, choose Standalone OCR, select Oath, Emergency Contact or I-9 and attach a PDF.
Saved roster requires a current spreadsheet and worksheet. No roster is an explicit choice and
sends no workbook references. An unavailable roster blocks a saved selection. Start shows the
form, roster choice and selected worksheet names. Planning and confirmation check the PDF name
against the retained upload. Rerun keeps the PDF, form and roster revision and waits for Start.
Retry verifies and reuses a successful extraction even when cancellation came before the page
reading was saved. A failed page can be sent again only when its failure evidence proves the
adapter was absent before invocation. Direct page Retry checks the original PDF before offering
the action and again before queuing a replacement. A lost response requires a new reading.
Notifications for this run and its children omit filenames and people.
Records keeps the original pages and editable corrections. Standalone OCR has no approval or filing step.

OCR defaults to review-only completion. Explicit release mode parks on its registered operator
gate. `resolve-gate` verifies the exact current revision, digest and selected record IDs, freezes
the snapshot and settles the gate in one authority transaction. Approval rechecks the registered
lookup dependencies and current page/lookup outcomes; pending replacements and an older review
after replacement completion refuse until a rebuilt revision is published. Parent completion returns that
snapshot reference. Later drafts cannot mutate it, and checkpoint recovery refuses a superseded
approval. Workflow activation and live selector acceptance remain separate from retained approval
authority.

### 4.5 Roster matching and contact advice

OCR declares the `ocr-roster` workbook type with `eid` and `fullName` fields. Run planning captures
all data rows from the selected named library version; omission selects the current in-use version.
The reference retains named-version identity separately from the captured current library CAS. The run retains the full reference once; its canonical input binds the
workbook identity, version, reference digest and ordered typed roster rows with worksheet/row IDs.
Caller-supplied roster values refuse.
Duplicate people remain separate rows, missing identities remain null, and invalid identity values
refuse admission. Matching uses that captured snapshot, without SharePoint delegation or a later
library read. Artifact roster provenance remains valid only inside retained review evidence; new
canonical OCR inputs accept workbook provenance only. No retained correction, snapshot or digest
is rewritten.
Finite nonnegative integer EID cells use the canonical EID coercer; the retained workbook reference
keeps their original numeric type. Boolean, date, fractional and invalid EID values refuse.

`roster/match-spreadsheet` re-parses the roster through the shared grid edge. It verifies the mapping layout fingerprint and requires EID and full-name bindings. Its errors are `roster-unreadable`, `mapping-mismatch`, `no-eid-column`, and `no-name-column`.

`src/rules/matching/roster-match.ts` owns scoring and mismatch decisions. A claimed EID is not replaced by a different name match. `name-eid-conflict` has confidence zero; distinct-EID top ties are `ambiguous`; `no-match` has `matchedEid: null`. `src/rules/matching/match-confidence.ts` owns tiers: high at 0.6, low below 0.4, otherwise medium. The task's default freshness limit is 24 hours. Matching returns records and performs no workbook writes.

`normalization/read-contact-advice` applies deterministic relationship, phone, country, state, and ZIP rules. Optional geocoding uses Census before Nominatim for US-shaped addresses, otherwise Nominatim. It records city/state/ZIP advice and observation provenance; it does not offer street-line replacements. Its output includes `normalized`, `relationshipCanonical`, `changes`, and `complete`, `ambiguous`, or `advisory-unavailable` disposition. Ambiguity takes precedence when unresolved fields remain. No AI normalization arm exists. This read task does not approve or submit the advised values.

#### Oath Upload

Review one oath PDF and release its approved records. Release refuses a record without an Employee ID
or employee signature, a date that Relay cannot read, and two records with the same Employee ID.
A blank date is allowed, because Relay reads it from CRM.
Relay starts one Oath Signature child for every approved record and waits for all results.
A skipped, missing or unverified signer stops the inquiry. A dry run stops at the signer preview
because the inquiry needs the completed signer results. Live starts and resumes are blocked before
the first signer Save until ServiceNow can verify the ticket and saved attachment together.

#### OnBase Import

OnBase Import uses the Emergency Contact review and its existing required fields. Each selected
record needs a name, an asserted employee ID consistent with the reviewed ID, and one original
page in the uploaded PDF. No other active record may claim that page. Before release, Relay
checks pending approvals and retained OnBase imports for the same PDF digest and page.
A confirmed or unresolved import for another employee blocks release, even after run deletion
or when Emergency Contact filed the page. Previews and proven absence leave no filing claim.

#### Approved Emergency Contact consumption

The Emergency Contact PDF operation awaits OCR release before reading or acquiring contacts.
When the run will file pages in OnBase, approval refuses selected records that assign the same
source page to different employees. Records for the same employee and page share one filing.
This check covers selected records only. [Review the entire page](../guides/workflow-authoring.md#15--example-approve-a-pdf-save-and-file)
before release.
The local `ocr.approved-snapshot` capability authenticates the current run, attempt, claim and
registered task, its exact native OCR child, and the reference returned by that child's terminal
result. Member reads additionally authenticate native membership and exact canonical record/EID
binding. Each call checks the current review revision and approval digest; foreign references,
altered records and later drafts refuse. Snapshot records keep the operator's selected order.

The shared graph builder lives in `src/workflow-kit/approved-ocr-records.ts`.
The Emergency Contact draft stores an operator-reviewed `contactAddress` on each review record.
The `correct-ocr-record` payload accepts this optional strict object with `kind` equal to `explicit`
(separate address) or `same-as-employee`, and `fields` containing all six keys `address1`,
`address2`, `city`, `state`, `postalCode`, and `country`. Each field is nullable, but a country
must be explicitly supplied for release to Emergency Contact. The editor submits the full choice
with each correction; omitting it clears the choice. Extraction answers remain the original
reviewed form fields, including blank or unreadable evidence. The draft editor must let the
operator explicitly select the mode, enter or confirm every address field, and verify the
landed correction including `contactAddress`. Older records without this choice require a fresh
review and approval before member admission. The record and its choice are included in the
existing review revision and immutable approval digest.

The Emergency Contact consumer preserves the reviewed address and country exactly. Nonblank
reviewed contact address fields must agree with the choice, and a same-as-employee choice must
also agree with any readable employee address fields. Missing or ambiguous evidence refuses
release to Emergency Contact. The driver checks the same-address flag and reads the complete
staged address back. The separate-address editor cancels and refuses as `staged-effect-mismatch`
when the country UCPath displays differs from the approved country. A reviewed relationship
maps to its UCPath option through the exact option label or the fixed alias table in
`src/rules/ucpath/emergency-contact.ts`. Any other value refuses as `relationship-unmapped` for
manual correction and never becomes Other. Conflicting desired primary effects for one EID
refuse before member admission. Equal effects retain every selected record and share the permanent
desired-effect key.

One OCR release covers the declared primary policy and ordered preparation plan. A different
existing primary is bound by its unique full effect, row locator and original complete-set
fingerprint. Preparation reopens the employee editor, verifies unchanged contact content, unchecks
that primary, verifies the demotion, then adds the new primary and verifies the final protected set.
Original observation evidence is retained while fresh read times may advance. Original and final
full-set captures are required; capture failure fails the preview. A staged page cannot prove saved
presence on a later read.

Member previews use the ordinary protected sequencer and stop after preparation. Exact persisted
presence skips preparation; an indeterminate probe or an attempting/parked permanent key refuses.
The permanent key is employee plus canonical desired effect, independent of run and before-set.
Real mode follows the same authenticated approved-snapshot route before contact acquisition.
The protected sequencer captures the submit boundary and durably fences one Save. The production
page adapter supplies the Save port; `CONTACT_SAVE_UNAVAILABLE` applies to compositions without it.
Save succeeds only after an independent complete persisted-set re-read matches the approved plan
and the mandatory `ucpath/verify-emergency-contact-plan` verifier confirms it. Post-fence uncertainty
parks as `UNKNOWN` without automatic retry. Dry runs create no write intent and never click Save.
The [write-safety contract](write-safety.md#current-write-keys) owns the detailed Save and verification rules.

Emergency Contact is a served dashboard workflow. The code and this reference describe its admission and save boundaries.

Delegated read-only children retain `dryRun: true` and return ordinary read results.
Parents with supported descendant transactions aggregate authenticated child previews separately
from ordinary workflow output. Root compositions with neither a local transaction nor a supported
descendant transaction still refuse dry-run admission.

### 4.6 Artifact projections

`DurableArtifactProjectionSpec` in `src/models/workflow/artifact-projection.ts` declares a producing node/path, record schema, stable key fields, sink, and blocking behavior. The workflow factory validates declarations. The executor commits a checkpoint and derived update rows together, then blocks on its injected projector. Missing wiring or projection failure is a node failure, not a successful run or a dedicated parked-projection state. CRM Doc Download and I-9 Check declare `artifactProjections`.

`createArtifactSinkProjector` in `src/backend/storage/artifacts/artifact-sink-projector.ts` resolves pending updates through `artifactOutbox`, `artifactSinkHeads`, and `generatedArtifacts` repositories over the native artifact store. It acquires an exclusive destination lock, checks update order and publication generation, and skips already-projected updates. Head advancement and acknowledgment commit together after file publication. Failed publication remains `failed` or `conflict` and propagates. Lock and descriptor closure failures
retain actual custody and block worker admission release.

`named-file-output-sink.ts` publishes one named file or one collection per run through the closed `documents-file`
sink kind. Its durable sink key includes the original run ID. `src/backend/app/composition/worker/artifact-output.ts` composes the
projector and resolves the configured documents directory from the source run's retained, verified
configuration snapshot. The sink checks destination names, the collection manifest when present and each
file's retained bytes. It syncs private stages, records preparation and atomically links each file to
an absent destination. Existing files, directories and symlinks block publication. Even byte-identical
unowned destinations are collisions. A run cannot register a second named output.
CRM Doc Download produces one ZIP per nonempty worksheet in a single run. The workflow chooses
each ZIP's folder contents. The sink preserves the bytes and acknowledges the collection as one
output after verifying all published files.

`createXlsxRetentionSink` in `xlsx-retention-sink.ts` owns the four-column layout `stableKey`, `keyValues`, `record`, `projectedAt`. It upserts by stable key and verifies the current head and retained bytes before writing. Existing unowned files, missing recorded files, symbolic-link destinations, and changed bytes refuse. A head-hash conflict preserves the operator file and writes the intended update beside it as `.pending-<outboxId>.xlsx`.

Publication verifies content-addressed readback, prepares the publication identity, stages with exclusive creation, syncs bytes, rechecks the destination, replaces it, syncs the directory, and verifies published bytes. A file replaced before database acknowledgment can leave uncertain publication. Replay requires the publication evidence. The I-9 Check tracker includes a derived worksheet alongside the publication journal.

## 5. Validation and stored manifests

### 5.1 Row dispositions and manifest evidence

`RowRejectSchema` has `unmapped-required`, `cell-coercion`, `field-schema`, `workflow-schema`, `duplicate-identity`, and `cross-field` arms. Each current rejection must refer to a rejection entry for the same source row.

`IntakePlanManifestSchema` in `src/models/intake/manifest.ts` decodes the stored manifest.
It retains the original source, fingerprints, valid inputs and item IDs, corrections, exclusions
and rejection history. Each source row has one disposition of `valid`, `rejected` or `excluded`.
The decoder checks row coverage, unique valid item IDs, exclusion confirmations and totals.
Earlier rejection entries can remain after a correction.

### 5.2 Historical command and run records

`src/rules/commands/families/intake.ts` preserves the request shapes that command journals and audits read. The kernel returns recorded outcomes on replay and refuses new intake actions. A run batch can still have an `intake-manifest` origin. Queue, Logs, Records, Analytics and Rerun read the retained run without reopening its intake session.

## 6. Context Data and values for Rerun

### 6.1 Read-only Context Data

`src/backend/runs/queries/data.ts` builds `context-data` from canonical run authority and descriptor-declared `capabilities.editData.fields`. The name remains in the descriptor; the served data section has no save policy or checkpoint-edit command.

The query checks run, workflow/item, attempt, claim generation, descriptor identity, and output-schema hash before exposing a scalar. It distinguishes absent checkpoints, absent outcome fields, malformed coordinates, deleted runs, and unavailable readers/descriptors. Entries carry node/field coordinates, checkpoint evidence, provenance, and declared origin/freshness where available. Run observations remain separate from checkpoint entries.

### 6.2 Source-bound Rerun

`src/backend/runs/start/plan.ts` and `rerun.ts` plan a new run from operator-submitted values and selections. The source remains read-only. `buildRerunPlan` checks source id/version, descriptor/input/checkpoint compatibility, selected required steps and omission cascades, and copied-value attribution. The source must be a finished run with outcome `done`, `failed`, `interrupted` or `cancelled`. An active submission blocks Rerun. A failed, interrupted or cancelled source with a parked save can start a fresh run. The new run can read, but the [write check](write-safety.md) stops it before any external change while a linked save remains unresolved.

Prior transactions provide repeat-warning evidence, not execution authority. The warning acknowledgment and final start consumption remain separate boundaries. [Write safety](write-safety.md) owns their execution and repeat-consent requirements.

### 6.3 Declared fields and checkpoint patches

The workflow factory still validates `capabilities.editData.fields`: fields belong to checkpoint-replayed task nodes and resolve through their output schema. Transaction proof fields and always-rerun nodes cannot be declared there. Person Lookup declares its three CRM date paths for Context Data.

`RunEnvelope.injected` and executor patch-consumption code remain internal model/runtime facilities. The executor applies patches only during checkpoint replay, validates the whole patched output, and refuses leftover corrections for nodes it executes instead. `RunCommandRequestSchema` contains no `edit-checkpoint` arm. There is no dashboard save endpoint.

### 6.4 Explicit values offered from completed output

`readRerunValues` in `src/backend/runs/start/rerun-values.ts` uses one authority read snapshot. It validates source eligibility, descriptor, canonical input, source-owned checkpoints/gates/failures, and transaction proof relationships.

The descriptor's `rerunValues` mappings name exact source node/field and target input or omission field. Available values need completed source facts, recorded provenance, compatible target schemas, and no retained protected data. Unavailable reasons include `not-completed`, `not-recorded`, `protected`, `target-invalid`, and `provenance-unavailable`. Malformed source evidence refuses.

When plain-parser source input is withheld as protected, Rerun offers only declared ingress identity fields accepted unchanged by the current input and canonical schemas. Each field is checked separately against protected bindings and embedded protected values. Safe identity fields use the partial source-input response; protected identity remains unavailable. Unprotected source-input responses keep their existing shape. Server-owned values such as `timekeeperName` stay off this wire; new Rerun plans reuse their retained source bindings through protected-input admission.

Omitted-step assertions are unfinished facts, not observed completion. The response contains source coordinates, steps, values, and transaction warning facts. It creates no plan, repeat consent, run, checkpoint, or settings change.

Salary Cost Transfer applies its declared field transforms to Context Data and Logs.
Payroll collections expose counts. Pay dates and transfer comments stay in local evidence.

## 7. Intake boundary protections

1. `mapping.ts` distinguishes duplicate headers by occurrence.
2. `manifest.ts` uses `manifest-row-issues.ts` to check row coverage and totals.
3. `defineIntakeProjection` requires the canonical schema object at every mapped leaf; `intakeProjectionRegistry` requires the descriptor's input schema object.
4. `admitOcrExtraction` checks every declared field and typed absence without granting weaker admission to a producer.
5. `groupStack` matches exact name keys across the supplied stack and keeps unidentified, duplicate, incomplete, and wrong-form pages visible.
6. `imported-artifacts.ts` and native triggers hold submitted import content immutable; OCR insertion refuses a different whole reading at an existing extraction ID.
7. `artifact-sink-projector.ts` and `xlsx-retention-sink.ts` serialize publication and refuse unowned or changed workbook bytes.
8. `data.ts` serves checkpoint values for reading. The start planner admits new Rerun values without mutating the source.

Tests mirror the model, rule, command, query, start, and artifact owners. `tests/architecture/processing/` contains `intake-canonical-field-registry.test.ts` and `intake-mapping-boundary.test.ts`. Declared scenario ids do not establish live results.

## 8. Stored import example

`tests/support/fixtures/dashboard/fixture-intake-authority.integration.test.ts` loads two runs
from one manifest. It checks the shared origin after reopening the store, then deletes one
member and reopens the store again to check the surviving run, session, manifest and source.

## Saved workbook reference data

`src/backend/workbooks/` owns the persisted library. Local imported and synced Library entries are
reference candidates; workflow Results remain outputs. Workflows declare known required fields,
a lookup key and mode, and writable outputs. Eligibility comes from the current worksheet mappings.
Each selected worksheet maps every required field exactly once. Reference keys match nonempty
strings exactly and compare finite numbers by their string value. Numeric and string collisions
remain ambiguous. Captures retain typed values, including dates, and keep worksheet and row identities.

Keyed reads return the requested matches. An empty key list captures no rows. Full-roster reads
use `mode: "all"` and capture every data row in worksheet order, including duplicates. Their separate
schema makes full-roster captures read-only.

A browser selection carries the library ID, worksheet ID and current content revision. Workflows
that support physical-row selection can also bind a row coordinate. Planning captures the worksheet's
mappings and values at that revision. Confirmation checks the revision again. Historical run
references keep their original bytes and schema hashes for evidence and historical display.

Batch row review uses the gate decision registration for each workflow and step proof in
`src/models/trust/gate-decision-entries.ts`. Its `rowSelection` names the evidence the picker reads:

| `rowSelection` | Input fields | Workbook reference | Workbook fields and key | Evidence and gate condition |
| --- | --- | --- | --- | --- |
| `roster` | `roster`, `rosterChoice` | `ocr-roster`, mode `all` | `OCR_ROSTER_FIELDS`, keyed by `eid` | The captured roster. `worksheet-row-choice` waits when input `rosterChoice` equals `required`. |
| `i9-retention` | `asOf` | `action-history`, mode `keys` | `I9_CHECK_REFERENCE.fields`, keyed by `eid` | Tasks `read-reference` and `read-reference-conflicts`. `worksheet-row-choice` waits when the conflict task's `needsChoice` is true. |
| `crm-documents` | `people` | `onboarding-roster`, mode `keys` | `CRM_DOCUMENT_ROSTER_FIELDS`, keyed by `email` | Task `document-rows`. `document-row-choice` waits when its `state` equals `resolve-required`. |

A new workflow normally uses `roster`. It reuses the two field schemas from
`OcrCanonicalInputSchema.shape`, and the rest of its input is its own. Start fills both fields from
the selected worksheets and refuses values the caller supplies. When the rows agree, the gate is
skipped. Registration checks the declaration, input fields, workbook reference, tasks and gate in
`src/workflow-kit/validation/row-selection.ts` and refuses an unusable pairing with an error that
names the missing field. `requiredWorkbookFields` must equal the listed fields in the same order,
with no extra field. `rowSelectionFromVersion` withholds row choices from runs of older
workflow versions. Only the I-9 registrations use it.

Before the first choice, Relay checks that the run's workflow version, contract fingerprint and stored
input match the registered workflow. On a mismatch the picker is unavailable and the choice is refused. Both use the `WORKBOOK_RUN_OUTDATED`
text, which tells the operator to cancel the run and start it again.

Candidate projection, operator resolution and execution authentication use the same registration. Resolution checks the retained source digest, workbook type and current
revision before recording an operator selection. Historical choices retain their recorded evidence.

A save replaces the current spreadsheet. Its content revision guards edits, reads and workbook
writes. The creation record independently proves workflow publication replay. Clone copies the
current content to a new entry. Retired naming actions retain their original requests in the local
journal. Assistant Undo stores the prior content for replacement edits and checks the current
revision and catalogue revision before restoring it.

All content writers first persist operation identity, digest and admission sequence, then settle the
oldest pending operation for that workbook in a short transaction. The current content, cell ownership, Sync key evidence and receipt commit together. Conflicts settle as resolve-required receipts without partial writes.
Prospective content that exceeds the schema's limits settles refused/invalid without changing
the master or ownership; the queue then continues with its next operation.
Run patches address canonical fields and stable keys, and fill only empty cells or unchanged Relay
fills. Operator edits, including clears, retain ownership tombstones. Explicit row selections must
recheck current key membership and CAS revision. The journal retains source identity, key, old/new
cell values, time and sequence; reusing an operation ID with different input refuses.

Workbook-scoped HTTP commands retain the operator loopback/JSON guards. Operator source identity
and time are server-owned. Manual Sync downloads/parses before admission, rechecks the expected
revision, and reconciles owned fields by unique keys. It preserves Relay fills and operator edits to
those fields, including cell metadata. Production Sync uses the selected profile's command browser,
the shared credential-scoped Duo ceremony lease and SharePoint's current-user proof. The command
captures active settings and protected revision, cancels on profile closure and retains uncertain
native or authentication custody. The browser closes with proof before import and master settlement;
the logical command remains active through the final CAS. A replayed receipt performs no download.

Sync accepts a clean direct `.xlsx` or `.csv` file URL on the configured exact SharePoint tenant.
Opaque sharing links, Office viewer URLs, arbitrary query strings and foreign tenants refuse before
protected access or browser launch with `SHAREPOINT_LINK_UNSUPPORTED`. Missing links return
`WORKBOOK_SYNC_LINK_REQUIRED`. SharePoint REST resolves the canonical path to a file UUID, then
downloads that file through the owned authenticated browser context with same-origin credentials,
no redirects and a 20 MiB streaming bound. Current-user identity and absent sign-in controls must
both be proved; URL, HTTP status or a session cookie alone cannot authorize Sync. Downloaded bytes,
credentials, user identity and link queries never enter diagnostics. See Microsoft's
[file REST API](https://learn.microsoft.com/en-us/sharepoint/dev/sp-add-ins/working-with-folders-and-files-with-rest)
and [sharing-link limitation](https://learn.microsoft.com/en-us/sharepoint/dev/spfx/shorter-share-link-format).

Link import saves the downloaded grid, link and prepared mappings in one transaction. The first
content revision after linking uses the shared file-picker header and field rules. Competing
suggestions for the same field stay unmapped until reviewed. The sync status records the completed
download. Existing worksheets with missing bindings stay readable. Setting up column mapping saves
unmapped bindings for the selected worksheet through the normal version check and readback.
The repair keeps the stored header and source rows and preserves existing mappings on other
worksheets. Reload columns reconciles an unconfirmed setup, mapping edit or mapping copy
by reading the saved workbook against the held save intent. If the read confirms the intent,
Relay confirms the earlier save and keeps any later edits visible as unsaved.
A newer content revision prevents the earlier save from applying at its original revision. At the
same revision, Relay releases the draft only when a definitive response ended the save request and
one read snapshot verifies the revision and an empty workbook operation queue. A lost or unreadable
reply can leave admission in flight, so an empty queue at the same revision cannot resolve it.
While proof is unavailable, Relay keeps the draft held. Back and the breadcrumb return to the
library while the current dashboard session retains the draft and blocks conflicting workbook
changes. Reload reads without settling or canceling queued operations.
See the [Spreadsheets dashboard contract](dashboard-surfaces.md#spreadsheets).

A mapping save with the same grid preserves existing cell ownership and records no cell edits
for that worksheet. Relay refuses to clear or move an owned field or a captured key binding.
After a refusal, the operator can discard the mapping draft and reload the saved revision.
General and keyed Sync keep cleared bindings and explicit choices among duplicate headers
by position when the download proves
the stored source header row, column count and raw typed header values in order. A legacy worksheet
with missing bindings keeps those bindings absent and retains the header position after the same
proof. A failed positional proof stops Sync for review. Carrying owned cells forward still requires
unique row keys and the evidence required by the workbook's Sync path. Identical typed headers
at multiple column positions cannot prove the continuity of an owned column. Sync refuses in
that case and preserves the saved workbook for review.
When a download omits an owned output column and Sync can still prove the row keys and layout,
Relay carries the original typed header cell and binding with the owned values. A later download
can match that column by the original header type and value.

Runs owns start snapshot retention, run-bound writer composition and Logs row resolution.

`rules/spreadsheets/workbook-io.ts` owns library XLSX/CSV import/export, using browser-safe
`@shbernal/ts-xlsx` for XLSX and the existing CSV parser/writer. Downloads omit selected hidden columns; the all-column writer retains and marks
them, using saved document and ZIP timestamps. Formula inputs retain cached values and the formula
presence flag; exported copies contain values. Theme/fill, rich text, links, number formats, typed dates,
worksheet dimensions and named structural refusals remain part of this boundary. The shared rules admit
at most 250,000 populated cells and 500,000 editable grid positions for both import and
saved-document validation. Oversized empty trailing padding is trimmed
without changing value coordinates and marks the workbook unsuitable for master mutation.
Import records unsupported metadata through namespace-aware OOXML admission. Master edits, keyed writes and Sync
refuse formula-bearing workbooks or unsupported metadata with `WORKBOOK_METADATA_UNSUPPORTED`.
Standalone Excel error cells also carry this flag because their display text loses the error type.
Clearing an incoming flag cannot bypass the stored master's refusal. The default Calibri font and
document creation/modification timestamps are admitted; edits use the library's saved timestamps.
Other document properties, table structures, non-cell styles and opaque package parts are refused
for master mutation. Export creates an explicit value copy and never overwrites the source file.

The `ocr/read-approved-records` service task reads a run's exact native OCR delegation outcomes through the local `ocr.review` adapter. The shared lifecycle reader authenticates the running task and its exact many/terminal OCR dependency, ordered native outcomes and each current approved snapshot; missing, foreign, altered and stale selections refuse. Corrected selected records stay separate from the original review seed.

The worker composes `xlsx-retention` at the source run's retained `paths.i9CheckTrackerPath`, including verified physical-path relocation. Its four-column publication journal retains the existing receipt and recovery protocol; a derived I-9 Check worksheet presents the nine retention columns and the latest observed row per person. Unowned or changed destination bytes refuse.

### Legacy cleared bindings with unprovable ownership

A cleared binding can leave ownership attached to a field without identifying its original
physical column. Historical mapping-only saves can also leave operator ownership entries for
unchanged cells. Those entries alone cannot distinguish an edit from a mapping change. When
the original mapping cannot be proved, Relay preserves the current cells and refuses to
reattach the field or Sync affected owned rows. A matching label or a plausible value is
insufficient evidence. The operator can retain the saved spreadsheet for review and import a
verified source as a separate spreadsheet with reviewed mappings.
