// @vitest-environment jsdom
import { it, vi } from "vitest";
import assert_m0 from 'node:assert/strict';
import { act as act_m0,createElement as createElement_m0,useState } from 'react';
import { createRoot as createRoot_m0 } from 'react-dom/client';
import { afterEach as afterEach_m0,beforeEach as beforeEach_m0,describe as describe_m0,it as it_m0 } from 'vitest';
import { type ActivityBrowse as ActivityBrowse_m0 } from '../../../../src/dashboard/surfaces/activity/activity-drilldown-model.js';
import { ActivityDrilldown as ActivityDrilldown_m0 } from '../../../../src/dashboard/surfaces/activity/activity-drilldown.js';
import { DashboardClientError } from '../../../../src/dashboard/client/errors.js';
import { browseFailure } from '../../../../src/dashboard/state/activity-browse.js';
import { ACTIVITY_SAMPLE_RANGE as ACTIVITY_SAMPLE_RANGE_m0,activitySample as activitySample_m0 } from '../../../support/fixtures/dashboard/activity-sample.js';
import assert_m1 from 'node:assert/strict';
import { act as act_m1,createElement as createElement_m1 } from 'react';
import { createRoot as createRoot_m1 } from 'react-dom/client';
import { it as it_m1 } from 'vitest';
import { ActivityBreadcrumbs as ActivityBreadcrumbs_m1 } from '../../../../src/dashboard/surfaces/activity/activity-drilldown.js';
import { ACTIVITY_SAMPLE_RANGE as ACTIVITY_SAMPLE_RANGE_m1,activitySample as activitySample_m1 } from '../../../support/fixtures/dashboard/activity-sample.js';
import { ViewNavigationContext, type ViewRoute } from '../../../../src/dashboard/app/navigation/view-route-model.js';
import { type WorkflowSourcePolicy } from '../../../../src/dashboard/app/workflow-sources.js';
import { type ActivityClient } from '../../../../src/dashboard/state/activity-wiring-adapter.js';
import { ActivityReport } from '../../../../src/dashboard/surfaces/activity/activity.js';
import { QueueSurfaceWireSchema } from '../../../../src/models/dashboard/projection.js';
import { RunDetailSectionResponseSchema, RunDetailWireSchema } from '../../../../src/models/dashboard/run-detail.js';
import { FIXTURE_DAY_WIRE, FIXTURE_IDS, FIXTURE_RUN_DETAILS } from '../../../support/fixtures/dashboard/fixture-day.js';
import { clientOf, selection as populationOf } from '../../../support/helpers/dashboard/activity-wiring-fixtures.js';


{


const _beforeEachFixture0 = () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
};
const _afterEachFixture1 = () => vi.unstubAllGlobals();

function report(scenario: 'normal' | 'incomplete' | 'empty' = 'normal') {
  const data = activitySample_m0(ACTIVITY_SAMPLE_RANGE_m0, scenario);
  assert_m0.equal(data.state, 'loaded');
  if (data.state !== 'loaded' || !data.report.runs) throw new Error('activity-test-records-missing');
  return { ...data.report, runs: data.report.runs };
}

it("returns focus after a repeated Runs refusal only while the heading owns focus", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const outside = document.body.appendChild(document.createElement("button"));
  const root = createRoot_m0(host);
  const value = report();
  const onRetry = vi.fn();
  const selection: ActivityBrowse_m0 = { metric: "failed", page: 0 };
  const render = (pending: boolean) => act_m0(async () => root.render(createElement_m0(ActivityDrilldown_m0, {
    report: value, selection, onSelection() {}, onRetry, pending, children: null,
    browse: pending ? undefined : { state: "unavailable", reason: "Synthetic browse refusal" },
  })));
  const retry = () => [...host.querySelectorAll("button")].find(button => button.textContent === "Retry");
  try {
    await render(false);
    const heading = host.querySelector("h2");
    const action = retry();
    assert_m0(heading && action);
    await act_m0(async () => {
      action.focus();
      action.click();
    });
    assert_m0.equal(onRetry.mock.calls.length, 1);
    assert_m0.equal(document.activeElement === heading, true);
    await render(true);
    assert_m0.equal(action.isConnected, false);
    await render(false);
    const repeated = retry();
    assert_m0(repeated);
    assert_m0.equal(document.activeElement === repeated, true);
    await act_m0(async () => repeated.click());
    assert_m0.equal(onRetry.mock.calls.length, 2);
    assert_m0.equal(document.activeElement === heading, true);
    await render(true);
    outside.focus();
    await render(false);
    assert_m0(retry());
    assert_m0.equal(document.activeElement === outside, true);
  } finally {
    await act_m0(async () => root.unmount());
    host.remove();
    outside.remove();
    vi.unstubAllGlobals();
  }
});

