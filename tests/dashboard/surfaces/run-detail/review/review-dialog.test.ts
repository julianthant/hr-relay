// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement, Fragment, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, it, vi } from 'vitest';
import { TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';
import { RecordReview } from '../../../../../src/dashboard/surfaces/run-detail/review/review.js';
import { ReviewDialog } from '../../../../../src/dashboard/surfaces/run-detail/review/review-dialog.js';
import type { RecordReviewProps } from '../../../../../src/dashboard/surfaces/run-detail/review/review-record-model.js';

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0));
  vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
});
afterEach(() => vi.unstubAllGlobals());

const props: RecordReviewProps = { runId: 'run', subject: 'Scan.pdf', readOnly: false, discarded: false, approval: { selectedCount: 1 }, actions: { onApprove: () => {}, onDiscard: () => {} },
  cards: [{ name: 'Jordan Lee', pages: [{ page: 1, imageUrl: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' }],
    record: { id: 'r1', page: 1, kind: 'oath', selected: true, warnings: [], fields: [{ key: 'firstName', label: 'First name', value: 'Jordan' }] } }] };

function pressEscape() {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
}

async function finishFocusFrame() {
  await act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => resolve())); });
}

function EscapeOnLayout() {
  useLayoutEffect(pressEscape, []);
  return null;
}

it('full screen hides the record column, the first Escape leaves it and the second closes the dialog', async () => {
  const onOpenChange = vi.fn();
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  try {
    const first = props.cards[0];
    assert.ok(first);
    const cards = [first, { ...first, record: { ...first.record, id: 'r2' } }];
    const children = createElement(RecordReview, { ...props, cards, approval: { selectedCount: 2 } });
    act(() => root.render(createElement(TooltipProvider, null, createElement(ReviewDialog, { open: true, onOpenChange, subject: 'Scan.pdf', children }))));
    assert.equal(document.querySelector('button[aria-label="Add record"]') === null, true);
    const enter = document.querySelector<HTMLButtonElement>('[data-review-record-id="r2"] button[aria-label="Full screen"]');
    assert.ok(enter);
    act(() => enter.click());
    const exit = document.querySelector('[data-review-fullscreen] button[aria-label="Exit full screen"]');
    assert.ok(exit);
    assert.equal(document.querySelector('[aria-label="Record review cards"]')!.classList.contains('hidden'), true);
    await finishFocusFrame();
    assert.ok(document.activeElement === exit);
    assert.equal(exit.hasAttribute('aria-describedby'), false);
    act(pressEscape);
    assert.equal(onOpenChange.mock.calls.length, 0);
    assert.equal(document.querySelector('[data-review-fullscreen]') === null, true);
    await finishFocusFrame();
    assert.ok(document.activeElement === enter);
    act(pressEscape);
    assert.deepEqual(onOpenChange.mock.calls, [[false]]);
  } finally { act(() => root.unmount()); host.remove(); }
});

it.each([
  { transition: 'the run changes', nextRun: 'next-run' },
  { transition: 'Review unmounts', nextRun: undefined },
])('lets the dialog handle Escape as soon as the preview detaches when $transition', ({ nextRun }) => {
  const onOpenChange = vi.fn();
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const show = (runId: string | undefined, pressOnLayout = false) => act(() => {
    const review = runId === undefined ? null : createElement(RecordReview, { ...props, runId, key: runId });
    const children = createElement(Fragment, null, review, pressOnLayout && createElement(EscapeOnLayout));
    root.render(createElement(TooltipProvider, null, createElement(ReviewDialog, { open: true, onOpenChange, subject: 'Scan.pdf', children })));
  });
  try {
    show(props.runId);
    act(() => document.querySelector<HTMLButtonElement>('button[aria-label="Full screen"]')!.click());
    assert.ok(document.querySelector('[data-review-fullscreen]'));
    assert.equal(onOpenChange.mock.calls.length, 0);
    show(nextRun, true);
    assert.equal(document.querySelector('[data-review-fullscreen]') === null, true);
    assert.deepEqual(onOpenChange.mock.calls, [[false]]);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('is named Review records and described by the workflow', () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    act(() => root.render(createElement(TooltipProvider, null, createElement(ReviewDialog, { open: true, onOpenChange: () => {}, subject: 'Emergency Contact', children: null }))));
    const dialog = document.querySelector('[role="dialog"]');
    assert.ok(dialog);
    const text = (attribute: string) => document.getElementById(dialog.getAttribute(attribute) ?? '')?.textContent;
    assert.equal(text('aria-labelledby'), 'Review records');
    assert.equal(text('aria-describedby'), 'Emergency Contact');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('shows an icon with the empty review message and no editable fields', () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    act(() => root.render(createElement(RecordReview, { ...props, cards: [], approval: { selectedCount: 0 } })));
    const status = host.querySelector('[role="status"]');
    assert.equal(status?.textContent, 'No records extracted');
    assert.ok(status?.querySelector('svg'));
    assert.ok(host.querySelector('input') === null);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
