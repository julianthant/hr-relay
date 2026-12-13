import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import { judgeSearchRender, parseSlatIdentity, slatRenderComplete } from "./search-render.js";
import type { SlatRenderFact } from "./search-render.js";
import {
  NEW_KRONOS_SEARCH_CLOSE_BUTTON,
  NEW_KRONOS_SEARCH_GO_TO_BUTTON,
  NEW_KRONOS_NO_RESULTS_SENTINEL,
  NEW_KRONOS_SEARCH_NO_RESULTS_TEXT,
  NEW_KRONOS_SEARCH_OPEN_BUTTON,
  NEW_KRONOS_SEARCH_QUERY_FIELD,
  NEW_KRONOS_SEARCH_RESULT_SLAT,
  NEW_KRONOS_SEARCH_SUBMIT_BUTTON,
  NewKronosSearchReadSchema,
} from "../../../../models/ui/new-kronos-timecard.js";
import type { NewKronosSearchCandidate, NewKronosSearchRead } from "../../../../models/ui/new-kronos-timecard.js";
import type { ElementId } from "../../../../rules/identity/ids.js";
import { directIdentifierDisplay } from "../../../../rules/redaction/redaction.js";
import { NEW_KRONOS_PORTAL_FRAME_SELECTOR } from "./ui-registry.js";
import type { PanelRoot, PanelContext, KronosVisit } from "./driver-controls.js";
import { CONTROL_TIMEOUT_MS, NewKronosDriverError, resolveRecipe, exactlyOne, pollUntil } from "./driver-controls.js";

const PANEL_CONTEXT_TIMEOUT_MS = 15_000;
const SELECTION_TIMEOUT_MS = 10_000;
const NO_RESULTS_STABLE_POLLS = 15;

const PANEL_SEARCH_TIMEOUT_MS = 20_000;
const NEW_KRONOS_SLAT_TABULAR_DATA_SELECTOR = "krn-slats-tabular-data";
const resolvePanelRoot = async (visit: KronosVisit,
  anchor: ElementId,
): Promise<{ root: PanelRoot; context: PanelContext }> => {
  const { assertCurrent, clock, page } = visit;
  assertCurrent();
  const probe = await pollUntil<{ root: PanelRoot; context: PanelContext }>(clock, PANEL_CONTEXT_TIMEOUT_MS, async () => {
    const frame = page.frameLocator(NEW_KRONOS_PORTAL_FRAME_SELECTOR);
    assertCurrent();
    if (await resolveRecipe(frame, anchor).count() > 0) {
      assertCurrent();
      return { root: frame, context: "portal-frame" };
    }
    assertCurrent();
    if (await resolveRecipe(page, anchor).count() > 0) {
      assertCurrent();
      return { root: page, context: "top-level" };
    }
    assertCurrent();
    return null;
  });
  if (probe.value === null) {
    throw new NewKronosDriverError(
      `the Employee Search panel's ${anchor} rendered in neither the `
      + `${NEW_KRONOS_PORTAL_FRAME_SELECTOR} context nor top-level within `
      + `${String(PANEL_CONTEXT_TIMEOUT_MS)}ms — the panel is not in the state this step needs`,
    );
  }
  assertCurrent();
  return probe.value;
};

const readCounters = async (visit: KronosVisit, root: PanelRoot): Promise<{ total: number | null; selected: number | null }> => {
  const { assertCurrent } = visit;
  assertCurrent();
  const texts = await root.locator("p.totals-counter").allTextContents();
  const parse = (label: string): number | null => {
    const row = texts.find((text) => text.replace(/\s+/gu, " ").trim().startsWith(label));
    if (row === undefined) return null;
    const match = /\[(\d+)\]/u.exec(row);
    return match?.[1] === undefined ? null : Number(match[1]);
  };
  assertCurrent();
  return { total: parse("Total"), selected: parse("Selected") };
};

