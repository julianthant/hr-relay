// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act,createElement,useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot,type Root } from 'react-dom/client';
import { afterEach,describe,it } from 'vitest';
import { useRoute, type NativeRouteHistory } from '../../../../src/dashboard/app/navigation/route-history-model.js';
import type { AppRouteState } from '../../../../src/dashboard/app/navigation/url-state.js';
import { ViewNavigationProvider } from '../../../../src/dashboard/app/navigation/view-navigation.js';
import { ViewRouteSchema,type RouteSetter } from '../../../../src/dashboard/app/navigation/view-route-model.js';
import { useRunLaunch } from '../../../../src/dashboard/surfaces/run-start/run-launch-model.js';
import { RUN_START_DOOR_ID } from '../../../../src/dashboard/app/dashboard-app-model.js';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); });

const RAW = { runId: '00000000-0004-4000-8000-000000000004', expectedVersion: 4, label: 'EID 10555001', traceId: 'pl-090404-0004' };
const sourceOf = (raw: typeof RAW) => { const source = ViewRouteSchema.parse({ launchRerun: raw }).launchRerun; assert.ok(source); return source; };
const SOURCE = sourceOf(RAW);

describe('rerun close focus', () => {
  async function assertCloseFocus(condition: 'available' | 'disabled' | 'removed' | 'unfocusable', doorPresent: boolean, landing: 'opener' | 'door' | 'main') {
    let controller: ReturnType<typeof useRunLaunch> | undefined;
    function Probe() {
      controller = useRunLaunch(false, 'main');
      return null;
    }
    const host = document.createElement('div');
    const main = document.createElement('main');
    main.id = 'main';
    main.tabIndex = -1;
    const door = document.createElement('button');
    door.id = RUN_START_DOOR_ID;
    const opener = document.createElement(condition === 'unfocusable' ? 'div' : 'button');
    opener.tabIndex = 0;
    const dialog = document.createElement('div');
    dialog.tabIndex = -1;
    document.body.append(host, main, opener, dialog);
    if (doorPresent) document.body.append(door);
    root = createRoot(host);
    await act(async () => root?.render(createElement(Probe)));
    opener.focus();
    assert.equal(document.activeElement === opener, true);
    await act(async () => controller?.openRerun(SOURCE));
    assert.equal(controller?.open, true);
    assert.equal(controller?.rerunInOneClick, false);
    dialog.focus();
    assert.equal(document.activeElement === dialog, true);
    if (condition === 'disabled') opener.setAttribute('disabled', '');
    if (condition === 'removed') opener.remove();
    if (condition === 'unfocusable') opener.removeAttribute('tabindex');
    await act(async () => controller?.setOpen(false));
    assert.equal(controller?.open, false);
    dialog.remove();
    const event = new Event('closeAutoFocus', { cancelable: true });
    controller?.closeFocus(event);
    assert.equal(event.defaultPrevented, true);
    assert.equal(document.activeElement === { opener, door, main }[landing], true);
  }

  it.each([
    ['disabled', true, 'door'],
    ['unfocusable', true, 'door'],
    ['disabled', false, 'main'],
  ] as const)('restores focus for a %s opener with door present %s to %s', assertCloseFocus);

  it.each([
    ['available', true, 'opener'],
    ['removed', true, 'door'],
  ] as const)('preserves focus recovery for a %s opener with door present %s to %s', assertCloseFocus);
});

