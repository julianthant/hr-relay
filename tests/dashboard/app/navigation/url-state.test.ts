// @vitest-environment jsdom
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { resolveDateSelection, routeForDay, routeForStartedRun } from "../../../../src/dashboard/app/navigation/date-state-model.js";
import {
  activeTakeover,
  parseRoute,
  routeAdvancesHistory,
  routeForCrossDateSearchResult,
  routeToSearch,
  routeWithoutTakeovers,
  shellViewOf,
  type ActiveTakeover,
  type AppRouteState,
} from "../../../../src/dashboard/app/navigation/url-state.js";
import { parseViewRoute } from "../../../../src/dashboard/app/navigation/view-route-model.js";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { SETTINGS_KEYBOARD_SECTION_ID } from "../../../../src/dashboard/surfaces/settings/settings-model.js";
import { SettingsPage } from "../../../../src/dashboard/surfaces/settings/settings.js";
import { SHELL_VIEWS, type ShellViewSelection } from "../../../../src/dashboard/surfaces/shell/top-bar-model.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const stubActivityGlobals = () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
};

const resetExplorerDocument = () => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
};

describe('Activity drilldown records and navigation', () => {
beforeEach(stubActivityGlobals);
afterEach(() => vi.unstubAllGlobals());

  it("round trips independent calendar choices and a public drill origin without snapshot or search data", () => {
    const activityPeriods = { workflows: "2026-03-01..2026-03-31", assistant: "" };
    const activityOrigin = { section: "Workflows", period: activityPeriods.workflows } as const;
    const activityBrowse = { metric: "completed", page: 0 } as const;
    const view = { activityPeriods, activityOrigin, activityBrowse };
    const search = routeToSearch({ start: false, activity: "", view });
    assert.deepEqual(parseRoute(search).view, view);
    for (const workflows of ["2026-02-29..2026-03-01", "2026-03-02..2026-03-01", "invalid"]) {
      assert.equal(parseViewRoute(JSON.stringify({ activityPeriods: { ...activityPeriods, workflows } })), null);
    }
    for (const extra of [{ section: "Assistant" }, { period: "" }, { snapshot: "private" }, { query: "private" }]) {
      assert.equal(parseViewRoute(JSON.stringify({ ...view, activityOrigin: { ...activityOrigin, ...extra } })), null);
    }
  });

  it('bounds and validates public Activity coordinates in the existing history schema', () => {
    const browse = { metric: 'timed', workflow: 'sample-separations', page: 1, run: 'activity-sample-4', sort: { column: 'duration', direction: 'descending' }, query: 'Jordan' } as const;
    const { query, ...publicBrowse } = browse;
    assert.deepEqual(parseViewRoute(JSON.stringify({ activityBrowse: browse })), { activityBrowse: publicBrowse });
    for (const invalid of [{ ...browse, metric: 'all' }, { ...browse, page: -1 }, { ...browse, subject: 'private draft' },
      { ...browse, sort: { column: 'status', direction: 'ascending' } }, { ...browse, sort: { column: 'name', direction: 'random' } },
      { ...browse, sort: { column: 'duration', direction: 'ascending', subject: 'private draft' } }, { ...browse, query: 'a'.repeat(501) }]) assert.equal(parseViewRoute(JSON.stringify({ activityBrowse: invalid })), null);
    const fixture = parseRoute('?settings=activity&activityPreview=empty');
    assert.equal(fixture.view?.activityPreview, 'empty');
    assert.equal(parseRoute(routeToSearch({ ...fixture, view: { ...fixture.view, activityBrowse: browse } })).view?.activityPreview, 'empty');
    const address = routeToSearch({ ...fixture, view: { ...fixture.view, activityBrowse: browse } });
    assert.equal(decodeURIComponent(address).includes(query), false);
    assert.deepEqual(parseRoute(address).view?.activityBrowse, publicBrowse);
    assert.equal(parseRoute('?settings=activity&activityPreview=missing').viewInvalid, true);
  });
});