const readSlatFacts = async (visit: KronosVisit, root: PanelRoot): Promise<SlatRenderFact[]> => {
  const { assertCurrent } = visit;
  assertCurrent();
  const result = await resolveRecipe(root, NEW_KRONOS_SEARCH_RESULT_SLAT)
  .evaluateAll((rows, tabularDataSelector) => rows.map((row) => {
    const aria = row.getAttribute("aria-label");
    const text = row.textContent;
    const label = typeof aria === "string" && aria.length > 0
      ? aria
      : (typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "");
    return { label, cardRendered: row.querySelector(tabularDataSelector) !== null };
  }), NEW_KRONOS_SLAT_TABULAR_DATA_SELECTOR);
  assertCurrent();
  return result;
};

const candidatesFrom = (slats: readonly SlatRenderFact[]): NewKronosSearchCandidate[] => slats.map((slat) => {
  const identity = parseSlatIdentity(slat.label);
  if (identity === null) {
    throw new NewKronosDriverError(
      `an Employee Search result row does not carry the "Name <name> ID <eid>" identity `
      + `WFD renders — observed ${JSON.stringify(slat.label)}; refusing to read a row whose subject is unknown`,
    );
  }
  return { displayName: identity.displayName, employeeId: identity.employeeId };
});

export const selectEmployeeInPanel = async (visit: KronosVisit,
  employeeId: string,
): Promise<{ root: PanelRoot; context: PanelContext }> => {
  const { assertCurrent } = visit;
  assertCurrent();
  const read = await searchEmployee(visit, { employeeId, searchTimeoutMs: PANEL_SEARCH_TIMEOUT_MS });
  if (read.state !== "resolved") {
    throw new NewKronosDriverError(
      `could not select EID ${directIdentifierDisplay(employeeId)} in the Employee Search panel before opening the timecard: `
      + `the search answered ${read.state} — this is a navigation failure, not an empty timecard`,
    );
  }
  const result = await resolvePanelRoot(visit, NEW_KRONOS_SEARCH_GO_TO_BUTTON);
  assertCurrent();
  return result;
};

export const closeSearchPanel = async (visit: KronosVisit): Promise<void> => {
  const { assertCurrent, page } = visit;
  for (const root of [page.frameLocator(NEW_KRONOS_PORTAL_FRAME_SELECTOR), page]) {
    const close = resolveRecipe(root, NEW_KRONOS_SEARCH_CLOSE_BUTTON);
    assertCurrent();
    if (await close.count() !== 1) continue;
    assertCurrent();
    await close.click({ timeout: CONTROL_TIMEOUT_MS });
    assertCurrent();
    recordBrowserAction("clicked", NEW_KRONOS_SEARCH_CLOSE_BUTTON);
    return;
  }
  assertCurrent();
};

async function submitQuery(visit: KronosVisit, input: SearchInput) {
  const { assertCurrent, clock, page } = visit;
  assertCurrent();
  await closeSearchPanel(visit);

  assertCurrent();
  const openButton = await exactlyOne(assertCurrent, clock, page, NEW_KRONOS_SEARCH_OPEN_BUTTON);
  assertCurrent();
  await openButton.click({ timeout: CONTROL_TIMEOUT_MS });
  assertCurrent();
  recordBrowserAction("clicked", NEW_KRONOS_SEARCH_OPEN_BUTTON);

  assertCurrent();
  const { root, context } = await resolvePanelRoot(visit, NEW_KRONOS_SEARCH_QUERY_FIELD);
  assertCurrent();
  const queryField = await exactlyOne(assertCurrent, clock, root, NEW_KRONOS_SEARCH_QUERY_FIELD);
  assertCurrent();
  await queryField.fill(input.employeeId, { timeout: CONTROL_TIMEOUT_MS });
  assertCurrent();
  recordBrowserAction("typed", NEW_KRONOS_SEARCH_QUERY_FIELD, input.employeeId);
  assertCurrent();
  const submit = await exactlyOne(assertCurrent, clock, root, NEW_KRONOS_SEARCH_SUBMIT_BUTTON);
  assertCurrent();
  await submit.click({ timeout: CONTROL_TIMEOUT_MS });
  assertCurrent();
  recordBrowserAction("clicked", NEW_KRONOS_SEARCH_SUBMIT_BUTTON);
  return context;
}

