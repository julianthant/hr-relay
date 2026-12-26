# Workflows

What a workflow is, which ones exist and how bigger workflows hand work to smaller ones.

## The workflows

| Workflow | What it does | Systems | Status |
| --- | --- | --- | --- |
| Person Lookup | Finds an employee by name or employee ID and reports whether they are active | UCPath, CRM | Running |
| Search Smart HR Transactions | Reads one employee’s Smart HR transactions by exact T-number, status, action or start-date range | UCPath | In review |
| Kronos Pay Rules | Matches each employee ID to the July 2026 election roster, checks the current pay rule and verifies any change | New Kronos | In review |
| Process EID | Checks missing employee IDs against Smart HR transactions and saves a separate result workbook | UCPath | Built |
| Separations | Processes a separation request end to end: reads the request, checks timecards, files the termination, completes the request | Kuali, Kronos, UCPath | Running |
| OnBase Import | Files approved Emergency Contact PDF pages without changing contacts | OnBase | Development only |
| OnBase Document Lookup | Checks for Emergency Contact documents of that type by employee ID and reports whether retrieval proves an outcome | OnBase | In review |
| Emergency Contact | Reads scanned emergency-contact forms, waits for my review, then updates each person's record and files the form | UCPath, OnBase | In review |
| Onboarding | Pulls a new hire's onboarding record, finds them in UCPath and starts their I-9 | CRM, UCPath, I-9 Complete | In review |
| I-9 Check | Checks a scanned I-9 packet against UCPath and looks up who signed Section 2 | UCPath, I-9 Complete | In review |
| Salary Cost Transfer | Checks payroll by employee, effective date and position | UCPath | Hidden, dry runs only |
| Work-Study | Checks active employment, an In punch this Pacific month and duplicate transactions before filing in PayPath | UCPath, New Kronos | In review |
| Oath Signature | Checks the signed oath in CRM and records one exact date for the employee in UCPath | CRM, UCPath | In review |
| Oath Upload | Reads a scanned oath PDF, waits for my review, then previews the Oath Signature change for each approved signer | CRM, UCPath, ServiceNow | Dry run only |
| CRM Document Download | Downloads the documents on an employee's onboarding record | CRM | Built |

"Running" means I use it for real work today. "In review" means the workflow is built and on the
dashboard, and is waiting on a full dry run against the real systems and my sign-off before it
touches real records. "Dry run only" means the dashboard offers it, but Relay refuses every live
start. "Built" means the code is there and the dashboard does not offer it yet.

Work-Study appears on development lists only. If PayPath refuses a date, a dry run can preview a verified hire date. A live run stops.

### Process EID

Choose a saved worksheet with Lived name, Transaction number and Employee ID mapped.
Map Legal name to check a second spelling. Relay skips assigned IDs and invalid transaction
numbers, records the reason and keeps the worksheet and row identity. Repeated transactions,
unreadable results and name mismatches leave the employee ID blank. An exact transaction
without an ID stays pending. A new results workbook preserves the source and any earlier results.


Oath Upload holds live runs until ServiceNow can verify the ticket and its saved attachment
together. Relay checks the hold when it plans the run, when I confirm it and when the run executes,
so no signer is saved in UCPath while it stands. The
[write-safety reference](../reference/write-safety.md#not-built-yet) owns that prerequisite. A dry
run stops after the signer previews, before opening ServiceNow or preparing the inquiry. It saves
no signature dates in UCPath. Every approved signer must finish with a matching result before the
inquiry. A failed, skipped or pending signer stops the run, and no option bypasses that check.
Filing the PDF on its own, without the signer runs, is not built.

More workflows are coming. Each one starts as an HR task I do by hand often enough to be worth
automating.

[`config/dashboard-workflow-sources.json`](../../config/dashboard-workflow-sources.json) decides
which workflows the dashboard offers. One more, Check in UCPath, is reachable only through the
Assistant.

### Salary Cost Transfer

The development fixture accepts an employee ID, date (MM/DD/YYYY) and eight-digit position
on each line. A dry run compares Job Summary with the eligible payroll rows through today.
The UCPath reader stops before selecting rows until it can verify stable payroll identifiers.
Relay keeps the workflow off operator lists and [blocks live starts](../reference/write-safety.md#current-write-keys).

## A workflow is a declaration

A workflow names its inputs, the graph of steps, the task each step calls and the outcomes it can
end in. Compiling it produces a descriptor, and that one descriptor drives both execution and
explanation:

![The workflow compiler turns a workflow definition into a descriptor. The run executor walks the descriptor and calls the task services, which reach each website through a system driver and its UI registry. The same descriptor feeds the Explorer screen and the labels in the Run dialog, Queue and Logs.](../images/workflow-compiler.svg)

![The Explorer page in Settings shows the Person Lookup workflow: its run options, then each step in order, starting with Open browser sessions and Reference spreadsheets, with the fields each step reads and sample values.](../images/screen-explorer.png)

- The run executor walks the descriptor and calls the registered task implementations.
- The Explorer screen shows the descriptor's steps and sources.
- The Run dialog, Queue and Logs take their labels from it.

So the Logs and Explorer screens can never describe a different workflow from the one that ran.

Tasks come in three kinds. System tasks own browser work on one website, processing tasks own
documents and data, and workflow tasks own the decisions specific to one workflow. Each task has a
contract in `src/models` and an implementation in the backend. A system task reaches the page
through that system's driver and its semantic UI registry, which labels each element as an
observation, navigation, preparation or an external commit.

## Parents and children

Bigger workflows hand work to smaller ones. A parent delegates to child runs, which show in the
Queue as rows under it. A child never starts on its own. A parent must declare the edge.

| Parent | Delegates to |
| --- | --- |
| Emergency Contact | `ocr`, then one `emergency-contact-member` per approved person |
| `onbase-import` | `ocr` for review, then `onbase` for each approved page |
| `emergency-contact-member` | `onbase`, which files the page |
| I-9 Check | `ocr`, then one `i9-check` per approved person |
| Oath Upload | `ocr`, then one `oath-signature` per approved signer |
| `ocr` | one `ocr-page` per PDF page, Person Lookup and `i9-lookup` |
| Onboarding | `i9-lookup` |

The [authoring guide](../guides/workflow-authoring.md) covers how to write a workflow. The
[workflow model](../reference/workflow-model.md) and [task contract](../reference/task-contract.md)
are the full references.
