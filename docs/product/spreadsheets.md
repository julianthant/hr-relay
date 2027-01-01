# Spreadsheets

How Relay stores my team's spreadsheets and starts runs from saved rows.

My team tracks work in spreadsheets, so Relay keeps them in one library instead of scattered files.

![Import a file or sync a SharePoint workbook into the library. Map its columns and select saved rows in the Run dialog. Relay checks the start plan before it queues the runs. A run can write result cells with a receipt and produce a results workbook or ZIP.](../images/spreadsheets.svg)

![The Spreadsheets page in Settings lists seven sample workbooks. Two are pinned at the top. Each row shows when the workbook was updated, its tags and its source: six are marked Imported and one, tagged Person Lookup, is marked Run output. Each row has a tag button, a pin and a menu.](../images/screen-spreadsheets.png)

## Library

- An XLSX or CSV file, or a synced SharePoint workbook link, becomes one spreadsheet in the library.
- A run captures the sheet content it started with and checks its values against that capture, so
  editing a sheet during a run cannot change what the run compares.
- Writes back to a sheet are ordered, keyed patches to cells the run owns, each with a receipt.
- Each distinct workbook is stored once, as canonical JSON addressed by its hash.
- A run can also produce a results workbook or a ZIP.

## Records

Settings → Records shows what each workflow recorded on each Pacific day.
Choose dates and check any number of workflows and results. Within each filter, a record can match
any checked value. With both filters set, it must match both. Choose All workflows or All results
to clear that filter. The dates dropdown offers today, yesterday, the last 7 days, the last 30 days,
this month, last month and Custom date. Custom date shows a Start and an End field
on the line under the toolbar: type a date or pick one day from the field's calendar. Choose up to
31 days through today in Pacific time. Records reads when a date is finished: on leaving the field,
on Enter or on picking a day. A day the month does not have empties the field and is not read. Rows
from the earlier dates are hidden as soon as a date is edited. A date Relay cannot use shows no rows and
says why.

The same line shows, at its right end, the number of records and the number of distinct identified
people. When some records are not fully identified, select that count to see how many are
unidentified, restricted, from older evidence or not verified. Each row says why a person's name is
unavailable.

Changes to search, dates, filters or order start on the first page. While Relay reads a new page,
the earlier rows and counts disappear and paging, sorting and downloads wait for the answer.

Search finds records by any words of the person's name, in any order, without regard to accents or
capitals. A whole employee ID finds the records Relay has proven for that ID. Search covers every record of the
chosen dates, not only the page on screen; the counts, the pages and Export follow it. Select x or press Escape to
clear it. Relay keeps the text in memory only, so it is there again when you come back from a run and
gone after a reload.

Records start newest first. Select Person, Workflow, Result or Time to sort all matching records
in descending order before paging. Select the same heading again for ascending order and a third time to restore
newest first. Hover over a heading or focus it with the keyboard to see its sort arrow.
The active arrow stays visible. With one workflow selected, the Workflow
column is hidden and a workflow sort returns to normal. Every row names its person. Time is
when the record started, with the date when several days are chosen. Select a row for its evidence, to open the
run or to copy the run ID. The evidence of a Separations record names the employment record
number and that of a Work-Study record the position number, with leading zeros; other workflows have no job.
Back returns to the first page with the same Records filters and order, even if the Pacific date has changed. Opening
Records from Settings or Search starts from today again. An
unreadable-run alert gives the short run ID and the workflow label when available, and Open run opens
that run. If Records changes while you page or export, choose Refresh before trying again.

Export offers Excel or CSV for the chosen dates or for the workbook. If no workflow is chosen, the
menu asks for one first. With several workflows checked, choose one of them and wait for the new
selection to load. CSV follows the selected order. Excel keeps the newest day first and follows
that order on each tab. The chosen dates include all matching pages and need records that match
the selected workflow, dates, results and search. Workbook includes all retained dates for that
workflow, results and search, even when the selected dates are empty. Export is off while Relay
has no records at all.
Downloads use the same workflow names, result labels and action words as Records. Records is read-only.
Employee names and job numbers appear in Records and its downloads.

## Start from saved rows

1. In Settings → Spreadsheets, import an XLSX or CSV file or sync a SharePoint workbook.
2. Check the header row and map the columns the workflow needs. Save the spreadsheet.
3. Open the Run dialog for OnBase Document Lookup. Leave the typed input empty.
   Select the mapped worksheet as the reference sheet, then choose the rows to run.
4. Review the selected inputs and start the runs. Relay checks the saved revision again
   when it confirms the start plan.

See [Saved workbook reference data](../reference/data-intake-and-edit-data.md#saved-workbook-reference-data)
for worksheet and row requirements.
