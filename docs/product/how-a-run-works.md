# How a run works

What happens between pressing Start and seeing the result, and which file owns each step.

![Top rows, starting a run: I start a run in the dashboard, or I ask the Assistant. A direct start goes from the local API to the command service. A message goes to the assistant service, which uses my ChatGPT subscription. The example follows a proposed run. When I reply yes, Relay sends the confirmed proposal to the command service. The command service validates and records the command, and the run waits on the run queue. Middle row, doing the work: a worker claims the run. Reads go straight to the system driver; writes go through the write sequencer first, which allows one submit. Only the system driver touches the university systems. Bottom row, recording it: the worker saves a checkpoint and evidence for every step in the run store, the write sequencer saves its intent and receipt there, and the live stream sends each change back to the dashboard.](../images/run-flow.svg)

## From Start to result

1. I fill in the Run dialog and press Start. The dashboard sends a start command through its typed
   client.
2. The HTTP route checks Host and Origin and parses the request against its schema.
3. The command service fixes who sent the command and its replay identity. The start planner binds
   the inputs and a snapshot of the settings.
4. One SQLite transaction journals the command, audits it and enqueues the run. The dashboard
   gets "accepted", and the queued row arrives on the live stream.
5. A worker claims the next queued run and renews that claim on a heartbeat.
6. For each node of the workflow graph, the run executor leases a browser session (signing in with
   SSO and Duo if needed), reads or fills the page through the system driver, and saves a
   checkpoint with evidence, timeline spans and screenshots. Each checkpoint reaches the dashboard
   as a timeline patch.
7. A node that writes follows the [write sequence](#writes) below.
8. The executor settles the run with its outcome. The final row, results and receipts arrive on the
   live stream.

| Step | Owner |
| --- | --- |
| Run dialog | [`src/dashboard/surfaces/run-start/`](../../src/dashboard/surfaces/run-start) |
| Request admission | [`operator-mutation-ingress.ts`](../../src/backend/transports/http/routes/operator-mutation-ingress.ts), [`commands.ts`](../../src/backend/transports/http/routes/commands.ts) |
| Command handling | [`operator-command-ingress.ts`](../../src/backend/runs/commands/operator-command-ingress.ts), [`command-service.ts`](../../src/backend/runs/commands/command-service.ts), [`command-kernel.ts`](../../src/backend/runs/commands/command-kernel.ts) |
| Start planning | [`runs/start/plan.ts`](../../src/backend/runs/start/plan.ts) |
| Run lifecycle | [`run-record-service.ts`](../../src/backend/runs/lifecycle/run-record-service.ts) |
| Workers | [`worker-pool.ts`](../../src/backend/runtime/workers/worker-pool.ts), [`worker-loop.ts`](../../src/backend/runtime/workers/worker-loop.ts) |
| Execution | [`run-executor.ts`](../../src/backend/runtime/execution/run-executor.ts), [`run-execution-walk.ts`](../../src/backend/runtime/execution/run-execution-walk.ts), [`run-execution-task.ts`](../../src/backend/runtime/execution/run-execution-task.ts) |
| Browser sessions | [`browser-session-factory.ts`](../../src/backend/runtime/browser/browser-session-factory.ts) |
| Writes and receipts | [`write-sequencer.ts`](../../src/backend/runtime/writes/write-sequencer.ts), [`evidence-receipt.ts`](../../src/backend/runs/provenance/evidence-receipt.ts) |
| Live updates | [`run-queue-projection.ts`](../../src/backend/runs/projections/run-queue-projection.ts), [`dashboard-stream.ts`](../../src/backend/transports/http/subscriptions/dashboard-stream.ts), [`subscription.ts`](../../src/dashboard/client/subscriptions/subscription.ts) |

## Run states

A run is always in exactly one state, and every legal move is a table in
[`src/models/run/record.ts`](../../src/models/run/record.ts).

![A run is queued, claimed by a worker, validated and then running. A running run ends as terminal, parks at a gate when it needs my decision, parks on a write whose result is unknown, or is requeued, for example after a restart. Answering a gate or resolving a write puts the run back in the queue.](../images/run-states.svg)

| From | To | When |
| --- | --- | --- |
| `queued` | `claimed` | A worker takes it. |
| `claimed` | `validating` | Validation starts. |
| `validating` | `running` | Validation passes. |
| `running` | `parked-gate` | The run needs my decision. |
| `running` | `parked-write` | A write's result is unknown. |
| `parked-gate` | `queued` | I answer. |
| `parked-write` | `queued` | I resolve the write with evidence. |
| `running` | `queued` | The run is requeued, for example after a restart. |
| `running` | `terminal` | The run finishes. |

A parked run holds no worker. Answering it puts it back in the queue, and the next claim signs in
again. A terminal run carries one outcome: `done`, `failed`, `cancelled`, `discarded`,
`interrupted` or `superseded`.

## Writes

A website cannot share a transaction with my database, so every write goes through the same
sequence, owned by [`write-sequencer.ts`](../../src/backend/runtime/writes/write-sequencer.ts):

![The write sequencer prepares the page and probes for an earlier save. A dry run stops there with a preview: no intent is saved and nothing is clicked. Otherwise it saves the write intent and the attempt in the run store, then submits once. A saved and verified result ends with a receipt. An unknown or unclear result parks the write until I resolve it with evidence.](../images/write-sequence.svg)

1. Prepare the page and probe for an earlier save.
2. In a dry run, stop here with a preview. No intent is saved and nothing is clicked.
3. Otherwise save the write intent and the attempt to SQLite.
4. Click submit once.
5. Look for proof of the result. A saved and verified result finishes with a receipt.
6. An unknown or unclear result parks the write and waits for me. I resolve it with evidence; it is
   never retried blind.

Step 3 is what makes a crash safe. The write intent is a row that says this run is about to submit
this exact change. If Relay stops between the click and the proof, the row is still there when it
starts again. Relay then knows a save may already have happened, so it parks the write for me
instead of clicking a second time.

The [write safety reference](../reference/write-safety.md) has the full contract.

## How the dashboard stays live

SQLite triggers log which rows changed in the same transaction that changed them. The backend folds
those changes into the day's queue and each run's timeline, then sends snapshots and patches over
one server-sent event stream. The browser ignores a patch it already applied, and a gap in the
stream ends in a fresh snapshot rather than a guess.

## What survives a restart

A worker renews its exact claim on a schedule and stops if it loses it. Each task that finishes
leaves a checkpoint, so a requeued run continues from its evidence instead of repeating work. A
parked write keeps its fence until I resolve it.
