# Workflows

What a workflow is, which ones exist and how bigger workflows hand work to smaller ones.

## The workflows

| Workflow | What it does | Systems | Status |
| --- | --- | --- | --- |
| Person Lookup | Finds an employee by name or employee ID and reports whether they are active | UCPath, CRM | Running |
| Process EID | Reads saved onboarding worksheets and reports missing employee IDs from exact transactions | UCPath | In review |
| Search Smart HR Transactions | Reads one employee’s Smart HR transactions by exact T-number, status, action or start-date range | UCPath | In review |
| Separations | Processes a separation request end to end: reads the request, checks timecards, files the termination, completes the request | Kuali, Kronos, UCPath | Running |
| OnBase Document Lookup | Checks for Emergency Contact documents of that type by employee ID and reports whether retrieval proves an outcome | OnBase | In review |
| Emergency Contact | Reads scanned emergency-contact forms, waits for my review, then updates each person's record and files the form | UCPath, OnBase | In review |
| Onboarding | Pulls a new hire's onboarding record, finds them in UCPath and starts their I-9 | CRM, UCPath, I-9 Complete | In review |
| I-9 Check | Checks a scanned I-9 packet against UCPath and looks up who signed Section 2 | UCPath, I-9 Complete | In review |
| Work-Study | Plans and files one employee's work-study pay transaction, after checking it is not already filed | UCPath | In review |
| Oath Signature | Checks the signed oath in CRM and records one exact date for the employee in UCPath | CRM, UCPath | In review |
| Oath Upload | Reads a scanned oath PDF, waits for my review, saves each approved signer's date in UCPath, then files the PDF in one ServiceNow inquiry that I check | CRM, UCPath, ServiceNow | In review |
| CRM Document Download | Downloads onboarding PDFs for a batch of people and saves one ZIP per worksheet | CRM | Read only |

"Running" means I use it for real work today. "In review" means the workflow is built and on the
dashboard, and is waiting on a full dry run against the real systems and my sign-off before it
touches real records. "Read only" means Relay can read the external system and save files locally.

In Start, I choose **CRM Document Download**, enter employee IDs or email addresses in one batch
and select saved onboarding worksheets with email and name columns. If several rows match, I
choose the right row in Logs. Relay reads CRM without changing it. There is no dry run.

I open the finished run in Queue, then **Package worksheet archives** in Logs. **Archive path in
Documents** shows where to find each ZIP under the configured onboarding documents folder.
Each run has its own folder, so another download keeps the first ZIP.

A live Oath Upload saves and checks each approved signer's date in UCPath the way Oath Signature
does. Every approved signer must finish with a matching result before the inquiry. A failed,
skipped or pending signer stops the run, and no option bypasses that check. Relay then fills the
ServiceNow inquiry, attaches the reviewed PDF and submits it once.

Relay cannot read a filed ticket or its PDF back. After Submit the run waits for me, names the PDF
and asks me to check the ticket in ServiceNow:

- When the ticket is there with its PDF, I enter its HRC number. The run finishes and Logs, Data,
  receipts and exports show it as checked by staff, with the ticket number, my name and the time. The
  Queue card shows the ticket number.
  Relay never calls it verified.
- When the ticket is missing or wrong, I mark the run as failed and file the inquiry by hand.

Relay never submits the same PDF twice on its own, including after a lost reply or a restart. The
[write-safety reference](../reference/write-safety.md#oath-upload-servicenow-inquiry) owns these
rules. A dry run stops after the signer previews, before opening ServiceNow. It saves no signature
dates in UCPath. Filing the PDF on its own, without the signer runs, is not built.

More workflows are coming. Each one starts as an HR task I do by hand often enough to be worth
automating.

[`config/dashboard-workflow-sources.json`](../../config/dashboard-workflow-sources.json) decides
which workflows the dashboard offers. One more, Check in UCPath, is reachable only through the
Assistant.

## Process EID

Choose onboarding worksheets saved in Spreadsheets, with Lived Name, Transaction Number and
Employee ID mapped. Legal Name is optional. Relay supplies `roster` automatically and captures every
data row in the selected worksheet order and retains its workbook version and stable row ID.

Rows with an existing numeric employee ID or an invalid transaction number are skipped. Repeated
transaction numbers fail their affected rows before UCPath opens. Each eligible row reads the exact
UCPath transaction and compares its sole hire name against the lived and optional legal spelling.
Each spelling needs at least two words containing letters. Spaces, tabs, line breaks and commas
separate words. Hidden formatting characters do not split a word. Relay accepts initials such
as J. but rejects a spelling with a digit or period inside a word. Apostrophe variants match,
as do dashes, minus signs and hyphens.
Anne-Marie Lee matches Anne Marie Lee when the full name agrees in order. Anne-Marie alone
still counts as one word. A similar name or an ambiguous page leaves the ID blank. Pending IDs
remain pending.

Start reports the selected row count when it exceeds 6,249. The separate results workbook
retains source row identities and explains blank IDs in the Reason column. For a failed lookup,
open the row in Run details to see the cause. A recovered child produces a new results workbook
and leaves the earlier one available. Retry keeps successful reads. Restart the batch to read a
changed transaction again. Relay leaves UCPath and the source worksheets unchanged.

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
| Process EID | one `process-eid-row` per eligible captured roster row |
| Emergency Contact | `ocr`, then one `emergency-contact-member` per approved person |
| `emergency-contact-member` | `onbase`, which files the page |
| I-9 Check | `ocr`, then one `i9-check` per approved person |
| Oath Upload | `ocr`, then one `oath-signature` per approved signer |
| `ocr` | one `ocr-page` per PDF page, Person Lookup and `i9-lookup` |
| Onboarding | `i9-lookup` |

The [authoring guide](../guides/workflow-authoring.md) covers how to write a workflow. The
[workflow model](../reference/workflow-model.md) and [task contract](../reference/task-contract.md)
are the full references.