describe_m0('Activity drilldown records and navigation', () => {
beforeEach_m0(_beforeEachFixture0);
afterEach_m0(_afterEachFixture1);

  it_m0.each([['the sample report', false], ['a served refusal', true]] as const)('offers no Retry for a page outside the result in %s, and keeps it for other failures', async (_source, served) => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot_m0(host);
    const failure = (code: string) => browseFailure(new DashboardClientError({ kind: 'http', status: 409, code, message: 'Synthetic refusal' }));
    const show = async (selection: ActivityBrowse_m0, code: string) => {
      await act_m0(async () => root.render(createElement_m0(ActivityDrilldown_m0, { report: report(), selection, onSelection() {}, onRetry() {}, children: null,
        ...(served ? { browse: failure(code) } : {}) })));
      return [host.querySelector('[role="alert"] span')?.textContent, [...host.querySelectorAll('[role="alert"] button')].map(button => button.textContent)];
    };
    try {
      assert_m0.deepEqual(await show({ metric: 'completed', page: 99 }, 'ACTIVITY_POPULATION_PAGE_UNAVAILABLE'),
        ['This list is gone', ['Back to Analytics']]);
      assert_m0.deepEqual(await show({ metric: 'completed', page: 0, run: 'nowhere' }, 'ACTIVITY_POPULATION_RUN_UNAVAILABLE'),
        ['This run is not part of the selected Analytics result', ['Retry']]);
    } finally {
      await act_m0(async () => root.unmount());
      host.remove();
    }
  });

  it_m0.each([
    ['completed', 'completed', 'No data to show'], ['failed', 'failed', 'No data to show'],
    ['outstanding', 'running', 'No data to show yet'], ['outstanding', 'waiting', 'No data to show yet'],
  ] as const)('opens a %s run with status %s and no values on "%s", with its logs one press away', async (metric, status, title) => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot_m0(host);
    const value = report();
    const run = value.runs.find(row => row.status === status);
    assert_m0(run);
    const runs = value.runs.map(row => row === run ? { ...row, steps: [], timeline: [] } : row);
    try {
      await act_m0(async () => root.render(createElement_m0(ActivityDrilldown_m0, {
        report: { ...value, runs }, selection: { metric, page: 0, run: run.id }, onSelection() {}, children: null })));
      assert_m0.equal(host.querySelector('[aria-label="Run data"]')?.textContent, title);
      const open = host.querySelector<HTMLButtonElement>('button[aria-label="View logs"]');
      assert_m0(open);
      await act_m0(async () => open.click());
      assert_m0.equal(host.querySelector('[aria-label="Run data"]') === null, true);
      assert_m0.equal(host.querySelector('button[aria-label="View data"]') === open, true);
    } finally {
      await act_m0(async () => root.unmount());
      host.remove();
    }
  });

  it_m0('names the chosen workflow and only repeats facts that vary within the selected scope', async () => {
    const host = document.createElement('div'); document.body.append(host);
    const root = createRoot_m0(host);
    const value = report(); const onSelection = vi.fn();
    const cases: readonly { selection: ActivityBrowse_m0; title: string; columns: readonly string[] }[] = [
      { selection: { metric: 'timed', workflow: 'sample-separations', page: 0 }, title: 'Separations run times', columns: ['Name', 'Duration'] },
      { selection: { metric: 'completed', page: 0 }, title: 'Done runs', columns: ['Name', 'Workflow', 'Duration'] },
      { selection: { metric: 'failed', page: 0 }, title: 'Failed runs', columns: ['Name', 'Workflow', 'Duration'] },
      { selection: { metric: 'outstanding', page: 0 }, title: 'Outstanding runs', columns: ['Name', 'Workflow', 'Status', 'Duration'] },
    ];
    try {
      for (const scenario of cases) {
        await act_m0(async () => root.render(createElement_m0(ActivityDrilldown_m0, { report: value, selection: scenario.selection, onSelection, children: null })));
        assert_m0.equal(host.querySelector('h2')?.textContent, scenario.title);
        const table = host.querySelector('table'); assert_m0(table);
        assert_m0.equal(table.getAttribute('aria-label'), scenario.title);
        assert_m0.deepEqual([...table.querySelectorAll('th')].map(cell => cell.textContent), scenario.columns);
        assert_m0([...table.querySelectorAll('tbody tr')].every(row => row.children.length === scenario.columns.length));
        if (scenario.selection.metric === 'timed') {
          assert_m0.match(host.textContent ?? '', /24 done runs with recorded duration/);
          assert_m0.doesNotMatch(table.textContent ?? '', /Separations|Done/);
          const run = value.runs.find(row => row.workflowId === 'sample-separations' && row.status === 'completed' && row.seconds !== null);
          const link = table.querySelector<HTMLAnchorElement>('tbody a[aria-label^="Open run for"]');
          assert_m0(run && link);
          assert_m0.equal(link.getAttribute('aria-label'), `Open run for ${run.subject}, ${run.displayId}`);
          await act_m0(async () => link.click());
          assert_m0.deepEqual(onSelection.mock.calls[0], [{ ...scenario.selection, run: run.id }]);
        }
        if (scenario.selection.metric === 'outstanding') {
          assert_m0.match(table.textContent ?? '', /Running/); assert_m0.match(table.textContent ?? '', /Review/);
        }
      }
    } finally { await act_m0(async () => root.unmount()); host.remove(); }
  });
});
}

