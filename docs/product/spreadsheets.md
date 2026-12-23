# Spreadsheets and intake

How Relay stores my team's spreadsheets and turns a roster into runs.

My team tracks work in spreadsheets, so Relay keeps them in one library instead of scattered files.

![A file or a synced SharePoint link becomes a spreadsheet in the library. A workflow run captures the content it starts with, writes result cells back with a receipt and can produce a results workbook or a ZIP. The intake service maps a roster's columns, validates every row and puts one run per valid row on the run queue.](../images/spreadsheets.svg)

![The Spreadsheets page in Settings lists seven sample workbooks. Two are pinned at the top. Each row shows when the workbook was updated, its tags and its source: six are marked Imported and one, tagged Person Lookup, is marked Run output. Each row has a tag button, a pin and a menu.](../images/screen-spreadsheets.png)

## References

- An XLSX or CSV file, or a synced SharePoint workbook link, becomes one spreadsheet in the library.
- A run captures the sheet content it started with and checks its values against that capture, so
  editing a sheet during a run cannot change what the run compares.
- Writes back to a sheet are ordered, keyed patches to cells the run owns, each with a receipt.
- Each distinct workbook is stored once, as canonical JSON addressed by its hash.
- A run can also produce a results workbook or a ZIP.

## Records

Records in Settings → Spreadsheets shows what each workflow recorded on each Pacific day.
Choose a workflow, dates and a result. The dates dropdown offers today, yesterday, the last 7 days,
the last 30 days, this month, last month and Custom date. Custom date shows a Start and an End field:
type a date or pick one day from the field's calendar. Choose up to 31 days through today in Pacific
time. Records reads when a date is finished: on leaving the field, on Enter or on picking a day. A
day the month does not have becomes the month's last day. A date Relay cannot use leaves the last
result in place and says why.

One line shows the number of records and the number of distinct identified people. When some
records are not fully identified, select that count to see how many are unidentified, restricted,
from older evidence or not verified. Each row says why a person's name is unavailable. When
a job is available, Records shows the position number or employment record number with its leading zeros.

Person is the first column. Within each page, a person's rows for one workflow stand together beside
one name. Rows without a verified person are never joined. Select a row for its evidence, to open the
run in Logs or to copy the run ID. Back returns to the same Records filters, even if the Pacific date has changed. Opening
Records from References starts from today again. An
unreadable-run alert gives the short run ID and the workflow label when available. Open the run's Logs to investigate, then choose Retry or
Refresh selection after a failed export. If Records changes while you page or export, refresh the
selection before trying again.

Export offers Excel or CSV for the chosen dates or for the workbook. If no workflow is chosen, the
menu asks for one first. The chosen dates include
all matching pages and need records that match the selected workflow, dates and result. Workbook
includes all retained dates for that workflow and result, even when the selected dates are empty.
Downloads use the same workflow names, result labels and action words as Records. Records is read-only.
Employee names and job numbers appear in Records and its downloads.

## Intake

Intake turns a roster into runs in a dialog with three steps. Its address reopens it after a reload:

1. **Columns:** choose the sheet and header row, match columns to fields, then **Check rows**.
2. **Rows:** **Rejected** lists each refused row with its value and reason, and **All** lists every row.
   Fix or exclude each rejected row, then check again. A row stays rejected until every refused cell has a correction.
3. **Start:** review the number of runs. When Relay finds an earlier import of the same, unedited file, the step
   shows its date and the rows that differ. Relay does not compare a file that was edited or saved again, and
   the step then says "Not compared with earlier imports." Confirm, then start one run per valid row.

The owners are [`src/backend/workbooks/`](../../src/backend/workbooks),
[`src/rules/spreadsheets/`](../../src/rules/spreadsheets) and
[`src/rules/intake/`](../../src/rules/intake). The
[data intake reference](../reference/data-intake-and-edit-data.md) has the contract.