describe("a cross-date search result", () => {
  it("opens its exact run in its partition rather than the current day", () => {
    const next = routeForCrossDateSearchResult(
      {
        start: false,
        day: "2026-08-28",
        archive: "archive-run",
        archiveView: "runs",
        settings: "storage",
      },
      {
        runId: "3b8f0a1e-2c4d-4e6f-8a9b-0c1d2e3f4a5b",
        partitionDay: "2026-08-21",
      },
    );

    assert.equal(routeToSearch(next), "?day=2026-08-21&run=3b8f0a1e-2c4d-4e6f-8a9b-0c1d2e3f4a5b");
  });
});

const BASE = { start: false } as const;

const SEGMENT_OF = {
  settings: "none",
  archive: "none",
  explore: "explorer",
  activity: "activity",
  none: "queue",
} as const satisfies Record<ActiveTakeover, ShellViewSelection>;

describe("the Top Bar switcher's pressed segment", () => {
  it("presses nothing for every takeover the switcher does not name", () => {
    for (const [route, takeover] of [
      [{ ...BASE, settings: "storage" }, "settings"],
    ] as const) {
      assert.equal(activeTakeover(route), takeover);
      assert.equal(shellViewOf(activeTakeover(route)), "none", `${takeover} must press no segment`);
    }
  });

  it("presses the segment that owns the main region for the three it does name", () => {
    assert.equal(shellViewOf(activeTakeover({ ...BASE, archive: "index" })), "none", "the retired Archive notice has no switcher segment");
    assert.equal(shellViewOf(activeTakeover({ ...BASE, explore: "separations" })), "explorer");
    assert.equal(shellViewOf(activeTakeover({ ...BASE, activity: "" })), "activity");
  });

  it("presses Dashboard only when no takeover owns the main region", () => {
    assert.equal(shellViewOf(activeTakeover({ ...BASE, day: "2026-08-27" })), "queue");
  });

  it("follows the route's own precedence rather than a second copy of it", () => {

    assert.equal(shellViewOf(activeTakeover({ ...BASE, settings: "", archive: "index" })), "none");
    assert.equal(shellViewOf(activeTakeover({ ...BASE, archive: "index", explore: "separations" })), "none");
  });

  it("presses the segment its arm names, for every takeover in the union", () => {
    for (const [takeover, segment] of Object.entries(SEGMENT_OF) as readonly (readonly [
      ActiveTakeover,
      ShellViewSelection,
    ])[]) {
      assert.equal(shellViewOf(takeover), segment, `shellViewOf(${takeover}) pressed the wrong segment`);
      if (segment !== "none") {
        assert.ok(
          SHELL_VIEWS.includes(segment),
          `${takeover} names ${segment}, which the switcher draws no button for`,
        );
      }
    }
  });
});

describe("the explorer and catalog route keys", () => {
  it("round-trips both keys through the query string", () => {
    const route = parseRoute(
      "?day=2026-08-09&explore=person-lookup&settings=ui-catalog&catalog=kuali%20save",
    );
    assert.equal(route.explore, "person-lookup");
    assert.equal(
      routeToSearch(route),
      "?day=2026-08-09&explore=person-lookup&catalog=kuali+save&settings=ui-catalog",
    );
  });

  it("does not read the retired ?archive= address", () => {
    for (const search of ["?archive=", "?archive=index&archiveView=versions", "?archive=&archiveDashboard=2.0&archiveWorkflow=person-lookup&archiveBrowse=%7B"]) {
      const route = parseRoute(search);
      assert.deepEqual(route, { start: false });
      assert.equal(activeTakeover(route), "none");
    }
  });

  it("drops an empty explore value, because a workflow id is never blank", () => {
    assert.equal(parseRoute("?explore=").explore, undefined);
    assert.equal(activeTakeover(parseRoute("?explore=")), "none");
  });

  it("resolves ONE takeover when a link carries several", () => {
    assert.equal(activeTakeover(parseRoute("?intake=abc&explore=x&settings=ui-catalog")), "settings");
    assert.equal(activeTakeover(parseRoute("?intake=abc&explore=x")), "explore");
    assert.deepEqual(parseRoute("?intake=abc"), parseRoute(""));
    assert.equal(activeTakeover(parseRoute("?explore=x&catalog=y")), "explore");
    assert.equal(activeTakeover(parseRoute("?day=2026-08-09")), "none");
  });
});