{


const _beforeEachFixture0 = () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
};
const _afterEachFixture1 = () => vi.unstubAllGlobals();

it_m1('returns from exact Analytics logs to the same filtered page, or directly to the overview', async () => {
try {
_beforeEachFixture0();

  const data = activitySample_m1(ACTIVITY_SAMPLE_RANGE_m1, 'normal'); assert_m1.equal(data.state, 'loaded');
  if (data.state !== 'loaded' || !data.report.runs) throw new Error('breadcrumb-test-report-missing');
  const run = data.report.runs.filter(row => row.status === 'completed' && row.workflowId === 'sample-separations' && row.seconds !== null)[20];
  assert_m1(run);
  const selection = { metric: 'timed' as const, workflow: run.workflowId, page: 1, run: run.id };
  const onSelection = vi.fn();
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot_m1(host);
  try {
    await act_m1(async () => root.render(createElement_m1(ActivityBreadcrumbs_m1, { report: data.report, selection, onSelection })));
    const nav = host.querySelector('nav[aria-label="Analytics breadcrumbs"]'); assert_m1(nav);
    assert_m1.equal(nav.querySelector('[aria-current="page"]')?.textContent, run.subject);
    const parents = [...nav.querySelectorAll('button')];
    await act_m1(async () => parents[1].click());
    assert_m1.deepEqual(onSelection.mock.calls[0], [{ ...selection, run: undefined }]);
    await act_m1(async () => parents[0].click());
    assert_m1.deepEqual(onSelection.mock.calls[1], [null]);
  } finally { await act_m1(async () => root.unmount()); host.remove(); }

} finally {
_afterEachFixture1();
}
});
}

const SERVED_FACTS = { state: 'present', value: [{ label: 'Document', value: 'T00000001' }] } as const;
const WITHHELD_FACTS = { state: 'absent', reason: 'Synthetic withheld reason' } as const;
const PEER_FACTS = { state: 'present', value: [{ label: 'Document', value: 'T00000002' }] } as const;

function analyticsRunClient(selected: ReturnType<typeof populationOf>, facts: typeof SERVED_FACTS | typeof WITHHELD_FACTS): ActivityClient {
  const [run] = selected.population;
  const peer = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.runId === FIXTURE_IDS.doneRun);
  assert_m0(run && peer);
  const row = QueueSurfaceWireSchema.parse({ ...peer, runId: run.runId, workflowId: run.workflowId, facts });
  const detail = FIXTURE_RUN_DETAILS[FIXTURE_IDS.doneRun];
  return { ...clientOf(selected),
    dashboardDay: vi.fn(async () => ({ ...FIXTURE_DAY_WIRE, queueSurfaces: [QueueSurfaceWireSchema.parse({ ...peer, facts: PEER_FACTS }), row] })),
    runDetail: vi.fn(async () => RunDetailWireSchema.parse({
      ...detail, runId: row.runId, rowRevision: row.rowRevision, availableSections: ['logs'], captures: undefined, timeline: { events: [], steps: [] },
      header: { ...detail.header, runId: row.runId, attempt: row.attempt, traceId: row.traceId, workflowId: row.workflowId },
    })),
    runSection: vi.fn<ActivityClient['runSection']>(async runId => RunDetailSectionResponseSchema.parse({ section: 'logs',
      payload: { runId, rows: [], notes: [], nextCursor: { state: 'absent', reason: 'end-of-page' } },
    })),
  };
}

