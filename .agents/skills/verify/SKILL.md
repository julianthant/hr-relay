---
name: verify
description: >-
  Drive the checkout's Relay profile in a visible browser to prove a workflow or dashboard feature works, ending in a live dry run with evidence. Use before a workflow PR merges, for "verify X", "do the dry run", "prove it in the app", or "run the sign-off walkthrough". Use copy sign-in or operator login. Keep dryRun=true.
metadata:
  exposed: "true"
---

# /verify — live dry run of Relay through the dashboard

Proves a change the way the operator uses it: sign in, Run, read Logs, check the result. Read-only and `dryRun=true` only. Follow Launch and Cleanup below for the runtime. Browser commands follow `~/.agents/skills/playwright-cli/SKILL.md`. Features and their passing states: [features/README.md](features/README.md).

## Rules

- Leave manual password entry and Duo approval to the operator. You never type, read, log, screenshot, `state-save` or `eval` credentials or login-form values.
- `dryRun` stays checked. No UCPath submit, no Kuali finalization, no gate approval, no real-write retry, no `Finish` in sign-up. Anything that would cross a write boundary: stop, screenshot, report.
- Drive only the profile selected by your checkout. Check the branch and commit in the dashboard. Stop on a mismatch, busy profile or live lock. Leave other profiles running.
- Use only subject labels from `config/test-data.json`. Never print private values from `config/test-data.local.json`.
- Read the main checkout's `tests/data/<workflow-id>/` by absolute path before asking the operator what to run. Keep private inputs and filenames out of public reports.
- Close only browser sessions and processes you started.

## Launch

For a live dry run, reuse the ticket branch's profile. If it has none, coordinate a brief stop of the development dashboard and run `npm run profile -- <branch>` with the full ticket branch name. Release development as soon as the clone finishes. Use the [branch copy](../../../scripts/profiles/README.md#branch-profiles) in your worktree for the whole run.

Set `EVID` to a unique directory under the main checkout's `.work/verify/` and run `mkdir -p "$EVID"`. For live checks, run Doctor before sign-in.

- For a signed-in copy, use the launcher below. It starts the dashboard itself.
- For manual sign-in, run `npm run dashboard` and open the printed frontend URL in your own headed Playwright session.
- For screens that need no real system, run `npm run dashboard -- --seeded` in a non-production checkout. Open the printed URL and confirm the Seeded label and scenario. Skip sign-in and live checks. Never use sample data as dry-run proof.

No separate worker step: dashboard boot launches no worker; Run starts the workflow's worker when none is live (Sessions › Add workers adds more).

## Doctor (read-only; run first, and again whenever something looks off)

Use a dedicated shell for all CLI checks and evidence. The CLI defaults to production. [Select the copy](../../../docs/guides/running-locally.md#cli-profile) before starting Doctor.

- For staging or development, unset `RELAY_BRANCH_BINDING` and export `RELAY_RUNTIME_PROFILE=staging` or `RELAY_RUNTIME_PROFILE=development` to match the checkout.
- For a branch, export `RELAY_RUNTIME_PROFILE=branch:<branch>` with the full branch name and set `RELAY_BRANCH_BINDING` in the environment to the matching registry entry’s `{ id, binding }` JSON.

Run `npm run cli -- phase` first. Confirm the copy’s ports and browser session namespace before continuing. Stop on a mismatch. Repeat selection and this check if you change shells.

```bash
npm run cli -- test-data check --json --subject <label>   # the subject is available (names only)
playwright-cli list                        # sessions you do not own are left alone
```

After sign-in, open Settings › Preflight and Run preflight, and read the storage section; screenshot both. Preflight runs no OCR and starts no run.

## Sign in

From the matching checkout with its dashboard stopped, run `npx tsx scripts/profiles/copy-signin.ts`. Keep it running. It reads the [private sign-in file](../../../scripts/profiles/README.md#sign-in). Ask the operator to approve Duo if prompted. On a refusal, report the error code and stop.

Run the exact `playwright-cli attach` command printed after sign-in. Use its session name for every command, including `playwright-cli -s=<session> snapshot`. The branch session name uses the registered folder. Confirm the signed-in dashboard and check Duo and ChatGPT status before requesting operator action.

For manual sign-in, snapshot only the signed-out page. Choose Resume if offered. If a password is required, ask the operator to sign in and approve Duo in the open window. Take no snapshot, screenshot or `eval` until they confirm completion. Capture the signed-in dashboard in `$EVID/00-signed-in.png`.

## Drive a dry run

Per the feature file: Run → workflow → input → Confirm (read the exact input, options and step plan; screenshot) → Start with `dryRun` checked → watch Queue and Logs by snapshot until the run is terminal or parked. A parked gate waits for the operator; never approve it for them. Locate elements by snapshot refs, never coordinates. Do not call backend HTTP endpoints.

## Evidence

Under `$EVID/`:
- `NN-<step>.png` screenshots: Confirm screen, Queue row, each Logs step list, the result;
- `run.md`: workflow, subject label, run ID and trace ID, start/end time, terminal state, the Logs steps in order, the result as shown;
- `explain.json`: run `npm run cli -- explain run <runId> --json` in the same shell with the copy profile verified by Doctor; plus a Settings storage-section screenshot after the run.

Proof standard: the run came from the real Run path; Logs show every declared step with its dry-run state (Previewed, Not clicked, Skipped with reason); `explain run` shows no write attempt or submit receipt; the source system's record is unchanged. Mock-served data, an empty grid or a log line alone proves nothing.

## Cleanup

For copy sign-in, run `playwright-cli -s=<session> detach` and press Ctrl+C in the launcher. For manual or seeded checks, close your own Playwright session and stop your launcher with Ctrl+C. Confirm only your dashboard's ports are free.

Leave `$EVID/` in place. Report: workflow, run ID, pass/fail per the feature file, evidence path, anything not checked.
