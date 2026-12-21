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
- Emergency Contact can also run with reading turned off, and I type the records in Review.
- In I-9 Check Logs, I can see the batch status, counts of verified and refused members, each
  member's outcome and any refusal reason alongside authenticated document and page numbers, and
  each held page's document number, page number, section, and reason. Member references are
  unavailable when Relay cannot authenticate their source pages. Section is Unknown when
  Relay cannot authenticate the original reading. Relay runs a read-only person check for each
  approved person with the required sections, including a searchable approved Employee ID that is
  missing from the captured roster. That missing-roster case stays incomplete and does not publish.
- A failed UCPath lookup blocks the batch until I retry that person's check or stop the batch.
  A lookup that completes without confirming the person is refused, and Logs show it. People whose
  checks succeeded stay saved while I retry the failed one. Stop cancels the batch with no results
  summary. Relay publishes nothing until every person is verified and every reviewed I-9 page is
  resolved, so a partial batch fails before the results workbook or tracker changes.

The [data intake reference](../reference/data-intake-and-edit-data.md) has the review contract.
