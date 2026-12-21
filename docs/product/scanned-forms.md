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

For reading without filing, I choose **Standalone OCR** in **Run** and use **Add PDFs**.
Each PDF gets its own run. I make an explicit choice under **Roster**.

- **Saved roster** is the default. I use **Add spreadsheet** and select the worksheets Relay
  should use to match names. A missing, stale or unusable selection blocks this path.
- **No roster** keeps names as read and uses no spreadsheet for matching. I select it myself.
  It clears any spreadsheet selection. If I switch back to **Saved roster**, I select a usable
  roster again.

I choose **Next**, set **Form** to **Oath**, **Emergency Contact** or **I-9**, and check the
roster choice before selecting **Start run**. The same page admission checks apply to both
choices. If no records are reviewable, the run fails. If only some pages fail, I can still review
the successful records. In **Records**, I compare the reading with the original pages and make
corrections. Standalone OCR keeps those records for correction only, with no approval or filing.

To read a completed run's PDF again, I choose **Rerun** on its **Queue** row or from **More actions**
in **Logs**. Relay keeps the original PDF, form and roster choice. **Saved roster** requires the
same saved workbook version and worksheets. **No roster** still uses no spreadsheet. I use
**Next** to reach the **Start** review and check the restored choices. Relay starts a fresh reading
of the original PDF only when I select **Start run** and the checks pass. If Relay cannot verify
the original PDF, roster choice or required workbook evidence, it shows a failure and blocks the
rerun.

The [data intake reference](../reference/data-intake-and-edit-data.md) has the review contract.
