import type { Page } from "playwright";
import { EidSchema } from "../../../../rules/identity/ids.js";
import type { Eid } from "../../../../rules/identity/ids.js";
import { directIdentifierDisplay } from "../../../../rules/redaction/redaction.js";
import { UcpathInProgressRowSchema, isUcpathTerminationAction } from "../../../../models/ui/ucpath-smart-hr-termination.js";
import type { UcpathInProgressRow, UcpathPendingSweepTarget } from "../../../../models/ui/ucpath-smart-hr-termination.js";

export const PENDING_GRID = Object.freeze({
  pendingRow: 'tr[id^="trHR_TBH_EULST_VW$0_row"]',
  pendingSelect: 'input[type="checkbox"][id^="SELECT$"]',
});

export async function readInProgressSubjectOnPage(assertCurrent: () => void, page: Page, emplId: Eid): Promise<string> {
  const names: string[] = [];
  assertCurrent();
  for (const row of await page.locator(PENDING_GRID.pendingRow).all()) {
    const eid = row.locator('span[id^="EMPLID$"]');
    assertCurrent();
    if (await eid.count() !== 1) {
      throw new Error("a Transactions in Progress row has no unique Person ID control");
    }
    assertCurrent();
    if ((await eid.innerText()).trim() !== emplId) continue;
    const name = row.locator('a[id^="NAME$"]');
    assertCurrent();
    if (await name.count() !== 1) {
      throw new Error(
        `a Transactions in Progress row for ${directIdentifierDisplay(emplId)} has no unique Name control`,
      );
    }
    assertCurrent();
    const text = (await name.innerText()).trim();
    if (text.length === 0) {
      throw new Error(
        `a Transactions in Progress row for ${directIdentifierDisplay(emplId)} rendered an empty Name`,
      );
    }
    names.push(text);
  }
  const normalized = new Set(names.map((name) => name.toLowerCase().split(/[\s,]+/u)
    .filter((token) => token.length > 0).sort().join(" ")));
  if (names.length === 0 || normalized.size !== 1) {
    throw new Error(
      `the Transactions in Progress grid renders ${String(names.length)} rows and ${String(normalized.size)} distinct names for Empl ID ${directIdentifierDisplay(emplId)}; exactly one subject is required to bind a sweep`,
    );
  }
  assertCurrent();
  return names[0];
}

const PendingSweepGridFactsSchema = UcpathInProgressRowSchema.omit({ transactionId: true });
type PendingSweepGridFacts = Omit<UcpathInProgressRow, "transactionId">;

export type PendingSweepGridJoin = Readonly<{
  candidateIndex: number;
  selected: UcpathInProgressRow;
}>;

export function joinPendingSweepGridRows(
  input: UcpathPendingSweepTarget,
  candidates: readonly PendingSweepGridFacts[],
): readonly PendingSweepGridJoin[] {
  if (candidates.length !== input.observedSet.eligible.length) {
    throw new Error(
      `Transactions in Progress exposed ${String(candidates.length)} eligible rows for ${directIdentifierDisplay(input.emplId)}, but the stable-id set authorizes `
      + `${String(input.observedSet.eligible.length)}; refusing before selection`,
    );
  }
  const tokenName = (name: string): string => name.toLowerCase().split(/[\s,]+/u)
    .filter((token) => token.length > 0).sort().join(" ");
  const joined = input.observedSet.eligible.map((authorized) => {
    const matches = candidates.flatMap((candidate, candidateIndex) =>
      candidate.emplId === authorized.emplId
      && candidate.effectiveDate === authorized.startDate
      && isUcpathTerminationAction(candidate.action)
      && isUcpathTerminationAction(authorized.action)
      && tokenName(candidate.displayedName) === tokenName(authorized.displayedName)
        ? [{ candidate, candidateIndex }]
        : []);
    if (matches.length !== 1) {
      throw new Error(
        `one stable transaction joined ${String(matches.length)} Transactions in Progress rows by EID, name, date and termination action; exactly one is required`,
      );
    }
    const match = matches[0];
    return {
      candidateIndex: match.candidateIndex,
      selected: {
        ...match.candidate,
        transactionId: authorized.transactionId,
      },
    };
  });
  if (new Set(joined.map(({ candidateIndex }) => candidateIndex)).size !== joined.length) {
    throw new Error(
      "two stable UCPath transaction ids joined the same Transactions in Progress row; refusing an ambiguous delete",
    );
  }
  return joined;
}

