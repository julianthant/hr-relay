# New Kronos store

This store owns employee search, separation, compensation and Work-Study timecards and pay rules in People. Keep browser
operations in `driver/` and bind tasks to the store's declaration. Use separate visits for search
and the timecard. Keep page-dependent operations together so a task never assumes an open editor.

## Invariants

- Distinguish the explicit no-items sentinel, rendered rows with no exact person match, and no
  signal. A timeout is never an employee-not-found answer. Mechanical failures never become an
  empty timecard or a null last-punch date.
- Read search identities only after every row finishes rendering; skeletons and raw template
  bindings are hydrating, not malformed completed identities. Honor the caller's timeout.
- Prove the timecard's observed subject in its employee anchor after closing search. Page-wide
  text can echo the search input and is not identity proof.
- Prove the applied range by calendar-day values. For the virtualized grid, scroll the body viewport
  and accumulate until every day of that range is covered. Scroll position, no growth, and stall
  bounds may cause refusal; none permits a partial answer.
- Bind columns by unique header names from the data container, not by ordinal or pinned-column
  headers. Refuse ambiguous controls and header/cell count disagreement.
- Keep In punches distinct from Out punches. Work-Study needs a verified In punch on the matched
  timecard in the current Pacific month, on or after both the hire and effective dates through today.
- Return unknown pay codes explicitly; do not drop or classify them by guess. Locator fallbacks,
  range entry, session proof, and top-level/frame search contexts require their recorded live proof.
- Prove replacement on a prefilled range field as well as an empty one; synchronous DOM writes alone do not prove framework settlement.
- Browser-state-producing reads use `always-rerun`; checkpoint replay restores values, not an open timecard.
- Prove login with the application cookie and absent sign-in forms; a host match alone is insufficient.
- Start a pay rule read from Home and prove the employee in the People editor. Refuse an incomplete
  grid, conflicting dates and unexpected pending edits. Check both staged cells and the employee
  again before Save. Require the write sequencer's capability. Prove the saved row on a fresh visit.
  A disabled Save button alone cannot confirm a rule. Leave an uncertain write for operator review.

Before driver changes, read `session.ts` and the relevant `driver/` source.
Read the assigned workflow brief for workflow behavior;
use `docs/reference/stores.md` and source contracts for the current task/output inventory.
Root rules apply.
