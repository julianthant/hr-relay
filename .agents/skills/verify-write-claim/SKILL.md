---
name: verify-write-claim
description: Check worker ownership before Relay allows a new write attempt or a retry. Use when changing claim generation, write admission, run states or descendant ownership.
---

# Verify the worker claim before a write

Only the current owner of a running, unpaused, uncancelled attempt may pass the write fence.
A delayed request from an earlier claim could otherwise let Relay save the same item twice.

## Trace the rule

The source comparison starts at `969a0d09048f073391e4a8286674c34fff15b0fa`, which extracts the shared rule.

- [runClaim](../../../src/models/run/record.ts) reads the worker and generation from a claimed run.
- [fenceAttempt and refenceRetryable](../../../src/backend/storage/sqlite/authority-repositories/write-intents.ts)
  both call `writeRows.fenceRefusal`. Trace both callers when the contract changes.
- The private [createWriteIntentRows](../../../src/backend/storage/sqlite/authority-repositories/write-intent-rows.ts)
  adapter passes `connection.writeReads` to the shared rule and unwinds the fence savepoint on a lost claim.
- [fenceRefusal](../../../src/rules/write-safety/write-claim.ts) calls `claimLost`, checks the running
  attempt and asks for current execution. `isWorkerExecutionLost` recognizes a typed refusal directly
  or as a single error cause.
- [assertCurrentExecution](../../../src/backend/storage/sqlite/authority-database/terminal-evidence-checks.ts)
  reads the run again and checks the worker and generation a second time. A stale generation raises
  `worker-execution-lost` if the request reaches this check.
- [The bounded check](../../../tests/rules/write-safety/write-claim.test.ts)
  compares the actual synchronous decision with a separate table of allowed outcomes.

## Run and read the check

Use the Ubuntu unit job in GitHub Actions on the authorized task branch. It installs the lockfile
with `npm ci` under Node 26.14.0. The focused command for that runner uses Vitest 5.1.1.

```sh
npm run test:unit -- tests/rules/write-safety/write-claim.test.ts
```

Confirm the job includes this file and all six cases on the branch commit.
The first case checks the production function, builds a temporary copy with esbuild 0.28.2,
removes exactly the generation comparison in that copy and expects the same check to fail.
It deletes the copy and checks the original again. A build error or a different failure fails the case.

Read the smallest counterexample as three steps. A worker prepares a save under generation 1.
The same worker reclaims the run at generation 2. Its delayed generation 1 request arrives.
Only the generation differs. The original must return `lost`. With the fixed execution stub
reporting current authority, the broken copy admits the request.

## Bounds

The check covers the product of these inputs for an attempting intent and a stored generation of 2.

- Same or different worker and presented generation 1, 2 or 3.
- Running, claimed, validating or queued run.
- Cancellation requested or absent, pause requested or absent and matching or different run attempt.
- Root run or child at a live, missing, retired or incorrect home.
- Current execution, typed execution loss or another execution error.

Each pass on the original requires 2 admissions, 2,738 lost claims, 138 invalid states
and 2 propagated errors across 2,880 combinations. Separate checks cover a missing run,
a typed cause, an aggregate error, a message alone and an unrelated refusal.

Run records and claims use the real schemas. The guard reads a fixed snapshot through synthetic
authority functions. The execution stub returns or throws the selected outcome regardless of the
presented generation. This isolates the rule's own comparison from the second check in production.
The counterexample demonstrates admission by the mutated rule under that stub. The check excludes
the SQLite adapters, execution authority internals, transaction isolation, races, other lifecycle
states, actual saves and recovery.

## Keep the check current

Compare the listed sources with the recorded commit. Check any new state, caller or authority condition
against the intended rule. For a mismatch, read the reported factors, expected outcome and observed
decision. Check fixture validity and the authority inputs first. Report a valid counterexample as a defect.
For an intended rule change, update the independent table, bounds, totals and negative control together.
Advance the comparison commit only after checking the new sources and seeing the original pass,
the broken copy fail for the intended reason and the original pass again in Actions.