describe("approved Explorer presentation", () => {
afterEach(resetExplorerDocument);

  it("uses the canonical Explorer route and ignores the retired preview switch", () => {
    const route = parseRoute("?explore=fixture");
    assert.deepEqual(parseRoute(routeToSearch(route)), route);
    assert.equal(routeWithoutTakeovers(route).explore, undefined);
    assert.deepEqual(parseRoute("?explore=fixture&explorerPreview=1"), route);
    assert.deepEqual(parseRoute("?explore=fixture&explorerPreview=invalid"), route);
    assert.equal(parseRoute("?explorerPreview=1").explore, undefined);
    assert.doesNotMatch(routeToSearch(route), /explorerPreview/);
  });
});

describe("Settings field search", () => {

  it("keeps exact targets subordinate to Settings in links, reloads and exits", () => {
    const route = parseRoute("?settings=performance&settingsTarget=ocr.backoffBaseMs");
    assert.equal(route.settingsTarget, "ocr.backoffBaseMs");
    assert.equal(routeToSearch(route), "?settings=performance&settingsTarget=ocr.backoffBaseMs");
    assert.equal(parseRoute("?settingsTarget=ocr.backoffBaseMs").settingsTarget, undefined);
    assert.equal(routeWithoutTakeovers(route).settingsTarget, undefined);
    assert.equal(parseRoute(`?settings=general&settingsTarget=${"a".repeat(201)}`).settingsTarget, undefined);
    assert.ok(!routeToSearch({ start: false, settingsTarget: "ocr.backoffBaseMs" }).includes("settingsTarget"));
  });

  it("marks Settings opened from a Run dialog Fix only while that dialog is open", () => {
    const route = parseRoute("?start=1&settings=account&settingsFrom=run");
    assert.equal(route.settingsFrom, "run");
    assert.equal(routeToSearch(route), "?start=1&settings=account&settingsFrom=run");
    assert.equal(parseRoute("?settings=account&settingsFrom=run").settingsFrom, undefined);
    assert.equal(parseRoute("?start=1&settings=account&settingsFrom=other").settingsFrom, undefined);
    assert.equal(routeWithoutTakeovers(route).settingsFrom, undefined);
    assert.equal(routeWithoutTakeovers(route).start, true, "leaving Settings returns to the open dialog");
  });
});

it("drops a run section the panel does not know", () => {
  assert.equal(parseRoute("?run=exact-run&section=nonsense").section, undefined);
  assert.equal(parseRoute("?run=exact-run&section=review").section, "review");
});

it("preserves raw invalid identities, refuses future links and accepts leap/empty historical dates", () => {
  for (const requested of ["2026-02-30", "2025-02-29", "tomorrow", ""]) {
    const route = parseRoute(`?day=${requested}&run=exact-run&section=receipt`);
    assert.equal(route.day, requested);
    assert.equal(route.run, "exact-run");
    assert.equal(resolveDateSelection(route.day, "2026-09-18").state, "invalid");
    assert.equal(parseRoute(routeToSearch(route)).day, requested);
    assert.deepEqual(routeForDay(route, undefined), { day: undefined, run: undefined, section: undefined, start: false });
  }
  assert.deepEqual(resolveDateSelection("2026-09-19", "2026-09-18"), { state: "invalid", requested: "2026-09-19", reason: "future" });
  for (const day of ["2024-02-29", "2025-12-31", "2026-01-01"]) {
    assert.deepEqual(resolveDateSelection(day, "2026-09-18"), { state: "valid", day, followToday: false });
  }
  const route = parseRoute("?day=2024-02-29&run=a");
  assert.equal(routeForDay(route, "2024-02-29"), route);
  assert.equal(routeAdvancesHistory(route, routeToSearch(route)), false);
});

