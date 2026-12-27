# Store catalog

Code owns store declarations and task behavior. This reference locates reusable tasks and the
modules that bind them. The catalog describes registration, not live system readiness.

Profile credential encryption keys belong to the OS credential store (`Relay`, installation/profile
account), owned by `storage/configuration/credential-key-custody.ts`. Machine key files hold
binding and custody evidence. Stopped person SQL backups are credential-free. A restored person
database still depends on its canonical credential records and the same native key entry.
See [credential authority and stopped conversion](clock-config-secrets.md#independent-private-credential-authority).

## 1 · How stores work

`src/workflow-kit/task-registry.ts` owns store factories and registry validation.
`src/backend/app/registries/task-registry.ts` composes `BROWSER_STORES`, `TASK_STORES`,
`browserStoreRegistry`, and `taskStoreRegistry` from the shared namespace loaders in
`src/backend/app/registries/task-store-loaders.ts`. When the worker prepares a candidate for
claim, it loads the stores named by that candidate’s compiled workflow, including when the
candidate is a delegated child.

| Factory | Namespace | Binding requirements |
| --- | --- | --- |
| `defineBrowserStore` | Browser system ID | Factory-declared driver and session provider name the same system. Every task uses the store's exact driver declaration object. |
| `defineServiceStore` | Service system ID | Tasks are sessionless reads without a browser driver. |
| `defineWorkflowStore` | `workflow:<workflowId>` | Tasks are sessionless reads without a browser driver or providers. |

All factories validate camelCase task keys, contract ID namespace prefixes, factory-defined tasks,
and unique contract IDs within the store. They freeze the store and its task map. OnBase requires
an identity-exclusive session provider. Other browser stores reject that exclusive setting.

`defineTaskStoreRegistry` accepts exact factory-created stores, rejects duplicate namespaces and
task IDs, and checks contract effects and references against its supplied corpus. The application
registry derives that corpus from the registered tasks. Descriptor coverage is checked separately
by `auditImplBindings` in `src/backend/app/registries/workflow-registry.ts`.

### Task and driver binding

`src/workflow-kit/task.ts` owns `defineTask`, `declareDriver`, and `declareDriverFor`.
A browser task binds its contract and implementation to a typed driver declaration. It declares
exactly one session for the matching system: `read` access for reads, `transaction` access for
prepare and commit effects. OnBase tasks also declare `exclusive: true`.
A download session requires a read contract with `artifacts: "content-addressed"`.
Headless tasks have no driver or sessions and use the read effect.

A browser declaration carries `semantic-ready` or `unwired` status. The three currently unwired
stores have empty task maps and no runtime system binding. The declaration's status alone is not
a factory check that prohibits tasks.

`src/backend/runtime/browser/system-bindings.ts` owns concrete driver construction, login recipes,
and authenticated-application verification for UCPath, CRM, I-9, OnBase, Kuali, New Kronos, and ServiceNow. Registration
alone does not provide those runtime bindings. Missing bindings refuse rather than substituting a
driver. [Execution and sessions](execution-and-sessions.md) owns session acquisition and teardown.

### Workflow composition and reuse

Workflow declarations under `src/workflows/<id>/workflow.ts` import browser-safe contracts from
`src/models/`. The backend workflow registry compiles each declaration and calls
`composeWorkflowModule` in `src/workflow-kit/workflow-definition.ts`. Composition resolves each
required namespace to one store and each contract to the exact contract object held by a task.
It refuses missing stores, duplicate stores, and contracts without an exact binding.

The catalog provides three authoring choices:

- **Reuse:** an existing task already returns the needed facts. The workflow names its contract.
- **Customize:** the system is implemented but lacks the operation. A sibling task uses its existing
  driver declaration and semantic driver interface.
- **Build:** the system has no runtime implementation. Its system module needs a semantic driver,
  login recipe, runtime binding, and verified selectors before workflow use.

Read tasks return a fixed contract shape for a page visit. Consumers project those facts or use a
workflow mini-store for a fold that can refuse with a durable failure code. Page extraction retains
raw observations; consumer-specific classification belongs in the fold. Optional blank fields use
the contract's explicit absent shape rather than a fabricated value.

A new output leaf needs matching `ctx.recordData` coverage. The collector in
`src/backend/runs/provenance/task-provenance.ts` checks every parsed output leaf against recorded
read values and refuses missing or contradictory provenance. A parent object point can cover its
leaves. Direct implementation tests with a no-op recorder do not prove this executor boundary.
[Task contract](task-contract.md) owns output, freshness, and observation rules.
[Write safety](write-safety.md) owns transaction sequencing and mutation authority.

## 2 · Per-store catalog

This section is hand-edited. It lists registered stores and tasks from
`src/backend/app/registries/task-registry.ts` and pending contracts from
`src/backend/app/registries/pending-impl-bindings.json`; the code is the authority when they differ.
Inputs and outputs list top-level schema keys, including union arms. Freshness is the contract's
default maximum age for reads. Driver status and `bound` describe declarations and binding;
neither proves a live session, successful dry run, or operator sign-off.

Update the entry when you add or change a store task.

_39 registered stores · 160 bound tasks · 0 pending contracts._

### `ucpath`

**Kind:** browser store · **Browser system:** `ucpath` · **Driver declaration:** `semantic-ready` · **Tasks:** 54 (35 read · 8 prepare · 11 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `ucpath/read-oath-profile` | Read Oath Signature dates | read | read | `ucpath` (read) | — | `emplId`, `expectedName`, `signatureDate` | `profile` | 0 (re-read every run) | bound |
| `ucpath/match-oath-signature` | Find exact Oath Signature date | read | match | `ucpath` (read) | — | `emplId`, `expectedName`, `signatureDate` | `state="present"` + `proof` / `state="absent"` + `evidence` / `state="ambiguous"` + `matches`, `observedAt`, `queryDigest`, `evidence` / `state="unknown"` + `reason`, `observedAt` | 0 (re-read every run) | bound |
| `ucpath/stage-oath-signature` | Prepare Oath Signature date | prepare | stage | `ucpath` (transaction) | — | `emplId`, `expectedName`, `signatureDate` | `profile`, `stagedPageState` | — | bound |
| `ucpath/save-oath-signature` | Save Oath Signature date | commit | save | `ucpath` (transaction) | — | `emplId`, `expectedName`, `signatureDate` | `proof` | — | bound |
| `ucpath/verify-oath-signature` | Verify saved Oath Signature date | read | verify | `ucpath` (read) | — | `emplId`, `expectedName`, `signatureDate` | `state="present"` + `proof` / `state="absent"` + `evidence` / `state="ambiguous"` + `matches`, `observedAt`, `queryDigest`, `evidence` / `state="unknown"` + `reason`, `observedAt` | 0 (re-read every run) | bound |
| `ucpath/read-contacts-with-other-phones` | Read Emergency Contacts and Other Phone Numbers | read | read | `ucpath` (read) | — | `emplId`, `expectedName` | `contacts` | 0 (re-read every run) | bound |
| `ucpath/read-emergency-contacts` | Read Emergency Contacts | read | read | `ucpath` (read) | — | `emplId`, `expectedName` | `contacts` | 0 (re-read every run) | bound |
| `ucpath/stage-emergency-contact` | Stage Emergency Contact | prepare | stage | `ucpath` (transaction) | — | `emplId`, `expectedName`, `contact`, `plan` | `contacts`, `stagedPageState` | — | bound |
| `ucpath/match-emergency-contact-plan` | Probe exact Emergency Contact plan | read | match | `ucpath` (read) | — | `emplId`, `expectedName`, `contact`, `plan` | `state="present"` + `proof` / `state="absent"` + `evidence` / `state="ambiguous"` + `matches`, `observedAt`, `queryDigest`, `evidence` / `state="unknown"` + `reason`, `observedAt` | 0 (re-read every run) | bound |
| `ucpath/verify-emergency-contact-plan` | Verify exact Emergency Contact effect | read | verify | `ucpath` (read) | — | `emplId`, `expectedName`, `contact`, `plan` | `state="present"` + `proof` / `state="absent"` + `evidence` / `state="ambiguous"` + `matches`, `observedAt`, `queryDigest`, `evidence` / `state="unknown"` + `reason`, `observedAt` | 0 (re-read every run) | bound |
| `ucpath/save-emergency-contact` | Save Emergency Contact | commit | save | `ucpath` (transaction) | — | `emplId`, `expectedName`, `contact`, `plan` | `proof` | — | bound |
| `ucpath/read-hire-receipt` | Read the current hire receipt | read | read | `ucpath` (read) | — | `query`, `transactionId` | `transactionId`, `approvalStatus`, `profileId`, `action`, `displayedName`, `emplId`, `effectiveDate`, `positionNumber`, `email`, `dob`, `detailVerified`, `kind`, `source` | 0 (re-read every run) | bound |
| `ucpath/read-hire-findings` | Read UCPath hire transactions | read | read | `ucpath` (read) | — | `employee`, `expectedName` | `state`, `rows`, `queryDigest`, `observedAt`, `source` | 0 (re-read every run) | bound |
| `ucpath/match-hire` | Check for an existing UCPath hire | read | match | `ucpath` (read) | — | `employee`, `expectedName`, `mode`, `emplId`, `reviewedTransactionIds`, `profileId`, `comments` | `state="present"` + `proof` / `state="absent"` + `evidence` / `state="ambiguous"` + `matches`, `observedAt`, `queryDigest`, `evidence` / `state="unknown"` + `reason`, `observedAt` | 0 (re-read every run) | bound |
| `ucpath/verify-hire` | Verify the filed UCPath hire | read | verify | `ucpath` (read) | — | `employee`, `expectedName`, `mode`, `emplId`, `reviewedTransactionIds`, `profileId`, `comments` | `state="present"` + `proof` / `state="absent"` + `evidence` / `state="ambiguous"` + `matches`, `observedAt`, `queryDigest`, `evidence` / `state="unknown"` + `reason`, `observedAt` | 0 (re-read every run) | bound |
| `ucpath/stage-hire` | Fill UCPath hire wizard | prepare | stage | `ucpath` (transaction) | — | `employee`, `expectedName`, `mode`, `emplId`, `reviewedTransactionIds`, `profileId`, `comments` | `stagedPageState`, `observedName`, `transactionIdDisplay`, `template`, `reason` | — | bound |
| `ucpath/create-hire` | Submit UCPath hire | commit | create | `ucpath` (transaction) | — | `employee`, `expectedName`, `mode`, `emplId`, `reviewedTransactionIds`, `profileId`, `comments` | `receipt` | — | bound |
| `ucpath/search-person-match` | Search for person | read | search | `ucpath` (read) | — | `lastName`, `firstName`, `dob`, `ssn` | `hits`, `confirmed`, `dropped` | 4h | bound |
| `ucpath/search-person-org` | Searching | read | search | `ucpath` (read) | — | `kind="by-eid"` + `emplId` / `kind="by-name"` + `name`, `keepNonHdh` | `results`, `selection` | 4h | bound |
| `ucpath/search-person-org-assignments` | Search employee assignments | read | search | `ucpath` (read) | — | `kind="by-eid"`, `emplId` | `results`, `selection` | 4h | bound |
| `ucpath/read-job-summary` | Job Summary | read | read | `ucpath` (read) | — | `emplId`, `asOf` | `pageStateId`, `emplId`, `displayedName`, `jobRows`, `rowCount`, `renderContext`, `observedAt` | 4h | bound |
| `ucpath/read-compensation-eligibility` | Verify compensation eligibility | read | read | `ucpath` (read) | — | `emplId` | `state`, `reason`, `jobCode`, `emplId`, `expectedName`, `emplRecord`, `positionNumber`, `stdt3StartDate`, `effectiveDate`, `throughDate` | 0 (re-read every run) | bound |
| `ucpath/match-compensation` | Probe compensation transaction | read | match | `ucpath` (read) | — | `emplId`, `expectedName`, `emplRecord`, `positionNumber`, `effectiveDate`, `oldRate`, `newRate`, `action`, `actionReason`, `comments` | `state`, `proof`, `evidence`, `reason`, `observedAt`, `matches`, `queryDigest` | 0 (re-read every run) | bound |
| `ucpath/stage-compensation` | Prepare compensation transaction | prepare | stage | `ucpath` (transaction) | — | `emplId`, `expectedName`, `emplRecord`, `positionNumber`, `effectiveDate`, `oldRate`, `newRate`, `action`, `actionReason`, `comments` | `staged`, `stagedPageState` | — | bound |
| `ucpath/submit-compensation` | Submit compensation transaction | commit | submit | `ucpath` (transaction) | — | `emplId`, `expectedName`, `emplRecord`, `positionNumber`, `effectiveDate`, `oldRate`, `newRate`, `action`, `actionReason`, `comments` | `receipt` | — | bound |
| `ucpath/verify-compensation` | Verify compensation receipt | read | verify | `ucpath` (read) | — | `emplId`, `expectedName`, `emplRecord`, `positionNumber`, `effectiveDate`, `oldRate`, `newRate`, `action`, `actionReason`, `comments` | `state`, `proof`, `evidence`, `reason`, `observedAt`, `matches`, `queryDigest` | 0 (re-read every run) | bound |
| `ucpath/read-paypath-position` | Read PayPath position data | read | read | `ucpath` (read) | — | `emplId` | `pageStateId`, `emplId`, `displayedName`, `position`, `observedAt` | 0 (re-read every run) | bound |
| `ucpath/read-sct-payroll` | Select payroll rows | read | read | `ucpath` (read) | — | `emplId`, `effectiveDate`, `positionNumber` | `request`, `fromDate`, `thruDate`, `emplRecord`, `mode`, `pagination`, `rows`, `observedAt` | 0 | bound |
| `ucpath/stage-sct-phase` | Check transfer before saving | prepare | stage | `ucpath` (transaction) | — | `expectedName`, `target` | `stagedPageState`, `phase`, `targetDigest` | — | bound |
| `ucpath/save-sct-draft` | Save transfer draft | commit | save | `ucpath` (transaction) | — | `expectedName`, `target` | `receipt` | — | bound |
| `ucpath/create-sct-redistribution` | Run redistribution | commit | create | `ucpath` (transaction) | — | `expectedName`, `target` | `receipt` | — | bound |
| `ucpath/save-sct-validation` | Validate and Save | commit | save | `ucpath` (transaction) | — | `expectedName`, `target` | `receipt` | — | bound |
| `ucpath/submit-sct` | Submit transfer | commit | submit | `ucpath` (transaction) | — | `expectedName`, `target` | `receipt` | — | bound |
| `ucpath/match-sct-phase` | Check for an existing transfer action | read | match | `ucpath` (read) | — | `expectedName`, `target` | `present`, `absent`, `ambiguous` or `unknown` | 0 | bound |
| `ucpath/verify-sct-phase` | Verify the saved transfer action | read | verify | `ucpath` (read) | — | `expectedName`, `target` | `present`, `absent`, `ambiguous` or `unknown` | 0 | bound |
| `ucpath/match-paypath-work-study` | Probe PayPath work-study transaction | read | match | `ucpath` (read) | — | `emplId`, `expectedName`, `positionNumber`, `effectiveDate`, `positionChangeReason`, `positionPool`, `comments` | `state="present"` + `proof` / `state="absent"` + `evidence` / `state="ambiguous"` + `matches`, `observedAt`, `queryDigest`, `evidence` / `state="unknown"` + `reason`, `observedAt` | 0 (re-read every run) | bound |
| `ucpath/stage-paypath-work-study` | Stage PayPath work-study transaction | prepare | stage | `ucpath` (transaction) | — | `emplId`, `expectedName`, `positionNumber`, `effectiveDate`, `positionChangeReason`, `positionPool`, `comments` | `staged`, `stagedPageState` | — | bound |
| `ucpath/submit-paypath-work-study` | Submit PayPath work-study transaction | commit | submit | `ucpath` (transaction) | — | `emplId`, `expectedName`, `positionNumber`, `effectiveDate`, `positionChangeReason`, `positionPool`, `comments` | `receipt` | — | bound |
| `ucpath/verify-paypath-work-study` | Verify filed PayPath work-study transaction | read | verify | `ucpath` (read) | — | `emplId`, `expectedName`, `positionNumber`, `effectiveDate`, `positionChangeReason`, `positionPool`, `comments` | `state="present"` + `proof` / `state="absent"` + `evidence` / `state="ambiguous"` + `matches`, `observedAt`, `queryDigest`, `evidence` / `state="unknown"` + `reason`, `observedAt` | 0 (re-read every run) | bound |
| `ucpath/read-work-study-assignment` | Check active employment and PayPath date | read | read | `ucpath` (read) | — | `emplId`, `emplRecord`, `originalDate`, `verifiedOn`, `expectedName`, `positionNumber`, `effectiveDate`, `positionChangeReason`, `positionPool`, `comments`, `preview` | `emplId`, `emplRecord`, `positionNumber`, `requestedDate`, `hireDate`, `expectedName`, `observedAt`, `correction`, `source` | 0 (re-read every run) | bound |
| `ucpath/match-paypath-work-study` | Probe PayPath work-study transaction | read | match | `ucpath` (read) | — | `emplId`, `emplRecord`, `originalDate`, `verifiedOn`, `expectedName`, `positionNumber`, `effectiveDate`, `positionChangeReason`, `positionPool`, `comments` | `state="present"` + `proof` / `state="absent"` + `evidence` / `state="ambiguous"` + `matches`, `observedAt`, `queryDigest`, `evidence` / `state="unknown"` + `reason`, `observedAt` | 0 (re-read every run) | bound |
| `ucpath/stage-paypath-work-study` | Stage PayPath work-study transaction | prepare | stage | `ucpath` (transaction) | — | `emplId`, `emplRecord`, `originalDate`, `verifiedOn`, `expectedName`, `positionNumber`, `effectiveDate`, `positionChangeReason`, `positionPool`, `comments` | `staged`, `stagedPageState` | — | bound |
| `ucpath/submit-paypath-work-study` | Submit PayPath work-study transaction | commit | submit | `ucpath` (transaction) | — | `emplId`, `emplRecord`, `originalDate`, `verifiedOn`, `expectedName`, `positionNumber`, `effectiveDate`, `positionChangeReason`, `positionPool`, `comments` | `receipt` | — | bound |
| `ucpath/verify-paypath-work-study` | Verify filed PayPath work-study transaction | read | verify | `ucpath` (read) | — | `emplId`, `emplRecord`, `originalDate`, `verifiedOn`, `expectedName`, `positionNumber`, `effectiveDate`, `positionChangeReason`, `positionPool`, `comments` | `state="present"` + `proof` / `state="absent"` + `evidence` / `state="ambiguous"` + `matches`, `observedAt`, `queryDigest`, `evidence` / `state="unknown"` + `reason`, `observedAt` | 0 (re-read every run) | bound |
| `ucpath/match-existing-termination` | Probe UCPath Termination | read | match | `ucpath` (read) | — | `emplId`, `expectedName`, `emplRecord`, `effectiveDate`, `template`, `reasonCode`, `lastDateWorked`, `initiatorComments` | `state="present"` + `proof` / `state="absent"` + `evidence` / `state="ambiguous"` + `matches`, `observedAt`, `queryDigest`, `evidence` / `state="unknown"` + `reason`, `observedAt` | 0 (re-read every run) | bound |
| `ucpath/stage-termination` | Stage UCPath Termination | prepare | stage | `ucpath` (transaction) | — | `emplId`, `expectedName`, `emplRecord`, `effectiveDate`, `template`, `reasonCode`, `lastDateWorked`, `initiatorComments` | `stagedPageState`, `emplId`, `observedName`, `observedEmplRecord`, `template`, `transactionDate`, `effectiveDate`, `resolvedReasonOption`, `observedReasonOptions`, `lastDateWorked`, `lastDateWorkedOverridden`, `transactionIdDisplay`, `observedAt` | — | bound |
| `ucpath/create-termination` | Submit UCPath Termination | commit | create | `ucpath` (transaction) | — | `emplId`, `expectedName`, `emplRecord`, `effectiveDate`, `template`, `reasonCode`, `lastDateWorked`, `initiatorComments` | `receipt` | — | bound |
| `ucpath/verify-termination` | Verify Filed UCPath Termination | read | verify | `ucpath` (read) | — | `emplId`, `expectedName`, `emplRecord`, `effectiveDate`, `template`, `reasonCode`, `lastDateWorked`, `initiatorComments`, `transactionId` | `state="present"` + `proof` / `state="absent"` + `evidence` / `state="ambiguous"` + `matches`, `observedAt`, `queryDigest`, `evidence` / `state="unknown"` + `reason`, `observedAt` | 0 (re-read every run) | bound |
| `ucpath/verify-termination-filing-present` | Verify Current UCPath Termination Filing | read | verify | `ucpath` (read) | — | `transactionNumber`, `approvalStatus`, `effectiveDate`, `emplId`, `displayedName`, `disposition`, `expectedEmplRecord` | `kind`, `transactionId`, `emplId`, `effectiveDate`, `approvalStatus`, `displayedName`, `observedAt`, `source`, `receiptDisposition`, `authority` | 0 (re-read every run) | bound |
| `ucpath/read-pending-termination-set` | Read Exact Pending UCPath Termination Set | read | read | `ucpath` (read) | — | `emplId`, `expectedName` | `kind`, `emplId`, `eligible`, `protected`, `observedAt`, `source` | 0 (re-read every run) | bound |
| `ucpath/read-transaction-findings` | Read UCPath Transaction Findings | read | read | `ucpath` (read) | — | `emplId`, `expectedName` | `state`, `emplId`, `rows`, `scannedRowCount`, `completeness`, `observedAt`, `source` | 0 (re-read every run) | bound |
| `ucpath/read-exact-transaction` | Read exact UCPath transaction | read | read | `ucpath` (read) | — | `emplId`, `transactionNumber` | `state="saved"` / `"not-saved"` / `"withdrawn"` / `"denied"` with `status`, `savedDate`, or `state="transaction-not-found"` | 0 (re-read every run) | bound |
| `ucpath/read-transaction-employee` | Read transaction employee | read | read | `ucpath` (read) | — | `transactionNumber` | `state`, `transactionNumber` and, when found, `ucpathName`, nullable `emplId`, `approvalStatus`, `effectiveDate` | 0 | bound |
| `ucpath/search-transactions` | Search SS Smart HR transactions | read | search | `ucpath` (read) | — | `source="smart-hr"`, `emplId`, optional `transactionNumber`, `status`, `action`, `from`, `through` | `state="matched"`, `"no-match"` or `"filtered-no-match"` with `rows`, `scannedRowCount`, `appliedFilters` and `excludedByFilter`, or `state="unknown"` with `reason` and `checkInUcpath`. All include `source`, `emplId` and `observedAt`. | 0 (re-read every run) | bound |
| `ucpath/match-pending-terminations` | Probe Pending UCPath Terminations | read | match | `ucpath` (read) | — | `emplId`, `expectedName`, `observedSet` | `state="present"` + `proof` / `state="absent"` + `evidence` / `state="ambiguous"` + `matches`, `observedAt`, `queryDigest`, `evidence` / `state="unknown"` + `reason`, `observedAt` | 0 (re-read every run) | bound |
| `ucpath/stage-pending-termination-sweep` | Select Pending UCPath Terminations | prepare | stage | `ucpath` (transaction) | — | `emplId`, `expectedName`, `observedSet` | `stagedPageState`, `emplId`, `observedName`, `selected`, `observedAt` | — | bound |
| `ucpath/delete-pending-terminations` | Clear Pending UCPath Terminations | commit | delete | `ucpath` (transaction) | — | `emplId`, `expectedName`, `observedSet` | `cleared` | — | bound |
| `ucpath/verify-pending-terminations-cleared` | Verify Pending UCPath Terminations Cleared | read | verify | `ucpath` (read) | — | `emplId`, `expectedName`, `observedSet` | `state="present"` + `proof` / `state="absent"` + `evidence` / `state="ambiguous"` + `matches`, `observedAt`, `queryDigest`, `evidence` / `state="unknown"` + `reason`, `observedAt` | 0 (re-read every run) | bound |

Check in UCPath reports Approved, Pending, and Manually Processed as **Saved**. It reports Error and
Pushed Back as **Not saved** and shows the original status and Requested date. Denied and Withdrawn
have their own outcomes.

Search Smart HR Transactions uses workflow ID `ucpath-transaction-lookup`. The Run dialog and
Assistant `start_session` both accept an employee ID, optionally followed by an exact T-number and
pipe-delimited filters. For example, an employee ID, then `T1234567 | status=Pending | action=TER | from=2026-07-01`.
Each filter is optional. `from` and `through` are inclusive start-date bounds in ISO date format.
`action` treats every label accepted by `isUcpathTerminationAction` as the same termination.
Any other action filter matches the entire action label without regard to case. When that other
action filter matches no row while other rows exist, the result is `unknown` with reason
`action-label-unmatched`.

For worksheet workflows, bind `UcpathSearchTransactions` to the typed fields listed above. Typed
workflow submissions use those same fields. A matched row contains `transactionId`,
`approvalStatus`, `action`, `startDate` and `submittedAt` as displayed by Smart HR. Matched,
`no-match` and `filtered-no-match` results also return `scannedRowCount`, the applied filter names
and the rows each filter excluded. Each filter counts every scanned row that it excludes. One row
can be counted under more than one filter, so the counts are not added. A start date that is not a
real calendar date counts as excluded by `from` and `through` when those filters apply. If that row
still matches the other filters, the result is `unknown` with reason `invalid-start-date`. Use
`no-match` only when a complete unfiltered search is empty.
Use `filtered-no-match` when a filter was set and no row remained. Treat `unknown` as unresolved. An unsupported approval
status is `unknown` with reason `unsupported-status`. When an exact T-number was asked for,
`checkInUcpath` is true. The lookup result covers status and dates for Smart HR. The Assistant’s
`read_run` returns the lookup state, scanned count, applied filter names, exclusion counts and a
redacted view of matching rows with approval status, date fields and transaction suffixes. It does
not return action text or an exact transaction number.

### `crm`

**Kind:** browser store · **Browser system:** `crm` · **Driver declaration:** `semantic-ready` · **Tasks:** 9 (9 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `crm/read-oath-witness` | Check CRM Oath Signature history | read | read | `crm` (read) | — | `emplId`, `expectedName` | `state="no-record"` + `emplId` / `state="not-signed"` + `emplId`, `displayedName`, `employmentDate` / `state="signed"` + `emplId`, `displayedName`, `employmentDate`, `signatureDate`, `signatureTime`, `recordId` | 0 (re-read every run) | bound |
| `crm/search-document-records` | Find latest CRM document records | read | search | `crm` (read) | — | `subjects` | `records`, `problems` | 0 (re-read every run) | bound |
| `crm/read-idocs` | Download verified CRM PDFs | read | read | `crm` (read) | `content-addressed` | `records`, `docIndices` | `people`, `empty` | 0 (re-read every run) | bound |
| `crm/read-hire-data` | Read CRM hire data | read | read | `crm` (read) | — | `email` | `recordId`, `recordUrl`, `requestedEmail`, `personalEmail`, `workEmail`, `recordFirstName`, `recordLastName`, `department`, `recruitmentNumber`, `fields` | 0 (re-read every run) | bound |
| `crm/read-onboarding-results` | Read unresolved CRM results | read | read | `crm` (read) | — | `query`, `records` | `records` | 1h | bound |
| `crm/search-onboarding-records` | Cross-check identity | read | search | `crm` (read) | — | `name`, `eid` | `state="checked"` + `records` / `state="check-failed"` + `code`, `reason` | 1h | bound |
| `crm/verify-onboarding-record` | Verify selected CRM record | read | verify | `crm` (read) | — | `recordId`, `recordUrl`, `emplId`, `name`, `department`, `firstDayOfService`, `dateSigned` | `state="checked"` + `records` / `state="check-failed"` + `code`, `reason` | 1h | bound |
| `crm/read-onboarding-record` | Cross Verification | read | read | `crm` (read) | — | `eid`, `name` | `state="found"` + `record` / `state="absent"` + `queriedEid`, `reason` | 1h | bound |
| `crm/read-onboarding-dates` | CRM Dates | read | read | `crm` (read) | — | `eid`, `name` | `state="read"` + `emplId`, `employmentDate`, `oathDate`, `reason` / `state="no-confident-record"` + `emplId`, `employmentDate`, `oathDate`, `reason` / `state="check-failed"` + `emplId`, `employmentDate`, `oathDate`, `reason`, `code` | 1h | bound |

### `onbase`

**Kind:** browser store · **Browser system:** `onbase` · **Driver declaration:** `semantic-ready` · **Tasks:** 6 (4 read · 1 prepare · 1 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `onbase/read-documents` | Look up Emergency Contact documents | read | read | `onbase` (read) | — | `emplId`, `pageSha256` | `state`, `comparisonMode`, `matches`, `reason` | 0 (re-read every run) | bound |
| `onbase/read-source-page` | Read this person's PDF page | read | read | `onbase` (read) | `content-addressed` | `ucpathId`, `document`, `sourcePage`, `fallback` | `ucpathId`, `document`, `sourcePage`, `fallback`, `pageSha256` | 0 (re-read every run) | bound |
| `onbase/stage-import` | Prepare Emergency Contact import | prepare | stage | `onbase` (transaction) | — | `ucpathId`, `document`, `sourcePage`, `fallback`, `pageSha256` | `stagedPageState`, `observedEid`, `pageSha256`, `keywords` | — | bound |
| `onbase/upload-import` | Import Emergency Contact once | commit | upload | `onbase` (transaction) | — | `ucpathId`, `document`, `sourcePage`, `fallback`, `pageSha256` | `savedDocument` | — | bound |
| `onbase/match-import` | Find the exact saved PDF | read | match | `onbase` (read) | — | `ucpathId`, `document`, `sourcePage`, `fallback`, `pageSha256` | `state="present"` + `proof` / `state="absent"` + `evidence` / `state="ambiguous"` + `matches`, `observedAt`, `queryDigest`, `evidence` / `state="unknown"` + `reason`, `observedAt` | 0 (re-read every run) | bound |
| `onbase/verify-import` | Verify the imported PDF exists | read | verify | `onbase` (read) | — | `ucpathId`, `document`, `sourcePage`, `fallback`, `pageSha256` | `state="present"` + `proof` / `state="absent"` + `evidence` / `state="ambiguous"` + `matches`, `observedAt`, `queryDigest`, `evidence` / `state="unknown"` + `reason`, `observedAt` | 0 (re-read every run) | bound |

### `kuali`

**Kind:** browser store · **Browser system:** `kuali` · **Driver declaration:** `semantic-ready` · **Tasks:** 6 (4 read · 1 prepare · 1 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `kuali/search-separation-action` | Search Kuali Action List | read | search | `kuali` (read) | — | `documentNumber` | `pageStateId`, `documentNumber`, `actionId`, `actionHref`, `matchedLinkCount`, `observedAt` | ∞ | bound |
| `kuali/read-separation-document` | Read Kuali Separation Document | read | read | `kuali` (read) | — | `actionId`, `documentNumber` | `pageStateId`, `actionId`, `documentNumber`, `formType`, `employee`, `separation`, `timekeeper`, `finalTransactions`, `options`, `observedAt` | ∞ | bound |
| `kuali/match-separation-finalization` | Probe Kuali Separation Finalization | read | match | `kuali` (read) | — | `protectedBindings`, `actionId`, `documentNumber`, `emplId`, `variables` | `state="present"` + `proof` / `state="absent"` + `evidence` / `state="ambiguous"` + `matches`, `observedAt`, `queryDigest`, `evidence` / `state="unknown"` + `reason`, `observedAt` | 0 (re-read every run) | bound |
| `kuali/stage-separation-finalization` | Stage Kuali Separation Finalization | prepare | stage | `kuali` (transaction) | — | `protectedBindings`, `actionId`, `documentNumber`, `emplId`, `variables` | `stagedPageState`, `actionId`, `documentNumber`, `observedEid`, `previousFields`, `stagedFields`, `observedDepartmentOptions`, `observedAt` | — | bound |
| `kuali/save-separation-finalization` | Save Kuali Separation Finalization | commit | save | `kuali` (transaction) | — | `protectedBindings`, `actionId`, `documentNumber`, `emplId`, `variables` | `savedState` | — | bound |
| `kuali/verify-separation-finalization` | Verify Saved Kuali Separation Finalization | read | verify | `kuali` (read) | — | `protectedBindings`, `actionId`, `documentNumber`, `emplId`, `variables` | `state="present"` + `proof` / `state="absent"` + `evidence` / `state="ambiguous"` + `matches`, `observedAt`, `queryDigest`, `evidence` / `state="unknown"` + `reason`, `observedAt` | 0 (re-read every run) | bound |

### `servicenow`

**Kind:** browser store · **Browser system:** `servicenow` · **Driver declaration:** `semantic-ready` · **Tasks:** 4 (2 read · 1 prepare · 1 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `servicenow/read-attachment` | Check the reviewed PDF | read | read | `servicenow` (read) | — | `document`, `fileName`, `preview` | `document`, `fileName` | 0 (re-read every run) | bound |
| `servicenow/match-inquiry` | Check for the recorded inquiry | read | match | `servicenow` (read) | — | `document`, `fileName` | `state`, `proof`, `evidence`, `reason`, `matches`, `observedAt`, `queryDigest` | 0 (re-read every run) | bound |
| `servicenow/stage-inquiry` | Prepare the HR inquiry | prepare | stage | `servicenow` (transaction) | — | `document`, `fileName` | `document`, `fileName`, `stagedPageState` | — | bound |
| `servicenow/submit-inquiry` | Submit the HR inquiry | commit | submit | `servicenow` (transaction) | — | `document`, `fileName` | `ticketNumber`, `attachment` | — | bound |

Live Oath Upload starts are refused until the driver can read a filed ticket and its PDF back.

### `i9`

**Kind:** browser store · **Browser system:** `i9` · **Driver declaration:** `semantic-ready` · **Tasks:** 9 (5 read · 2 prepare · 2 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `i9/match-profile` | Check for existing I-9 profile | read | match | `i9` (read) | — | `firstName`, `lastName`, `middleName`, `ssn`, `dob`, `email`, `departmentNumber`, `expectedName` | `state="present"` + `proof` / `state="absent"` + `evidence` / `state="ambiguous"` + `matches`, `observedAt`, `queryDigest`, `evidence` / `state="unknown"` + `reason`, `observedAt` | 0 (re-read every run) | bound |
| `i9/verify-profile` | Verify saved I-9 profile | read | verify | `i9` (read) | — | `firstName`, `lastName`, `middleName`, `ssn`, `dob`, `email`, `departmentNumber`, `expectedName` | `state="present"` + `proof` / `state="absent"` + `evidence` / `state="ambiguous"` + `matches`, `observedAt`, `queryDigest`, `evidence` / `state="unknown"` + `reason`, `observedAt` | 0 (re-read every run) | bound |
| `i9/stage-profile` | Fill I-9 profile | prepare | stage | `i9` (transaction) | — | `firstName`, `lastName`, `middleName`, `ssn`, `dob`, `email`, `departmentNumber`, `expectedName` | `stagedPageState`, `observedName` | — | bound |
| `i9/create-profile` | Save I-9 profile | commit | create | `i9` (transaction) | — | `firstName`, `lastName`, `middleName`, `ssn`, `dob`, `email`, `departmentNumber`, `expectedName` | `receipt` | — | bound |
| `i9/match-remote-record` | Check for existing I-9 record | read | match | `i9` (read) | — | `firstName`, `lastName`, `middleName`, `ssn`, `dob`, `email`, `departmentNumber`, `expectedName`, `profileId`, `startDate` | `state="present"` + `proof` / `state="absent"` + `evidence` / `state="ambiguous"` + `matches`, `observedAt`, `queryDigest`, `evidence` / `state="unknown"` + `reason`, `observedAt` | 0 (re-read every run) | bound |
| `i9/verify-remote-record` | Verify saved I-9 record | read | verify | `i9` (read) | — | `firstName`, `lastName`, `middleName`, `ssn`, `dob`, `email`, `departmentNumber`, `expectedName`, `profileId`, `startDate` | `state="present"` + `proof` / `state="absent"` + `evidence` / `state="ambiguous"` + `matches`, `observedAt`, `queryDigest`, `evidence` / `state="unknown"` + `reason`, `observedAt` | 0 (re-read every run) | bound |
| `i9/stage-remote-record` | Fill remote I-9 record | prepare | stage | `i9` (transaction) | — | `firstName`, `lastName`, `middleName`, `ssn`, `dob`, `email`, `departmentNumber`, `expectedName`, `profileId`, `startDate` | `stagedPageState`, `observedName` | — | bound |
| `i9/create-remote-record` | Create remote I-9 record | commit | create | `i9` (transaction) | — | `firstName`, `lastName`, `middleName`, `ssn`, `dob`, `email`, `departmentNumber`, `expectedName`, `profileId`, `startDate` | `receipt` | — | bound |
| `i9/read-section2-signer` | Read Section 2 signer | read | read | `i9` (read) | — | `lastName`, `firstName`, `ssn` | `i9Status="signed"` + `signerName`, `profileId`, `i9Id` / `i9Status="unsigned"` + `signerName`, `profileId`, `i9Id` / `i9Status="historical"` + `signerName`, `profileId`, `i9Id` / `i9Status="not-found"` + `signerName` / `i9Status="unable-to-access"` + `signerName` | 1h | bound |

### `new-kronos`

**Kind:** browser store · **Browser system:** `new-kronos` · **Driver declaration:** `semantic-ready` · **Tasks:** 9 (7 read · 1 prepare · 1 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `new-kronos/search-employee` | Search New Kronos For Employee | read | search | `new-kronos` (read) | — | `emplId`, `searchTimeoutMs` | `query`, `totalCount`, `candidates`, `matched`, `selectedCount`, `panelContext` | ∞ | bound |
| `new-kronos/read-compensation-work-history` | Verify worked hours and current-month clock-in | read | read | `new-kronos` (read) | — | `emplId`, `expectedName`, `rangeStart`, `rangeEnd` | `emplId`, `expectedName`, `rangeStart`, `rangeEnd`, `lastDateWorked`, `lastClockInDate`, `complete`, `observedAt` | 0 (re-read every run) | bound |
| `new-kronos/read-separation-timecard` | Read New Kronos Separation Timecard | read | read | `new-kronos` (read) | — | `emplId`, `rangeStart`, `rangeEnd` | `subject`, `range`, `grid` | ∞ | bound |
| `new-kronos/read-work-study-clock-in` | Verify a current-month In punch | read | read | `new-kronos` (read) | — | `assignment`, `approval` | `rangeStart`, `rangeEnd`, `punchDate` | 0 (re-read every run) | bound |
| `new-kronos/read-pay-rule-history` | Check the original pay rule history | read | read | `new-kronos` (read) | — | `emplId`, `currentPayRule`, `newPayRule`, `effectiveDate` | `historyDigest`, `existing` | 0 | bound |
| `new-kronos/match-pay-rule` | Check for an existing pay rule | read | match | `new-kronos` (read) | — | `emplId`, `currentPayRule`, `newPayRule`, `effectiveDate`, `historyDigest` | `state`, `proof`, `evidence`, `observedAt`, `queryDigest`, `matches`, `reason` | 0 | bound |
| `new-kronos/stage-pay-rule` | Stage the new pay rule | prepare | stage | `new-kronos` (transaction) | — | `emplId`, `currentPayRule`, `newPayRule`, `effectiveDate`, `historyDigest` | `staged`, `stagedPageState` | — | bound |
| `new-kronos/save-pay-rule` | Save the new pay rule | commit | save | `new-kronos` (transaction) | — | `emplId`, `currentPayRule`, `newPayRule`, `effectiveDate`, `historyDigest` | `receipt` | — | bound |
| `new-kronos/verify-pay-rule` | Verify the saved pay rule | read | verify | `new-kronos` (read) | — | `emplId`, `currentPayRule`, `newPayRule`, `effectiveDate`, `historyDigest` | `state`, `proof`, `evidence`, `observedAt`, `queryDigest`, `matches`, `reason` | 0 | bound |

### `old-kronos`

**Kind:** browser store · **Browser system:** `old-kronos` · **Driver declaration:** `unwired` · **Tasks:** 0 (0 read · 0 prepare · 0 commit)

_No tasks registered._

### `sharepoint`

**Kind:** browser store · **Browser system:** `sharepoint` · **Driver declaration:** `unwired` · **Tasks:** 0 (0 read · 0 prepare · 0 commit)

_No tasks registered._

### `extraction`

**Kind:** service store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 2 (2 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `extraction/extract-spreadsheet` | Parsing spreadsheet | read | extract | — (sessionless) | `content-addressed` | `artifact`, `sheet`, `headerRowIndex` | `sheets`, `sheet`, `headerRowIndex`, `headerCandidates`, `columns`, `rows`, `skippedRows` | ∞ | bound |
| `extraction/extract-pdf-pages` | Splitting document pages | read | extract | — (sessionless) | `content-addressed` | `document`, `fromPage`, `toPage` | `pageCount`, `pages` | ∞ | bound |

### `normalization`

**Kind:** service store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 1 (1 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `normalization/read-contact-advice` | Normalizing contact | read | read | — (sessionless) | `geocode.census`, `geocode.nominatim` | `contact`, `geocode`, `readAt` | `normalized`, `relationshipCanonical`, `changes`, `disposition` | 24h | bound |

### `ocr`

**Kind:** service store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 4 (4 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `ocr/extract-form-page` | Reading form page | read | extract | — (sessionless) | `ocr.extract`, `content-addressed` | `formType`, `page`, `sourcePage` | `formType`, `source`, `readAt`, `sourceSha256`, `sourcePage`, `pageKind`, `record`, `pageFingerprint` | 4h | bound |
| `ocr/read-approved-snapshot` | Read approved OCR snapshot | read | read | — (sessionless) | `ocr.approved-snapshot` | `snapshotId`, `sourceRunId`, `revision`, `digest` | `snapshot` | ∞ | bound |
| `ocr/read-approved-record` | Verify approved OCR member | read | read | — (sessionless) | `ocr.approved-snapshot` | `approval`, `record` | `record` | 0 (re-read every run) | bound |
| `ocr/read-approved-records` | Read approved OCR selections | read | read | — (sessionless) | `ocr.review` | `delegationNodeId`, `outcomes` | `state="ready"` + `sources` / `state="refused"` + `code` | ∞ | bound |

### `roster`

**Kind:** service store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 1 (1 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `roster/match-spreadsheet` | Matching against roster | read | match | — (sessionless) | `content-addressed` | `subjects`, `rosterFileRef`, `sheet`, `mapping`, `readAt` | `matches` | 24h | bound |

### `workbooks`

**Kind:** service store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 4 (4 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `workbooks/read-result` | Save workflow workbook | read | read | — (sessionless) | `workbooks.library` | [`name`, `table`] / [`kind`, `writeId`, `typeId`, `referenceDigest`, `key`, `values`] | `state="saved"` + `operationId`, `libraryId`, `version` / `state="recorded"` + `operationId`, `libraryId`, `version`, `receiptState` / `state="batch-recorded"` + `rows` / `state="refused"` + `code`, `message` | ∞ | bound |
| `workbooks/read-reference` | Read retained workbook reference | read | read | — (sessionless) | `workbooks.library` | `typeId`, `keys` | `state`, `referenceDigest`, `reference`, `sources` | ∞ | bound |
| `workbooks/read-worksheet-row-choice` | Retain the worksheet row decision | read | read | — (sessionless) | — | `choice` | `choice` | ∞ | bound |
| `workbooks/read-reference-fields` | Compare reference fields | read | read | — (sessionless) | `workbooks.library` | `keyField`, `read`, `sheets`, `fields`, `approved`, `last`, `reviewMissing` | `captured`, `matches`, `mismatches`, `missingKey`, `missingRows`, `review` | ∞ | bound |

### `workflow:crm-doc-download`

**Kind:** workflow mini-store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 2 (2 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `workflow:crm-doc-download/read-document-rows` | Resolve worksheet rows | read | read | — (sessionless) | — | `sourceRows`, `records`, `sources` | `referenceDigest`, `sourceDigests`, `state`, `people` | ∞ | bound |
| `workflow:crm-doc-download/read-worksheet-archives` | Package worksheet archives | read | read | — (sessionless) | `content-addressed` | `people` | `collection`, `worksheets`, `worksheetCount`, `personCount`, `documentCount` | ∞ | bound |

### `workflow:emergency-contact`

**Kind:** workflow mini-store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 1 (1 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `workflow:emergency-contact/read-result` | Account for approved contact members | read | read | — (sessionless) | — | `approval`, `members` | `approval`, `members` | 0 (re-read every run) | bound |

### `workflow:emergency-contact-member`

**Kind:** workflow mini-store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 2 (2 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `workflow:emergency-contact-member/read-approved-contact` | Map approved contact fields | read | read | — (sessionless) | — | `approval`, `record`, `document`, `sourcePage`, `onbaseFiling` | `emplId`, `expectedName`, `contact` | 0 (re-read every run) | bound |
| `workflow:emergency-contact-member/read-contact-plan` | Plan ordered primary contact changes | read | read | — (sessionless) | — | `contact`, `contacts` | `target`, `changes`, `demotionLine`, `contactLine` | 0 (re-read every run) | bound |

### `workflow:i9-check`

**Kind:** workflow mini-store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 3 (3 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `workflow:i9-check/read-match-outcome` | Resolve identifier match | read | read | — (sessionless) | — | `match` | `identity`, `shouldLookup` | ∞ | bound |
| `workflow:i9-check/read-employment-candidates` | Read employment candidates | read | read | — (sessionless) | — | `search` | `candidates` | ∞ | bound |
| `workflow:i9-check/read-retention-row` | Match roster and derive retention | read | read | — (sessionless) | — | `input`, `initial`, `candidates` | `identity`, `row` | ∞ | bound |

### `workflow:i9-check-start`

**Kind:** workflow mini-store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 5 (5 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `workflow:i9-check-start/read-people` | Group approved I-9 sections by person | read | read | — (sessionless) | — | `request`, `selection` | `people` | ∞ | bound |
| `workflow:i9-check-start/read-reference-conflicts` | Check for conflicting worksheet rows | read | read | — (sessionless) | — | `state`, `referenceDigest`, `reference`, `sources` | `needsChoice` | ∞ | bound |
| `workflow:i9-check-start/read-requests` | Bind the selected roster rows | read | read | — (sessionless) | — | `request`, `people`, `reference`, `choice` | `people`, `children`, `reference`, `referenceSources` | ∞ | bound |
| `workflow:i9-check-start/read-rows` | Collect one retention row per person | read | read | — (sessionless) | — | `batchKey`, `prepared`, `outcomes` | `batchKey`, `personCount`, `tracker`, `reference`, `referenceSources`, `people` | ∞ | bound |
| `workflow:i9-check-start/read-publication` | Verify the results workbook and fill the tracker | read | read | — (sessionless) | — | `rows`, `workbook` | `batchKey`, `personCount`, `tracker`, `reference`, `referenceSources`, `people`, `workbook` | ∞ | bound |

### `workflow:i9-lookup`

**Kind:** workflow mini-store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 1 (1 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `workflow:i9-lookup/read-result` | Retain I-9 signer result | read | read | — (sessionless) | — | `signer` | `i9Status="signed"` + `signerName`, `profileId`, `i9Id` / `i9Status="unsigned"` + `signerName`, `profileId`, `i9Id` / `i9Status="historical"` + `signerName`, `profileId`, `i9Id` / `i9Status="not-found"` + `signerName` / `i9Status="unable-to-access"` + `signerName` | ∞ | bound |

### `workflow:kronos-pay-rule`

**Kind:** workflow mini-store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 2 (2 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `workflow:kronos-pay-rule/read-election` | Determine the overtime election | read | read | — (sessionless) | — | `emplId`, `sources` | `state`, `emplId`, `name`, `unionCode`, `currentPayRule`, `reason`, `target` | ∞ | bound |
| `workflow:kronos-pay-rule/read-no-change` | Record why no update is needed | read | read | — (sessionless) | — | `state`, `emplId`, `name`, `unionCode`, `currentPayRule`, `reason` | `state`, `plan` | ∞ | bound |

### `workflow:ocr`

**Kind:** workflow mini-store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 3 (3 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `workflow:ocr/read-source-pages` | Bind original pages | read | read | — (sessionless) | — | `request`, `rendered` | `manifest` (document, page count, fingerprint) | ∞ | bound |
| `workflow:ocr/read-review-seed` | Build source-bound review | read | read | — (sessionless) | — | `sourceRunId`, `roster`, `manifest`, `readingId`, `formType`, `extractWithOcr`, `outcomes` | `sourceRunId`, `accounting`, `roster`, `formType`, `pages`, `grouping`, `records` | ∞ | bound |
| `workflow:ocr/read-result` | Retain identity outcomes | read | read | — (sessionless) | — | `review`, `outcomes` | `review`, `identities` | ∞ | bound |

### `workflow:ocr-page`

**Kind:** workflow mini-store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 2 (2 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `workflow:ocr-page/read-page-reading` | Retain page reading | read | read | — (sessionless) | — | `request`, `extraction` | `input`, `extractionId`, `extraction` | ∞ | bound |
| `workflow:ocr-page/read-manual-reading` | Read operator assertion | read | read | — (sessionless) | — | `page`, `reading` | `input`, `extractionId`, `extraction` | ∞ | bound |

### `workflow:oath-upload`

**Kind:** workflow mini-store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 1 (1 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `workflow:oath-upload/read-signers` | Verify every approved signer | read | read | — (sessionless) | — | `snapshot`, `approval`, `target`, `members`, `preview` | `document`, `fileName` | 0 (re-read every run) | bound |

### `workflow:oath-signature`

**Kind:** workflow mini-store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 3 (3 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `workflow:oath-signature/read-signature-plan` | Plan verified Oath Signature date | read | read | — (sessionless) | — | `signer`, `witness` | `state="ready"` + `target` / `state="skipped"` + `emplId`, `reason` | 0 (re-read every run) | bound |
| `workflow:oath-signature/read-employment` | Confirm signer employment | read | read | — (sessionless) | — | `target`, `employment` | `emplId`, `expectedName`, `signatureDate` | 0 (re-read every run) | bound |
| `workflow:oath-signature/read-skipped-signature` | Record skipped Oath Signature signer | read | read | — (sessionless) | — | `emplId`, `reason` | `emplId`, `reason`, `disposition` | 0 (re-read every run) | bound |

### `workflow:onbase`

**Kind:** workflow mini-store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 0 (0 read · 0 prepare · 0 commit)

_No tasks registered._

### `workflow:onbase-lookup`

**Kind:** workflow mini-store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 0 (0 read · 0 prepare · 0 commit)

_No tasks registered._

### `workflow:onbase-import`

**Kind:** workflow mini-store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 1 (1 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `workflow:onbase-import/read-result` | Account for approved OnBase pages | read | read | — (sessionless) | — | `approval`, `members`, `approvedCount` | `approval`, `members` | 0 (re-read every run) | bound |

### `workflow:onboarding`

**Kind:** workflow mini-store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 5 (5 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `workflow:onboarding/read-write-plan` | Verify the reviewed hire path | read | read | — (sessionless) | — | `mode`, `plan`, `subject`, `match`, `lookup`, `findings`, `approval` | `roster`, `hire`, `subject`, `i9`, `comments` | 0 (re-read every run) | bound |
| `workflow:onboarding/read-hire-plan` | Validate hire data | read | read | — (sessionless) | — | `crm`, `roster`, `postalCodeOverride`, `configuredJobEndDate` | `recordId`, `roster`, `employee`, `postalCodeOverride`, `jobEndDateSource`, `ssnState` | ∞ | bound |
| `workflow:onboarding/match-hire-subject` | Check UCPath duplicate identity | read | match | — (sessionless) | — | `mode`, `firstName`, `lastName`, `ssnSearched`, `match` | `state="new-hire"` + `candidateEids` / `state="existing-person"` + `person`, `matchedBy` / `state="review-required"` + `candidates` | ∞ | bound |
| `workflow:onboarding/read-other-hires` | Find other hire transactions | read | read | — (sessionless) | — | `employee`, `match`, `subject`, `findings` | `review`, `transactions` | 0 (re-read every run) | bound |
| `workflow:onboarding/read-i9-lookup` | Retain delegated I-9 lookup | read | read | — (sessionless) | — | `subject`, `expectedItemId`, `outcomes` | `state="not-required"` + `subjectState` / `state="checked"` + `childRunId`, `result` | ∞ | bound |
| `workflow:onboarding/read-i9-profile-plan` | Plan I-9 profile creation | read | read | — (sessionless) | — | `plan`, `lookup` | `state="not-required"` + `subjectState` / `state="existing-profile"` + `profileId`, `i9Status` / `state="review-required"` + `reason` / `state="creation-required"` + `request` | ∞ | bound |

### `workflow:person-lookup`

**Kind:** workflow mini-store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 2 (2 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `workflow:person-lookup/read-resolved-identity` | Identity cross-check | read | read | — (sessionless) | — | `input`, `person`, `match`, `crm` | `shouldCheckCrm`, `ucpathFound`, `crmErrorCode`, `state`, `crmIdentity`, `unselectedCrmRecords`, `selected`, `crmRecord`, `candidateEids`, `recoveryEid`, `crmState`, `method` | ∞ | bound |
| `workflow:person-lookup/read-active-status` | Read employment status | read | read | — (sessionless) | — | `input`, `identity`, `verifiedCrm`, `recovered`, `match` | `ucpathSelection`, `datesEid`, `state`, `reason`, `code`, `hdh`, `candidateEids`, `details` | ∞ | bound |

### `workflow:salary-cost-transfer`

`workflow:salary-cost-transfer/read-selection` compares the request, Job Summary and complete
payroll selection before the [first Save](write-safety.md#current-write-keys).

### `workflow:separations`

**Kind:** workflow mini-store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 9 (9 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `workflow:separations/match-termination-type` | Match Termination Type | read | match | — (sessionless) | — | `terminationType`, `observedOptions`, `documentNumber` | `terminationType`, `classification`, `template`, `reasonCode`, `observedOptionCount` | ∞ | bound |
| `workflow:separations/match-identity` | Identity Comparison | read | match | — (sessionless) | — | `protectedBindings`, `documentNumber`, `documentName`, `documentEid`, `emplId`, `emplIdSource`, `jobSummary`, `nameSelection`, `searchedEmployeeId`, `plan` | `packet`, `approvalRequired`, `evidenceDigest` | ∞ | bound |
| `workflow:separations/verify-identity-approval` | Identity Approval | read | verify | — (sessionless) | — | `packet`, `evidenceDigest`, `approval` | `documentNumber`, `approved`, `jobs` | ∞ | bound |
| `workflow:separations/match-department-option` | Match Department Option | read | match | — (sessionless) | — | `deptId`, `department`, `observedOptions`, `documentNumber` | `option`, `departmentCode`, `optionDescription`, `ucpathDepartment`, `observedOptionCount` | ∞ | bound |
| `workflow:separations/read-separation-plan` | Separation Plan | read | read | — (sessionless) | — | `documentNumber`, `employeeName`, `lastDayWorked`, `separationDate`, `observedAt` | `documentNumber`, `employeeName`, `kualiLastDayWorked`, `kualiSeparationDate`, `asOfDate`, `timecardWindow` | ∞ | bound |
| `workflow:separations/match-separation-subject` | Separation Subject | read | match | — (sessionless) | — | `operatorEmployeeId`, `documentNumber`, `documentEid`, `searchSelection` | `emplId`, `emplIdSource`, `searchedEmployeeId`, `candidateCount` | ∞ | bound |
| `workflow:separations/match-active-employment` | Select Employment | read | match | — (sessionless) | — | `documentNumber`, `jobSummary`, `request` | `rowIndex`, `emplRecord`, `hrStatus`, `businessUnit`, `deptId`, `department`, `payrollTitleCode`, `payrollTitle`, `effectiveDate`, `rowCount` | ∞ | bound |
| `workflow:separations/read-separation-dates` | Reconcile Separation Dates | read | read | — (sessionless) | — | `plan`, `timekeeperInitials`, `lastPunchDate`, `sickDates`, `holidayDates`, `unclassifiedPayCodes`, `observedWindow` | `lastDayWorked`, `separationDate`, `terminationEffectiveDate`, `kualiLastDayWorked`, `kualiSeparationDate`, `lastDayWorkedChanged`, `separationDateChanged`, `latestSickDate`, `firstHolidayDate`, `latestHolidayDate`, `separationDeterminingLeave`, `unclassifiedPayCodes`, `terminationComments`, `dateChangeComments`, `source` | ∞ | bound |
| `workflow:separations/verify-termination-receipt` | Verify Termination Receipt | read | verify | — (sessionless) | — | `proof`, `disposition`, `approvedEmplId`, `expectedEffectiveDate` | `transactionNumber`, `approvalStatus`, `effectiveDate`, `emplId`, `displayedName`, `disposition` | ∞ | bound |

### `workflow:comp-update`

**Kind:** workflow mini-store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 2 (2 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `workflow:comp-update/read-transaction-plan` | Plan compensation transaction | read | read | — (sessionless) | — | `eligibility`, `history` | `state`, `target`, `reason`, `effectiveDate`, `throughDate`, `lastDateWorked`, `lastClockInDate` | 0 (re-read every run) | bound |
| `workflow:comp-update/read-outcome` | Confirm compensation outcome | read | read | — (sessionless) | — | `state`, `target`, `receipt`, `reason`, `effectiveDate`, `throughDate`, `lastDateWorked`, `lastClockInDate` | `state`, `target`, `receipt`, `reason`, `effectiveDate`, `throughDate`, `lastDateWorked`, `lastClockInDate` | 0 (re-read every run) | bound |

### `workflow:work-study`

**Kind:** workflow mini-store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 1 (1 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `workflow:work-study/read-transaction-plan` | Plan work-study transaction | read | read | — (sessionless) | — | `input`, `read` | `emplId`, `name`, `effectiveDate`, `positionChangeReason`, `positionPool`, `comments`, `current` | ∞ | bound |

### `workflow:ucpath-check`

**Kind:** workflow mini-store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 1 (1 read · 0 prepare · 0 commit)

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `workflow:ucpath-check/read-job-row` | Read current job row | read | read | — (sessionless) | — | `emplId`, `search` | `state="found"` + `jobStatus`, `terminationDate` / `state="not-found"` / `state="multiple-matches"` | ∞ | bound |

### `workflow:ucpath-transaction-lookup`

**Kind:** workflow mini-store · **Browser system:** none (sessionless) · **Driver declaration:** none · **Tasks:** 0

The workflow binds the UCPath browser store’s `ucpath/search-transactions` read in
`tasks/search-transactions.ts`. The `steps/search/step.ts` module owns wiring and result projection.

### `workflow:process-eid`, `workflow:process-eid-row` and `workflow:process-eid-results`

The roster and row stores run three sessionless reads. The row workflow also calls
`ucpath/read-transaction-employee`, which requires a unique exact transaction and refuses
incomplete or capped grids. The results child uses `workbooks/read-result` to publish only
a new local workbook. It has no private tasks.

| Contract id | Title | Effect | Verb | Session | Capability | Inputs | Outputs | Freshness | Status |
|---|---|---|---|---|---|---|---|---|---|
| `workflow:process-eid/read-roster` | Read captured onboarding roster | read | read | — (sessionless) | — | `roster` | `rows`, `skipped`, `hasRows` | ∞ | bound |
| `workflow:process-eid-row/verify-row` | Check roster row identity | read | verify | — (sessionless) | — | Captured row | Checked row | ∞ | bound |
| `workflow:process-eid-row/match-employee` | Match both roster names | read | match | — (sessionless) | — | `row`, `lookup` | Row, name comparison and ID outcome | ∞ | bound |

### Pending contracts (declared by a descriptor, no store implementation)

_None — every descriptor contract resolves to a registered store task (`src/backend/app/registries/pending-impl-bindings.json`)._

## 2b · Store notes

Browser task registries live under `src/backend/systems/<system>/task-registry.ts`.
Processing task registries live under `src/backend/processing/<family>/task-registry.ts`.
Workflow mini-stores live under `src/workflows/<id>/task-registry.ts`.
Each registry imports implementations from its adjacent `tasks/` folder.

| Store | Current responsibilities |
| --- | --- |
| `ucpath` | Person and employment reads, plus protected hire, termination, pending sweep, PayPath work-study, Emergency Contact, and Oath Signature operations. |
| `crm` | Onboarding record and date reads, oath witness history, hire-data reads, identity verification, document search, and verified PDF downloads. |
| `kuali` | Separation action search and document read; finalization probe, field staging, Save, and saved-field verification. The driver commits only through the registered Save control. Saving field values does not advance the document workflow. |
| `new-kronos` | Employee search, separation, compensation and Work-Study timecard reads and protected pay rule changes. The timecard contract covers identity, requested range and grid observations. Pay rule checks use fresh People visits. |
| `onbase` | Presence and exact-page lookup, source-page extraction, exclusive browser staging and Import, and saved-PDF probe and verification. |
| `i9` | Profile search and record reads, protected profile Save and remote-record creation, and saved-effect verification. |
| `servicenow` | HR inquiry preparation and receipt verification contracts for Oath Upload. |
| `old-kronos`, `sharepoint` | Browser store declarations without tasks or runtime system bindings. |
| `extraction` | Spreadsheet extraction and PDF page rendering to content-addressed artifacts. |
| `normalization` | Contact normalization rules and optional Census or Nominatim geocode advice for operator review. It does not apply changes to an HR system. |
| `ocr` | Form-page instruction construction, `ocr.extract` provider invocation, and response admission through `admitOcrExtraction`. A partial or mismatched form answer refuses. |
| `roster` | Spreadsheet mapping verification, canonical cell coercion, and subject matching. |
| `workflow:person-lookup` | Active-status fold over UCPath and CRM facts. |
| `workflow:separations` | Termination type, identity, identity approval, department option, separation plan, subject, active employment, dates, and termination receipt folds. |

The registered code owns counts, exact task IDs, capabilities, input/output shapes, and freshness.
The system's `AGENTS.md`, driver, and task contracts own operation-specific constraints.

### Shared parsing and providers

`src/backend/processing/spreadsheet/spreadsheet-grid.ts` provides `parseSpreadsheetGrid` and
`readArtifactBytes` to extraction and roster tasks. Spreadsheet readers reuse this parser rather
than branching on formats downstream.

Provider adapters are not task stores. `src/backend/app/composition/worker/run-resources.ts`
composes `geocode.census` and `geocode.nominatim` adapters from
`src/backend/processing/providers/geocode-adapters.ts`. Tasks reach them through
`ctx.providers[capability]`. Contact advice tries Census first for a US-shaped address, then
Nominatim when the first provider is unavailable or invalid. Other addresses use Nominatim.
The result distinguishes complete advice, ambiguous fields, and unavailable advice.

`src/backend/app/composition/worker-services.ts` creates the ChatGPT OCR adapter and
`src/backend/app/composition/worker/run-resources.ts` injects it for `ocr.extract`. A usable
ChatGPT connection remains an execution requirement.
`tests/support/fixtures/backend/deterministic-provider.ts` is a scripted test harness.

## 3 · Workflow consumers

`src/workflows/registry.ts` lists public and Assistant-only workflows.
`src/backend/app/registries/workflow-registrations.ts` adds child-only workflows.
`src/backend/app/registries/workflow-bindings.ts` composes their modules from compiled contract
namespaces. These examples show three of those compositions.

| Workflow | Stores used | Composition |
| --- | --- | --- |
| `kronos-pay-rule` | `workbooks`, `workflow:kronos-pay-rule`, `new-kronos` | Read the retained election row. Keep a no-change reason or check, stage, save and verify one pay rule. |
| `person-lookup` | `ucpath`, `crm`, `workbooks`, `workflow:person-lookup` | UCPath search, CRM cross-verification, active-status fold, conditional CRM dates, and the optional reference spreadsheet check. The active-status fold uses `always-rerun`; page reads use checkpoints. |
| `separations` | `kuali`, `ucpath`, `new-kronos`, `workbooks`, `workflow:separations` | Kuali document facts, subject and employment resolution, timecard reads, date reconciliation, identity authority, pending termination sweep, termination filing, receipt validation, and Kuali field save. |

Browser task reuse does not bypass the workflow's gates, write policy, freshness, or evidence
requirements. A pure fold can still refuse; a registered task is not proof that the dashboard is
wired to that workflow.

## 4 · Not built yet

- `old-kronos` and `sharepoint` have no semantic task implementations
  or runtime browser bindings.
- Kuali document advancement controls such as Send Back and Mark Complete are not exposed by its
  current commit path.

Start plans retain accepted run input and options without a worker count. Sessions owns explicit
additions to the standing pool.

The startup flat-store backup and empty-profile migration are owned by storage admission; see
[the backup contract](clock-config-secrets.md#private-onboarding-custody). The first eligible state read opens the new workspace without importing flat data.
