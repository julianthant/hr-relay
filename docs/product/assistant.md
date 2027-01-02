# The Assistant

What the dashboard's assistant panel can do and what it needs from me before it acts.

The Assistant answers questions about the dashboard, runs, people, notifications and spreadsheets,
and can propose work. It is a tool-calling agent over the same ChatGPT account that reads scanned forms. It reads
through the same query owners the dashboard uses.

![The Assistant panel open over the dashboard with the everyday seed scenario. A saved chat first answers who on the Work Study roster is pending review, with a link to the workbook. It then proposes a Separations dry run for one made-up person, says it saves nothing and waits for my yes. The message box shows the permission mode, Ask before every action, and the model.](../images/screen-assistant.png)

The example uses sample data from `npm run dashboard -- --seeded`.

## How a turn flows

![My message goes from the assistant panel through the local API to the assistant service. Its read tools call the existing read services. Its proposal tools write a plan into the reply; when I type yes, the command service claims one command per row and sends each to the start planner. The assistant service can also start a read-only session that I can stop.](../images/assistant-turn.svg)

1. The assistant panel sends my message through the typed dashboard client to a guarded HTTP route.
2. The tool loop in [`src/backend/assistant/service.ts`](../../src/backend/assistant/service.ts)
   runs the turn.
3. Read tools call the existing read owners.
4. Proposal tools write a plan into the reply. Nothing runs yet.
5. When I type yes, Relay claims one command per row and sends each through the normal start
   planner.
6. A read-only session can start directly. The chat links each started run by name. I follow it in Queue
   and Logs and stop it there.

A message I send while an answer is running waits as Queued. The answer takes it in after its current
step and goes on with everything it already found. If the answer ends first, my message starts the next
one. Relay handles a check of sheet rows or a request to change something, such as a setting, separately.

## Ask about an open sheet

In Spreadsheets, I open a sheet and choose the floating Assistant button. The Assistant opens
over the sheet with the cursor in the message box, and the sheet stays open. The message box names the
rows that go with my next message, such as "All 11 rows in", "3 selected rows in" or "5 matching rows
in" the worksheet and workbook. Selecting cells or searching changes them, and Remove leaves them out.
A check reads up to 200 rows.

No check starts from my question. Relay first replies with what it understood, such as "Check 23 people
(25 rows) in worksheet Employees of workbook Roster for Emergency Contact documents currently on file in
OnBase? Reply yes to start." Only a plain yes to that reply, sent while it is the latest reply, starts the
check. A yes with other words shows the question again. If I ask for something else first, or the rows shown
or the workbook change, the yes starts nothing and I ask again. Moving to another screen does not cancel it.
Follow-up answers and exports of a finished result need no yes. If Relay restarts, the question ends, and a
yes gets a reply asking me to ask again. If the check fails after my yes, the reply says whether it
did not start, stopped partway, or may have run some lookups.

A new question uses the rows shown when I send it. While Relay waits for
my answer about which records to use, a short answer like "filed by Relay" or "Emergency Contact documents
currently on file" uses the rows from the original question. A repeat or short follow-up, such as "Check
these again", uses the rows shown now, or the earlier rows when none are shown.

Relay offers a check of the rows only when it knows every word in my request. If I ask it to check people
hired in May, or name a sheet such as "the Employees sheet", it says it started no check, and I first open
the sheet and filter or select those rows. A request that names a workbook, such as "Check the New Hires
roster for Emergency Contact documents currently on file", offers a check of that workbook and never the
open sheet. "Check the employees" means the rows shown, and Relay's reply names their sheet. A question about one person, or about the documents in general, usually goes to the model, which
receives any name I type there. If I ask about both kinds of records at once, Relay asks which one to use.

The result, follow-up answers and export name the worksheet and workbook that Relay checked.
I can ask which rows had no valid Employee ID to see the skipped rows. For OnBase, a lookup
already running for someone can leave that group and the remaining groups unchecked.

## Dashboard help

I can ask where to find a setting, what a button or error means, or which workflow handles a task.
The Assistant uses help shipped with this build and the current served workflow facts. Its answer
names the relevant dashboard location or help section. If several topics fit or it needs more
detail, it asks which screen, workflow or error I mean. The current visible Run Checks, Logs,
Queue, Spreadsheets, Explorer or Analytics surface can resolve a close match. From a drawn Run
dialog, pressing the Open assistant shortcut sets the dialog
aside while keeping my run and opens the Assistant; closing the Assistant or choosing Back to run
restores the dialog and focus. Assistant turns continue when I close the panel or hide the window.

