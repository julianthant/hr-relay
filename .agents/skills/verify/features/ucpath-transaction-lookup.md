# Search Smart HR Transactions

Reads one employee’s SS Smart HR transactions by employee ID, optional exact T-number, approval status, action or inclusive start-date range. Read-only.

## Sub-features

- Employee-only search; exact T-number; status, action and date filters.
- Termination labels accepted by `isUcpathTerminationAction` match each other.
- A complete empty unfiltered scan is `no-match`. A filtered empty result is `filtered-no-match` and names the applied filters.
- A capped, partial or unreadable search is `unknown`, never “no transactions”.

## How to get to it (user POV)

Run → Search Smart HR Transactions → enter an employee ID, optionally a T-number and filters → Confirm → Start.

## Driving it with playwright-cli

Headless only; never sign in (the operator's session is used). Check `test-data check --json` for a lookup canary first; none is declared today, so a missing subject is `blocked: needs lookup canary`, never `failed`. Fill the ID from the operator-provided value; never echo it into evidence. Live UCPath labels, selectors and timing are unverified and need the operator’s live check before use.

## Passing dry run

This workflow is a live read. The run reaches Done with Matches found, No transactions found, No matches for these filters, or Unknown. Logs list the UCPath Smart HR read, the scanned row count and any applied filters. `explain run` shows no write attempt and no write intent.

## Gotchas

- A stale backend refuses the run after a workflow edit. Follow Cleanup and Launch in [verify](../SKILL.md) to restart the runtime.
- A down UCPath: record it, skip, continue.
- An action label that matches no row while other rows exist is Unknown, not a plain absence.
- An exact T-number with an unsupported status names Check in UCPath for that one transaction.
