# Shared models

Models describe the values that cross workflow, storage, and dashboard boundaries. Import the
canonical schema from the module that owns the value.

| Value | Entry |
| --- | --- |
| Workflow graph, input, and task metadata | `workflow/graph.ts`, `workflow/canonical-input.ts`, and `task/task-contract.ts`. Per-workflow and per-system contracts live in `workflows/<id>/` and `systems/<id>/`. |
| Run state and write evidence | `run/record.ts` owns durable run records, `run/summary.ts` owns read-side facts, `events/timeline.ts` owns timeline events, and `events/timeline-recovery.ts` owns checkpoint and recovery settlement records. |
| Dashboard wire values | `dashboard/bootstrap.ts`, `dashboard/projection.ts`, and `dashboard/run-detail.ts` own their resource schemas. `intake/wire.ts` owns intake and `ocr/review-record.ts` owns reviewed OCR records. |
| Host and durable storage config | `config/authority-schema-versions.ts` declares supported authority versions, `config/authority.ts` describes authority tables, and `storage/storage-status.ts` owns the shared status grammar. |
| UI contracts and evidence | `ui/driver.ts` owns shared driver contracts. Import operation-specific UI facts from the matching `ui/` file and evidence shapes from `trust/evidence.ts`. |
| Failure vocabulary | `failures/error-catalog.ts` joins the private catalog fragments. `failures/error-origins.ts` owns the closed origin vocabulary. An error class that carries a catalog code extends `CatalogedError` from `failures/cataloged-error.ts`. |

Derive public types from their schema. Keep nested storage and wire objects strict. Reuse the
smallest owning schema so importing a leaf does not start a larger registration graph. Keep these
modules safe to load in the browser and put decisions and effects in their rule or runtime owners.

The dashboard build drops a top-level `const` here or in `src/rules/` when no browser module reads it, together with the
call that makes its value. Write a load-time check or registration that must always run as its own statement.

Preserve the full delegation policy and entry vocabulary during cleanup. Keep supported join, cardinality, await, failure, cancellation, retry and visibility arms available for workflow ports. Keep the term run for workflow executions and reserve process and PID for operating-system concepts.

## Checks

Select the affected files in GitHub Actions.

- Run or wire changes: `tests/models/run/record.test.ts`,
  `tests/models/dashboard/projection.test.ts`, and `tests/models/dashboard/run-detail.test.ts`.
- Canonical input and driver contracts: `tests/models/validation/canonical-input-schema.test.ts`
  and `tests/models/ui/contracts.test.ts`.
- Boundary policy: `tests/architecture/workflow-kit/strict-boundary-schemas.test.ts`
  and `tests/architecture/dashboard/dashboard-wire-boundary.test.ts`.