Rename and Delete wait for this window to save the chat’s draft before opening the dialog.
If that save fails, Relay keeps my latest text and leaves the dialog closed. A later edit can
start a new save. If a save response went missing, Relay checks both saved text fields before
saving my next change. I choose Rename or Delete to check the save. The dialog stays closed.
If another window saves text while I’m away, returning to the chat shows the saved composer
once my local saves have settled. If the title or revision changes between the list and detail
reads, History keeps my current chat and shows a message. I choose the chat again to read its latest version.
After a conflict, I copy any local text I want to keep and switch to another chat.
In History I choose **Replace unsaved text with saved text** on the original chat.
Relay checks the saved text again and shows it without saving my local changes.
If I type again after the check, I use Rename or Delete to check the new text first.
I review the saved text before typing or confirming an edit.
A successful History read clears the failed draft of a chat deleted in another
window. The save notice stays visible while any chat still has a failed draft.
If another window saves text first, Relay keeps that saved text and shows my unsaved text here.
I can open Rename or Delete on the first click after switching between unchanged chats or
seeing the answer to my own message.
If Rename or Delete finds a change from another window, Relay tells me the chat changed and
refreshes the chat and its History entry together. This includes a saved draft or a changed
waiting message. I review the updated chat and open Rename or Delete again.

Relay follows pending replies while the conversation is visible. Opening Chat History pauses the
conversation's progress checks and keeps the list current. Server updates still refresh the chat
when the panel is closed and the window is visible. Changes received while the
window is hidden are read when I return. Each question and its answer show a local origin label (such as Asked from Logs, including the
run reference when another run is now selected) whenever it differs from the current view. A view
outside the six above can show Records, the Run dialog or another local label. Intake is an
older label for a screen that has closed. These labels stay in the browser. Reloaded history without a recorded origin shows no screen claim. Only a fixed
screen identifier for those six travels with the send; Settings hides the Assistant except in Spreadsheets. Queued turns retain
the identifier in their existing request metadata. An enqueue whose delivery outcome is unknown is
verified by readback before any later send. If the earlier message was received and the text,
attachments and spreadsheet files match, even after a run or approval change, Relay counts that
message as sent, clears the draft and sends nothing twice. Spreadsheets are
saved to the library and never become message attachments. Relay checks the original attachments
when I press Send, including files it uploaded on an earlier attempt. When every file is readable,
Relay uploads the needed copies and sends the message. If a file is missing, Relay keeps my draft
and marks the file before uploading anything. I remove or replace it before sending again.
A receipt for the same draft can still confirm an earlier send if the original file has gone missing.
A file refused before it became an attachment stays out of the message. The send carries a mark
that a file was left out, without its name, and the model never sees the mark. From that message on, the Assistant
reads only files sent with it or after it, and a new start never takes an earlier PDF instead.
If I attach a file or a file is left out, my message closes any open proposal. It cannot confirm a
worksheet check, approve a run, include skipped rows or retry a plan. If I say "yes" with a file while
a run proposal is open, Relay adds "Nothing was started." to its reply. With just "yes" and a new PDF,
Relay uses the workflow and OnBase choice from my original request for a new proposal. I check the
new filename and approve again. Without an open proposal, Relay assumes neither choice.

If I send a file while a plan runs, even if the file is left out, Relay lets any run already started
finish. Before the next save or filing, including the next PDF in a batch, the plan stops with
"Stopped because a newer message changes the files." I can still see the runs that started.
Relay answers the waiting message next. If I later say "Retry", Relay
asks again before running any remaining step that needed my earlier approval.
A PDF step stops instead, and I ask for the new file in a new message. When a file cannot be
read or is refused, its tile says why, a toast says that the message was not sent, and the text
and files stay in the message box. Files cannot be removed while a send is in progress, but a running
reply can still be stopped. If the chat closes during the upload, a toast says that the message was
not sent. If uploaded files expired, the same Send uploads them again once. If they expire a second
time, the toast says that the message was not sent.
A refused or unknown send keeps the draft and its file list.
When Relay confirms delivery, it clears the sent files and the refusals I saw when I pressed Send.
Files I pick later stay in the box, including files still being read. A later refusal alone does
not keep the sent text in the box. If I edit the text or change the attached files, Relay keeps my text
even if I change it back. These rules still apply when I switch chats and come back.
A yes counts only for a proposal that was on screen when the operator pressed Send. The identifier is advisory help
context, with no effect on run identity, permissions or actions. Readiness error help uses public
catalog text.

