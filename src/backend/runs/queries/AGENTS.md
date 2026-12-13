# Run queries

Use `canonical-runs.ts` to admit run reads and `run-detail.ts` to assemble Run Detail.
Keep panel dispatch in `run-detail/read-lane.ts` and receipt and failure projections in
`run-detail/receipts-failures.ts`. Preserve the authority snapshot and refusal paths.

Use the [run service checks](../AGENTS.md) for Queue and Run Detail changes.