describe('served rerun launch source identity', () => {
  it('keeps correction text local to the exact source and authority', async () => {
    let controller: ReturnType<typeof useRunLaunch> | undefined;
    let route: AppRouteState = { start: false };
    function Probe({ authority }: { authority: object }) {
      controller = useRunLaunch(false, 'main', authority);
      return null;
    }
    function Harness({ authority }: { authority: object }) {
      const [current, setCurrent] = useState(route);
      route = current;
      return createElement(ViewNavigationProvider, { route: current, setRoute: setCurrent, children: createElement(Probe, { authority }) });
    }
    const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    const authority = {};
    await act(async () => root?.render(createElement(Harness, { authority })));
    await act(async () => controller?.openRerun(SOURCE, '4510'));
    assert.equal(controller?.rerunInputText, '4510');
    assert.equal(JSON.stringify(route).includes('4510'), false, 'correction values never enter navigation state');
    await act(async () => root?.render(createElement(Harness, { authority: {} })));
    assert.equal(controller?.rerunInputText, undefined, 'new authority cannot reuse the local correction');
    await act(async () => controller?.openRerun(sourceOf({ ...RAW, expectedVersion: 5 })));
    assert.equal(controller?.rerunInputText, undefined);
  });
  it('keeps the rerun source identity while unrelated launch coordinates change', async () => {
    const seen: unknown[] = [];
    let update: RouteSetter | undefined;
    function Probe() { seen.push(useRunLaunch(true, 'main').rerunSource); return null; }
    function Harness() {
      const [route, setRoute] = useState<AppRouteState>({ start: true, view: { launchRerun: SOURCE, launchStage: 'Input' } });
      update = setRoute;
      return createElement(ViewNavigationProvider, { route, setRoute, children: createElement(Probe) });
    }
    const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    await act(async () => root?.render(createElement(Harness)));
    const first = seen.at(-1);
    assert.deepEqual(first, SOURCE);
    await act(async () => update?.(current => ({ ...current, view: { ...current.view, launchRerun: { ...SOURCE }, launchStage: 'Start' } })));
    assert.equal(seen.at(-1), first);
    await act(async () => update?.(current => ({ ...current, view: { ...current.view, launchRerun: sourceOf({ ...RAW, expectedVersion: 5 }) } })));
    assert.notEqual(seen.at(-1), first);
    assert.equal((seen.at(-1) as typeof SOURCE | undefined)?.expectedVersion, 5);
  });
  it('keeps the confirmed rerun through the queued route write but never restores approval from history', async () => {
    let controller: ReturnType<typeof useRunLaunch> | undefined;
    let history: NativeRouteHistory | undefined;
    function Probe() {
      controller = useRunLaunch(false, 'main');
      return null;
    }
    function Harness() {
      const [route, setRoute, native] = useRoute({ current: undefined });
      history = native;
      return createElement(ViewNavigationProvider, { route, setRoute: next => setRoute(next, 'replace'), children: createElement(Probe) });
    }
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const original = window.location.href;
    const state: unknown = window.history.state;
    const confirm = () => controller?.openRerun(SOURCE, undefined, true);
    try {
      await act(async () => root?.render(createElement(Harness)));
      await act(async () => {
        flushSync(confirm);
        assert.equal(controller?.open, false);
        assert.equal(controller?.rerunInOneClick, false);
      });
      assert.equal(controller?.open, true);
      assert.deepEqual(controller?.rerunSource, SOURCE);
      assert.equal(controller?.rerunInOneClick, true);
      await act(async () => history?.accept({ cursor: 0, route: { start: false } }));
      await act(async () => history?.accept({ cursor: 1, route: { start: true, view: { launchRerun: SOURCE } } }));
      assert.equal(controller?.rerunInOneClick, false);
    } finally {
      window.history.replaceState(state, '', original);
    }
  });
  it('discards one-click approval when the workspace authority changes', async () => {
    let controller: ReturnType<typeof useRunLaunch> | undefined;
    function Probe({ authority }: { authority: object }) {
      controller = useRunLaunch(false, 'main', authority);
      return null;
    }
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const original = {};
    const render = (authority: object) => act(async () => root?.render(createElement(Probe, { authority })));
    await render(original);
    await act(async () => controller?.openRerun(SOURCE, undefined, true));
    assert.equal(controller?.rerunInOneClick, true);
    await render({});
    assert.equal(controller?.rerunInOneClick, false);
    await render(original);
    assert.equal(controller?.rerunInOneClick, false);
  });
  it('reruns in one click only while open on the same source, and any other open drops it', async () => {
    let controller: ReturnType<typeof useRunLaunch> | undefined;
    function Probe() { controller = useRunLaunch(false, 'main'); return null; }
    const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    await act(async () => root?.render(createElement(Probe)));
    assert.equal(controller?.rerunInOneClick, false);
    await act(async () => controller?.openRerun(SOURCE, undefined, true));
    assert.equal(controller?.rerunInOneClick, true);
    await act(async () => controller?.setOpen(false));
    assert.equal(controller?.rerunInOneClick, false);
    await act(async () => controller?.openRerun(SOURCE, undefined, true));
    await act(async () => controller?.openRerun(SOURCE));
    assert.equal(controller?.rerunInOneClick, false);
    await act(async () => controller?.openRerun(SOURCE, undefined, true));
    await act(async () => controller?.openStart());
    assert.equal(controller?.rerunInOneClick, false);
  });
});
