# Backend runtime

The runtime executes admitted runs and owns browser leases, worker lifetimes, deadlines, gates, and
write sequencing. The application composition supplies its external ports.

| Job | Entry |
| --- | --- |
| Execute a run | `execution/run-executor.ts` drives admitted claims. `execution/run-execution-contract.ts` declares execution and delegation ports. |
| Acquire an authenticated browser scope | `browser/browser-session-factory.ts` serves worker sessions and `browser/command-browser.ts` serves manual commands. `browser/workflow-browser-server.ts` owns shared workflow attachments, and `browser/native-browser.ts` owns native launch and closure. |
| Own workers | `workers/worker-pool.ts` owns membership, `workers/worker-loop.ts` drives a child, and `workers/worker-session-state.ts` owns session transitions. |
| Run preflight or settings work | `preflight/report-service.ts` serves readiness. `settings/settings-runtime.ts` applies settled runtime settings. |
| Plan or settle a transaction | `writes/write-sequencer.ts` performs fenced writes and `writes/write-recovery.ts` handles retained write recovery. `writes/cancelled-save-read.ts` checks a cancelled run’s unclear save and ends a read whose inputs cannot be rebuilt. |
| Schedule deadlines or resolve gates | `scheduling/deadline-scheduler.ts` declares the deadline port and `gates/gate-source-runtime.ts` resolves registered gate sources. |

Acquire drivers through the session lease callback and keep the driver inside it. Arm the deadline
before task execution and propagate cancellation through the same scope. Keep durable write
sequencing on the admitted claim and subject. Read the [write safety contract](../../../docs/reference/write-safety.md)
before changing fence, probe, or recovery behavior.

## Checks

Select the affected files in GitHub Actions.

- Execution: `tests/backend/runtime/execution/run-executor.bounded-task-deadline.integration.test.ts`
  and `tests/backend/runtime/execution/run-executor.restart-continuation.integration.test.ts`.
- Browser and worker custody: `tests/backend/runtime/browser/browser-session-factory.integration.test.ts`
  and `tests/backend/runtime/workers/worker-pool.test.ts`.
- Writes: `tests/backend/runtime/writes/write-sequencer.subject-before-fence.integration.test.ts`
  and `tests/backend/runtime/writes/write-sequencer.restart-no-repeat.integration.test.ts`.
- Runtime boundaries: `tests/architecture/runtime/driver-lease-boundary.test.ts` and
  `tests/architecture/runtime/bounded-task-deadline.test.ts`.
