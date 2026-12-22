# The Assistant

What the dashboard's assistant panel can do and what it needs from me before it acts.

The Assistant answers questions about runs, people, notifications and spreadsheets, and can propose
work. It is a tool-calling agent over the same ChatGPT account that reads scanned forms. It reads
through the same query owners the dashboard uses.

![The Assistant panel open over the dashboard with the everyday seed scenario. A saved chat first answers who on the Work Study roster is pending review, with a link to the workbook. It then proposes a Separations dry run for one made-up person, says it stops before the commit and waits for my yes. The message box shows the permission mode, Ask before every action, and the model.](../images/screen-assistant.png)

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
6. A read-only session can start directly and shows a Stop control.

## The limits

- Tools come from plugins under
  [`src/backend/assistant/plugins/`](../../src/backend/assistant/plugins), one per area: runs,
  people, workflows, spreadsheets, notifications, sessions, settings and more.
- A proposal is text until I answer it with a short, explicit yes. Relay reads that yes itself; a
  model call can never count as one. A dry-run proposal names the step where it stops and asks me
  to start the dry run. A read-only run asks me to start the read.
- Each row is claimed once and must still match the plan I reviewed. Relay checks that again at the
  moment the command is applied.
- Starts and reruns go through the same planner as the Run dialog, as a dry run where the workflow
  supports one. An outcome that cannot be proved is unknown and is never retried.
- Account sign-in and protected values stay in Settings. The Assistant reads booleans, numbers and
  whether a setting is set, and edits an ordinary setting only when I name it and the change.
- With Full access on in General settings, a turn can directly start a supported dry run.

## What it can do per workflow

| Workflow | Through the Assistant |
| --- | --- |
| Person Lookup | Starts an eligible read session. A chat rerun must pass the retained run's eligibility checks. |
| Check in UCPath | Starts an eligible read session. It has no launcher entry on the dashboard. |
| Search Smart HR Transactions | Starts a read session with an employee ID and optional exact T-number or filters. The Run dialog uses the same input. The Assistant shows status, dates, the last four digits of each matching transaction number, the rows scanned, the applied filter names and the rows each filter excluded. Those per-filter counts can overlap and are not added. A retained result describes the original search at its observation time. |
| Separations | Prepares a supported dry run. A chat rerun must pass the retained run's eligibility checks. |
| Emergency Contact | Prepares a proposal from an eligible attached PDF. A fresh start uses the dashboard's PDF input. |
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