## The limits

- Tools come from plugins under
  [`src/backend/assistant/plugins/`](../../src/backend/assistant/plugins), one per area: runs,
  people, workflows, spreadsheets, notifications, sessions, settings and more.
- A proposal is text until I answer it with a short, explicit yes. Relay reads that yes itself; a
  model call can never count as one. The question above the table says what
  starts and the words to reply. The table lists every person or file, then the values: what the run
  saves, whether the browser is hidden, whether screenshots are taken and the workflow's own options.
  Nothing follows the table. To change something, I say so instead of yes.
- Each row is claimed once and must still match the plan I reviewed. Relay checks that again at the
  moment the command is applied.
- Starts and reruns go through the same planner as the Run dialog, as a dry run where the workflow
  supports one. An outcome that cannot be proved is unknown and is never retried.
- I connect ChatGPT in **Settings → General** and manage university setup in **Settings → Account**.
  The Assistant reads booleans, numbers and whether a setting is set. It edits an ordinary setting
  only when I name it and the change. Starts still require the workflow's readiness checks.
- With Full access on in General settings, a turn can directly start a supported dry run. After you turn it off, messages
  you already sent ask first, even if you turn it on again.

## What it can do per workflow

| Workflow | Through the Assistant |
| --- | --- |
| Person Lookup | Starts an eligible read session. A chat rerun must pass the retained run's eligibility checks. |
| OnBase Document Lookup | Starts a read-only Emergency Contact document check by employee ID. Presence search uses the employee and document type. Open the run or use its reference with `read_run` to read the typed lookup result. |
| Check in UCPath | Starts an eligible read session. It has no launcher entry on the dashboard. |
| Search Smart HR Transactions | Starts a read session with an employee ID and optional exact T-number or filters. The Run dialog uses the same input. The Assistant shows status, dates, the last four digits of each matching transaction number, the rows scanned, the applied filter names and the rows each filter excluded. Those per-filter counts can overlap and are not added. A retained result describes the original search at its observation time. |
| Separations | Prepares a supported dry run. A chat rerun must pass the retained run's eligibility checks. |
| Emergency Contact | Prepares a proposal from an eligible attached PDF. A fresh start uses the dashboard's PDF input. After my yes, checks a library worksheet's employees against the Emergency Contact filings Relay recorded when I ask "Check the New Hires roster for Emergency Contact documents filed by Relay". Checks selected or searched rows of an open sheet the same way, or checks OnBase when I ask what is currently on file. |
| I-9 Check, Onboarding, Work-Study | A fresh start uses the dashboard's own input. |

For Work-Study, the Assistant can check a PayPath filing retained by Relay for a selected retained
run using the exact employee and position number. This read checks one run and its matching local
commit record. It reports the retained effective date and leaves live verification unknown.
Work-Study retains a Smart HR T-number from the post-submit read. An exact T-number query remains
unverified. A P-number is refused. `not-established` means Relay holds a committed write for the
requested employee and position that this read cannot confirm: the run did not finish done, or a
finished run has an operator-confirmed or conflicting commit. This evidence cannot establish
approval, absence outside Relay, or authority to Save or Submit.

The [generated workflow facts](../../src/backend/assistant/plugins/workflows/facts.json) give the
live `describe_workflow` tool its input, start, step and rerun information.

For OnBase Document Lookup, `read_run` returns `onbaseLookup` when the selected run has a verified
result. The comparison mode is `document-presence` or `exact-page`. Presence mode searched by
employee and document type, whatever the document name. The state is `present` (documents found),
`exact-page-present`, `absent` (no Emergency Contact document of that type), `exact-page-absent` (no
matching page), `ambiguous` or `unknown`. The result includes a match count for `present`,
`exact-page-present` and `ambiguous`, or a fixed reason for `unknown`. The tool keeps employee details,
document contents and page hashes local.