async function pollSearch(visit: KronosVisit, input: SearchInput) {
  const { assertCurrent, clock, page } = visit;
  const roots: PanelRoot[] = [page.frameLocator(NEW_KRONOS_PORTAL_FRAME_SELECTOR), page];
  let sentinelStreak = 0;
  const render: { pending: readonly SlatRenderFact[] | null } = { pending: null };
  assertCurrent();
  const outcome = await pollUntil(clock, input.searchTimeoutMs, async () => {
    render.pending = null;
    for (const candidateRoot of roots) {
      assertCurrent();
      if (await resolveRecipe(candidateRoot, NEW_KRONOS_SEARCH_RESULT_SLAT).count() === 0) continue;
      assertCurrent();
      const slats = await readSlatFacts(visit, candidateRoot);
      const verdict = judgeSearchRender(slats);
      if (verdict === "results") {
        assertCurrent();
        return { kind: "results" as const, root: candidateRoot, slats };
      }
      if (verdict === "hydrating") {
        sentinelStreak = 0;
        render.pending = slats;
        assertCurrent();
        return null;
      }
    }
    for (const candidateRoot of roots) {
      assertCurrent();
      if (await resolveRecipe(candidateRoot, NEW_KRONOS_SEARCH_NO_RESULTS_TEXT).count() > 0) {
        sentinelStreak++;
        assertCurrent();
        return sentinelStreak >= NO_RESULTS_STABLE_POLLS
          ? { kind: "sentinel" as const, root: candidateRoot }
          : null;
      }
    }

    sentinelStreak = 0;
    assertCurrent();
    return null;
  });
  return { outcome, hydratingAtLastPoll: render.pending };
}

async function selectCandidate(visit: KronosVisit, input: SearchInput, resultRoot: PanelRoot, index: number) {
  const { assertCurrent, clock } = visit;
  const checkbox = resolveRecipe(resultRoot, NEW_KRONOS_SEARCH_RESULT_SLAT)
    .nth(index)
    .getByRole("checkbox", { name: "Select Item", exact: true });
  assertCurrent();
  await checkbox.check({ timeout: CONTROL_TIMEOUT_MS });
  assertCurrent();
  recordBrowserAction("checked", NEW_KRONOS_SEARCH_RESULT_SLAT);

  assertCurrent();
  const enabled = await pollUntil(clock, SELECTION_TIMEOUT_MS, async () => {
    const goTo = resolveRecipe(resultRoot, NEW_KRONOS_SEARCH_GO_TO_BUTTON);
    assertCurrent();
    if (await goTo.count() !== 1) {
      assertCurrent();
      return null;
    }
    assertCurrent();
    const result = await goTo.isEnabled() ? true : null;
    assertCurrent();
    return result;
  });
  if (enabled.value === null) {
    throw new NewKronosDriverError(
      `Employee Search selected ${directIdentifierDisplay(input.employeeId)} but the Go To control never became enabled within `
      + `${String(SELECTION_TIMEOUT_MS)}ms — no slat is registered, so the timecard cannot be opened`,
    );
  }
  assertCurrent();
  const afterSelect = await readCounters(visit, resultRoot);
  if (afterSelect.selected === null) {
    throw new NewKronosDriverError(
      `the Employee Search panel rendered no "Selected [N]" counter after checking ${directIdentifierDisplay(input.employeeId)} — `
      + "the selection cannot be proved, and Go To being enabled alone is not the count",
    );
  }
  const selectedCount = afterSelect.selected;
  if (selectedCount < 1) {
    throw new NewKronosDriverError(
      `Employee Search reports Selected [${String(selectedCount)}] after checking ${directIdentifierDisplay(input.employeeId)} — `
      + "the selection did not register",
    );
  }
  return selectedCount;
}