export function pendingSweepGridQuery(emplId: Eid) {
  return { row: PENDING_GRID.pendingRow, select: PENDING_GRID.pendingSelect, emplId };
}

export type PendingSweepDispatch = "pending" | "accepted" | "refused";

type GridQuery = ReturnType<typeof pendingSweepGridQuery> & { button?: Element };

export function observePendingSweepGridOnPage({ row, select, emplId, button }: GridQuery) {
  const checkedSelector = `${select}:checked`;
  const census = {
    readText(node: Element, selector: string): string {
      const matches = node.querySelectorAll<HTMLElement>(selector);
      return matches.length === 1 ? matches[0].innerText.trim() : "";
    },
    readGrid() {
      const checkedCount = document.querySelectorAll(checkedSelector).length;
      const rows = Array.from(document.querySelectorAll(row), (node, index) => {
        const rowEmplId = this.readText(node, 'span[id^="EMPLID$"]');
        const action = this.readText(node, 'span[id^="ACTION$"]');
        const controls = node.querySelectorAll<HTMLInputElement>(select);
        const facts = rowEmplId !== emplId ? { emplId: rowEmplId, action } : {
          emplId: rowEmplId, action,
          transactionType: this.readText(node, 'span[id^="TBH_TMPL_TXN_TYP$"]'),
          effectiveDate: this.readText(node, 'span[id^="EFFDT$"]'),
          displayedName: this.readText(node, 'a[id^="NAME$"]'),
          country: this.readText(node, 'span[id^="COUNTRY$"]'),
        };
        return { index, checked: controls.length === 1 && controls[0].checked, checkboxCount: controls.length, facts };
      });
      return { rows, checkedCount };
    },
  };
  const grid = census.readGrid();
  if (button === undefined) return { grid };
  const approvedSnapshot = JSON.stringify(grid);
  const approvedChecked = document.querySelectorAll(checkedSelector);
  const controller = new AbortController();
  const guard: { armed: boolean; dispatch: PendingSweepDispatch; stop(): void } = {
    armed: false, dispatch: "pending", stop() { controller.abort(); },
  };
  window.addEventListener("click", (event) => {
    if (!event.composedPath().includes(button)) return;
    let accept = false;
    try {
      accept = guard.armed && guard.dispatch === "pending" && event.isTrusted
        && JSON.stringify(census.readGrid()) === approvedSnapshot
        && Array.from(document.querySelectorAll(checkedSelector)).every((control, index) => control === approvedChecked[index]);
    } finally {
      guard.dispatch = accept ? "accepted" : "refused";
      if (!accept) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }
  }, { capture: true, signal: controller.signal });
  return { grid, guard };
}

export function authorizePendingSweepSelection(
  grid: ReturnType<typeof observePendingSweepGridOnPage>["grid"],
  target: UcpathPendingSweepTarget,
  requireAllChecked: boolean,
) {
  const candidates = grid.rows.flatMap((row) => {
    const emplId = EidSchema.parse(row.facts.emplId);
    if (row.facts.action.length === 0) {
      throw new Error("a Transactions in Progress row has no unique non-empty Action control");
    }
    return emplId === target.emplId && isUcpathTerminationAction(row.facts.action)
      ? [{ ...row, facts: PendingSweepGridFactsSchema.parse(row.facts) }]
      : [];
  });
  const joined = joinPendingSweepGridRows(target, candidates.map(({ facts }) => facts));
  const authorized = joined.map(({ candidateIndex, selected }) => ({
    ...candidates[candidateIndex], selected,
  }));
  if (authorized.some(({ checkboxCount }) => checkboxCount !== 1)) {
    throw new Error("an authorized Transactions in Progress row has no unique Select checkbox");
  }
  const authorizedChecked = authorized.filter(({ checked }) => checked).length;
  if (authorizedChecked !== grid.checkedCount) {
    throw new Error("a Transactions in Progress checkbox is checked outside the authorized pending sweep");
  }
  if (requireAllChecked && authorizedChecked !== authorized.length) {
    throw new Error("an authorized Transactions in Progress checkbox did not remain selected");
  }
  return authorized;
}

export async function readPendingSweepSelection(
  assertCurrent: () => void,
  page: Page,
  target: UcpathPendingSweepTarget,
  requireAllChecked: boolean,
) {
  assertCurrent();
  const { grid } = await page.evaluate(observePendingSweepGridOnPage, pendingSweepGridQuery(target.emplId));
  assertCurrent();
  return authorizePendingSweepSelection(grid, target, requireAllChecked);
}
