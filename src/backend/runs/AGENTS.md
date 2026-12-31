# Run services

Run services admit operator commands, assemble plans, drive lifecycle changes, and project
confirmed run facts for the dashboard.

| Job | Entry |
| --- | --- |
| Apply an operator command | `commands/command-service.ts` exposes the service and `commands/command-kernel.ts` admits, dispatches, settles, and reads cancelled-save answer audits. |
| Prepare Start, Rerun, or recovery | `commands/start-plan-service.ts` owns plan admission. `start/plan.ts`, `start/rerun.ts`, and `start/recovery-plan.ts` build the corresponding candidates. |
| Create, claim, or settle runs | `lifecycle/run-record-service.ts` owns lifecycle operations. `lifecycle/startup-crash-recovery.ts` handles boot reconciliation before new claims. |
| Serve Queue, detail, Activity, or Logs | `projections/run-queue-projection.ts` coordinates Queue days, rows, Activity and Logs through its private modules. `queries/run-detail.ts` assembles run detail and `queries/activity-analytics.ts` assembles Analytics. |
| Read plans, retained evidence, or receipts | `queries/canonical-runs.ts` admits run reads. `provenance/task-provenance.ts` derives task provenance, `provenance/evidence-receipt.ts` assembles receipts, and `trust/receipt-service.ts` serves admitted receipts, including a cancelled run’s original receipt after settlement. |
| Publish notifications or exports | `notifications/inbox.ts` owns inbox publication. `exports/operator-xlsx-export-service.ts` exposes operator workbook export. |

Keep command replay bound to the original actor, target, and request digest. Lifecycle state owns
claim and settlement facts. Build Queue rows and counts from the shared confirmed projection even
when timeline entries arrive later. For a historical receipt, use the retained plan and evidence
bound to that run and operation.

## Checks

Select the affected files in GitHub Actions.

- Commands and plans: `tests/backend/runs/commands/command-kernel.test.ts` and
  `tests/backend/runs/commands/start-plan-service.integration.test.ts`.
- Lifecycle: `tests/backend/runs/lifecycle/run-record-service.claims-and-terminalization.integration.test.ts`.
- Queue and detail: `tests/backend/runs/projections/run-queue-projection.test.ts` and
  `tests/backend/runs/queries/run-detail.run-queue-projection.integration.test.ts`.
- Evidence and state boundaries: `tests/backend/runs/provenance/evidence-receipt.test.ts` and
  `tests/architecture/runs/run-state-log-boundary.test.ts`.