type SearchInput = Readonly<{ employeeId: string; searchTimeoutMs: number }>;

async function resolveCandidates(visit: KronosVisit, input: SearchInput, context: PanelContext, result: { root: PanelRoot; slats: readonly SlatRenderFact[] }) {
  const { assertCurrent, nowIso } = visit;
  const resultRoot = result.root;
  const candidates = candidatesFrom(result.slats);
  assertCurrent();
  const counters = await readCounters(visit, resultRoot);
  if (counters.total === null) {
    throw new NewKronosDriverError(
      `the Employee Search panel rendered ${String(candidates.length)} result row(s) but no "Total [N]" `
      + "counter — refusing to substitute the rendered count for WFD's own, because a virtualized or "
      + "paged result set would make them disagree",
    );
  }
  const totalCount = counters.total;
  if (candidates.length !== totalCount) {
    throw new NewKronosDriverError(
      `the Employee Search panel rendered ${String(candidates.length)} candidate(s) against Total [${String(totalCount)}] — `
      + "the result set is incomplete, so neither a match nor employee absence can be established",
    );
  }
  const matched = candidates.find(({ employeeId }) => employeeId === input.employeeId);
  if (matched === undefined) {
    assertCurrent();
    return NewKronosSearchReadSchema.parse({
      state: "no-match",
      query: input.employeeId,
      totalCount,
      candidates,
      panelContext: context,
      observedAt: nowIso(),
    });
  }
  const selectedCount = await selectCandidate(visit, input, resultRoot, candidates.indexOf(matched));
  assertCurrent();
  return NewKronosSearchReadSchema.parse({
    state: "resolved",
    query: input.employeeId,
    totalCount,
    candidates,
    matched,
    selectedCount,
    panelContext: context,
    observedAt: nowIso(),
  });
}

export async function searchEmployee(visit: KronosVisit, input: SearchInput): Promise<NewKronosSearchRead> {
  const { assertCurrent, nowIso } = visit;
  const context = await submitQuery(visit, input);
  const { outcome, hydratingAtLastPoll } = await pollSearch(visit, input);
  if (outcome.value === null && hydratingAtLastPoll !== null) {
    const stuck: readonly SlatRenderFact[] = hydratingAtLastPoll;
    const incomplete = stuck.filter((slat) => !slatRenderComplete(slat));
    throw new NewKronosDriverError(
      `the Employee Search rendered ${String(stuck.length)} result row(s) but ${String(incomplete.length)} of them `
      + `never completed the identity render (the ${NEW_KRONOS_SLAT_TABULAR_DATA_SELECTOR} card and its interpolated `
      + `text) within ${String(outcome.waitedMs)}ms — last observed ${JSON.stringify(incomplete.map((slat) => slat.label))}; `
      + "refusing to read rows whose subjects are unknown",
    );
  }

  if (outcome.value === null) {

    assertCurrent();
    return NewKronosSearchReadSchema.parse({
      state: "no-signal",
      query: input.employeeId,
      reason: "neither an Employee Search result row nor WFD's own "
        + `"${NEW_KRONOS_NO_RESULTS_SENTINEL}" sentinel surfaced in either render context `
        + "— the search did not answer",
      waitedMs: outcome.waitedMs,
      observedAt: nowIso(),
    });
  }

  if (outcome.value.kind === "sentinel") {
    assertCurrent();
    return NewKronosSearchReadSchema.parse({
      state: "no-results",
      query: input.employeeId,
      sentinel: NEW_KRONOS_NO_RESULTS_SENTINEL,
      panelContext: context,
      observedAt: nowIso(),
    });
  }
  return resolveCandidates(visit, input, context, outcome.value);
}