it("opens today's queue after a start, clearing an older run and takeover", () => {
  const route = parseRoute("?day=2026-09-28&run=older-run&section=logs&start=1");
  const next = routeForStartedRun(route);
  assert.equal(next.day, undefined);
  assert.equal(next.run, undefined);
  assert.equal(next.section, undefined);
  assert.equal(next.archive, undefined);
  assert.equal(next.start, true);
});

const STATIC_SETTINGS_CLIENT = {} as DashboardClient;

describe("the settings route", () => {
  it("carries an EMPTY value, because that is the page's first section", () => {
    const route = parseRoute("?settings=");
    assert.equal(route.settings, "");
    assert.equal(activeTakeover(route), "settings");
    assert.equal(routeToSearch(route), "?settings=");
  });

  it("carries a named section both ways", () => {
    const route = parseRoute("?settings=keyboard");
    assert.equal(route.settings, SETTINGS_KEYBOARD_SECTION_ID);
    assert.equal(routeToSearch(route), "?settings=keyboard");
  });

  it("is absent when the key is absent, and then owns nothing", () => {
    const route = parseRoute("?day=2026-08-26");
    assert.equal(route.settings, undefined);
    assert.equal(activeTakeover(route), "none");
    assert.equal(routeToSearch(route), "?day=2026-08-26");
  });

  it("OUTRANKS every other takeover key", () => {

    const layered: AppRouteState = {
      start: false,
      settings: "",
      archive: "",
      activity: "",
      explore: "person-lookup",
      catalog: "",
    };
    assert.equal(activeTakeover(layered), "settings");
    const { settings: _dropped, ...withoutSettings } = layered;
    assert.equal(activeTakeover(withoutSettings), "archive");
  });
});

describe("history push on re-press (unit F4b finding 2)", () => {
  const base: AppRouteState = {
    start: false,
    settings: "",
    archive: undefined,
    activity: undefined,
    explore: undefined,
    catalog: undefined,
  };

  it("does NOT advance history when the next route serialises to the current search", () => {

    assert.equal(routeAdvancesHistory(base, routeToSearch(base)), false);
  });

  it("DOES advance history when the next route is a different place", () => {
    const toKeyboard: AppRouteState = { ...base, settings: SETTINGS_KEYBOARD_SECTION_ID };
    assert.equal(routeAdvancesHistory(toKeyboard, routeToSearch(base)), true);
  });

  it("advances on the very first navigation, from an unrelated current search", () => {
    assert.equal(routeAdvancesHistory(base, "?day=2026-08-26"), true);
  });
});

describe("the settings nav renders real navigation, not buttons (unit F4b finding 4)", () => {
  const markup = renderToStaticMarkup(createElement(DashboardClientProvider, {
    client: STATIC_SETTINGS_CLIENT,
    children: createElement(SettingsPage, {
      navigation: { section: SETTINGS_KEYBOARD_SECTION_ID, onClose: () => undefined, onSection: () => undefined },
      profile: { actorId: "local-operator", profileName: "Synthetic Operator", descriptorFingerprint: "a".repeat(64) },
    }),
  }));

  it("renders no plain <button> for a nav entry any more", () => {
    assert.ok(!/<button[^>]*aria-current/u.test(markup), markup);
  });
});

it("round trips HUB onboarding and mock setup through the one URL owner", () => {
  for (const retired of ["login", "signup", "setup"]) assert.deepEqual(parseRoute("?onboarding=" + retired), { start: false });
  for (const onboarding of ["duo", "ready"] as const) {
    const route = { start: false, onboarding };
    assert.deepEqual(parseRoute(routeToSearch(route)), route);
  }
  for (const onboardingSetup of ["fast", "duo"] as const) {
    const route = { start: false, onboardingSetup };
    assert.deepEqual(parseRoute(routeToSearch(route)), route);
  }
  assert.equal(parseRoute("?onboarding=unknown").viewInvalid, true);
  assert.equal(parseRoute("?onboardingSetup=unknown").viewInvalid, true);
});