async function assertAnalyticsRunData(facts: typeof SERVED_FACTS | typeof WITHHELD_FACTS, workflowSources: WorkflowSourcePolicy, text: string) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const selected = populationOf([{ status: 'done' }]);
  const [run] = selected.population;
  assert_m0(run);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot_m0(host);
  try {
    await act_m0(async () => root.render(createElement_m0(ViewNavigationContext.Provider, {
      value: { view: { activityBrowse: { metric: 'completed', page: 0, run: run.runId } }, start: false, setStart() {}, update() {} },
    }, createElement_m0(ActivityReport, {
      client: analyticsRunClient(selected, facts), range: `${selected.report.from}..${selected.report.to}`, today: selected.report.to, onRange() {}, workflowSources,
    }))));
    assert_m0.equal(host.querySelector('[aria-label="Run data"]')?.textContent, text);
  } finally {
    await act_m0(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
}

it.each([
  ['its served key facts', SERVED_FACTS, { fixture: 'served' }, 'Key factsDocumentT00000001'],
  ['its served key facts while the workflow is unavailable', SERVED_FACTS, {}, 'Key factsDocumentT00000001'],
  ['unavailable key facts while the workflow is unavailable', WITHHELD_FACTS, {}, 'Key facts unavailable'],
] as const)('opens an Analytics run showing %s', async (_state, facts, workflowSources, text) => {
  await assertAnalyticsRunData(facts, workflowSources, text);
});

it('opens an Analytics run without key facts on no data while its workflow is served', async () => {
  await assertAnalyticsRunData(WITHHELD_FACTS, { fixture: 'served' }, 'No data to show');
});

it('keeps keyboard focus on the run list breadcrumb when the opened run finishes loading and names its workflow', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const selected = populationOf([{ status: 'done' }, { status: 'failed' }]);
  const [run, failed] = selected.population;
  assert_m0(run && failed);
  const client = analyticsRunClient(selected, SERVED_FACTS);
  const detail = await client.runDetail(run.runId);
  const held = Promise.withResolvers<typeof detail>();
  vi.mocked(client.runDetail).mockClear().mockReturnValueOnce(held.promise);
  const list = { metric: 'completed', workflow: run.workflowId, page: 0 } as const;
  const failedList = { ...list, metric: 'failed' } as const;
  const workflowSources = { fixture: 'served' } as const;
  const routes: ViewRoute['activityBrowse'][] = [];
  function Report() {
    const [view, setView] = useState<ViewRoute>({ activityBrowse: list });
    return createElement_m0(ViewNavigationContext.Provider, { value: { view, start: false, setStart() {}, update: patch => {
      routes.push(patch.activityBrowse);
      setView(current => ({ ...current, ...patch }));
    } } }, createElement_m0('button', { 'aria-label': 'Jump in history', onClick: () => setView({ activityBrowse: { ...failedList, run: failed.runId } }) }),
      createElement_m0(ActivityReport, {
        client, range: `${selected.report.from}..${selected.report.to}`, today: selected.report.to, onRange() {}, workflowSources,
      }));
  }
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot_m0(host);
  const parents = () => [...host.querySelectorAll<HTMLButtonElement>('nav[aria-label="Analytics breadcrumbs"] button')];
  const page = () => host.querySelector('nav[aria-label="Analytics breadcrumbs"] [aria-current="page"]')?.textContent;
  const openRun = async () => {
    const row = host.querySelector<HTMLAnchorElement>('a[aria-label^="Open run for"]');
    assert_m0(row);
    await act_m0(async () => row.click());
  };
  try {
    await act_m0(async () => root.render(createElement_m0(Report)));
    await openRun();
    assert_m0.equal(vi.mocked(client.runDetail).mock.calls.length, 1);
    assert_m0(host.querySelector('[aria-label="Loading Analytics runs"][aria-busy="true"]'));
    assert_m0.deepEqual(parents().map(parent => parent.textContent), ['Analytics', 'Done runs']);
    assert_m0.equal(page(), 'Logs');
    const [, runList] = parents();
    runList.focus();
    assert_m0.equal(document.activeElement === runList, true);
    await act_m0(async () => held.resolve(detail));
    assert_m0(host.querySelector('section[aria-label="Selected run logs"]'));
    assert_m0.deepEqual(parents().map(parent => parent.textContent), ['Analytics', 'Unavailable workflow · done runs']);
    assert_m0.equal(page(), run.title);
    assert_m0.equal(document.activeElement === parents()[1], true, 'focus stays on the run list breadcrumb');
    assert_m0.equal(parents()[1] === runList, true);
    await act_m0(async () => runList.click());
    assert_m0.deepEqual(routes, [{ ...list, run: run.runId }, { ...list, run: undefined }]);
    assert_m0.equal(host.querySelector('section[aria-label="Selected run logs"]') === null, true);
    assert_m0.equal(page(), 'Unavailable workflow · done runs');
    await openRun();
    const [overview, doneList] = parents();
    vi.mocked(client.readActivityPopulation).mockReturnValueOnce(new Promise(() => {}));
    await act_m0(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Jump in history"]')?.click());
    assert_m0.deepEqual(parents().map(parent => parent.textContent), ['Analytics', 'Failed runs']);
    assert_m0.equal(parents()[0] === overview, true);
    assert_m0.equal(doneList.isConnected, false, 'another list gets its own breadcrumb');
    await act_m0(async () => parents()[1].click());
    assert_m0.deepEqual(routes.at(-1), { ...failedList, run: undefined });
  } finally {
    await act_m0(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
