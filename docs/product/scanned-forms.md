# Scanned forms and review

How Relay reads scanned PDFs and why nothing it reads is used before I approve it.

Emergency-contact forms and I-9 packets arrive as scanned PDFs. Relay reads them one page at a
time:

![The Run dialog sends PDFs to the OCR service, which splits them and reads one page at a time with my ChatGPT account. The admission check admits a page only when every field has a reading or a stated absence; a refused page fails with its own code. Person Lookup identifies each admitted person, then the run waits in Review. I compare, correct and approve, and the approved snapshot starts one child run per person.](../images/scanned-forms.svg)

1. I attach PDFs in the Run dialog.
2. `ocr` splits each PDF into pages.
3. `ocr-page` reads one page with my ChatGPT account.
4. Admission checks that every field has a reading or a stated absence. A refused page fails with
   its own code.
5. Relay looks each admitted person up through Person Lookup or `i9-lookup`.
6. The run parks for review. I compare each record with its page, correct it and approve.
7. Approval produces a snapshot, and one child run starts per approved person.

- The form registry in [`src/models/ocr/`](../../src/models/ocr) declares three forms (oath,
  emergency contact, I-9) and the fields each one must have. The reading prompt is generated from
  it.
- A field the model could not read stays unreadable with its raw text. A missing mandatory field
  blocks the record until I fix it in Review.
- The ChatGPT connection is OAuth with PKCE and a loopback callback, owned by
  [`src/backend/accounts/`](../../src/backend/accounts). Tokens stay in the local credential store.
- Emergency Contact and OnBase Import can run with OCR turned off. I enter records in Review.

## File approved pages in OnBase

I choose OnBase Import under Documents, attach one or more Emergency Contact PDFs and start a run.
Each PDF starts its own run and keeps its original page numbers. In Logs, I open that run’s OCR
review, confirm the employee and page, and approve the records I want to file. The shared
Emergency Contact OCR form requires the employee’s name, the contact’s name and the contact’s
relationship to the employee. OnBase Import uses UCPath and CRM for identity lookups.

A dry run prepares the approved pages and stops before Import. Each page gets its own result.
When OnBase cannot confirm a filing, that page stays on hold pending proof of the saved PDF.

The [data intake reference](../reference/data-intake-and-edit-data.md) has the review contract.
