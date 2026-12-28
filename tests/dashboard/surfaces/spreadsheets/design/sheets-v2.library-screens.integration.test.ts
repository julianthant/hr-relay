// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { act, createElement } from 'react';
import { afterEach, it, vi } from 'vitest';
import { z } from 'zod';
import { reserveSeededFolders, SEEDED_FOLDER_MARKERS } from '../../../../../src/backend/app/config/launch-workspace.js';
import { DISPOSABLE_PROFILE_WORKSPACE_ENV, RUNTIME_PROFILE_ENV, windowsLocalApplicationData, workerBootstrapEnvironment } from '../../../../../src/models/config/secrets.js';
import { DashboardApp } from '../../../../../src/dashboard/app/dashboard-app.js';
import { EnvironmentLabel } from '../../../../../src/dashboard/app/environment-label.js';
import { createDashboardClient } from '../../../../../src/dashboard/client/index.js';
import { ToastProvider, TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';
import { SheetsV2 } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js';
import { createDashboardAppMount } from '../../../../support/helpers/dashboard/dashboard-app-mount.js';
import { loadLazyPages } from '../../../../support/helpers/dashboard/lazy-pages.js';
import { createRunJourneyWorld } from '../../../../support/helpers/dashboard/run-journey-world.js';
import { captureNode, startOwnedChild } from '../../../../support/helpers/owned-child.js';

const world = createRunJourneyWorld();
const screen = createDashboardAppMount();
const name = 'Journey roster';
const full = ['catalog', 'compatibility', 'types'];

afterEach(async () => {
  await screen.dispose();
  await world.cleanup();
  vi.restoreAllMocks();
}, 60_000);

function observe(origin: string) {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const requests: string[] = [];
  const mutations: string[] = [];
  const diagnostics: string[] = [];
  const client = createDashboardClient({ baseUrl: origin, surface: () => 'settings', fetchImpl: (input, init) => {
    const url = new URL(input);
    const path = url.pathname + url.search;
    const method = init?.method ?? 'GET';
    if (path === '/api/v1/debug/errors') diagnostics.push(path);
    else if (method !== 'GET') mutations.push(method + ' ' + path);
    else if (path.startsWith('/api/v1/workbooks/')) requests.push(path.slice('/api/v1/workbooks/'.length));
    const headers = new Headers(init?.headers);
    headers.set('origin', origin);
    return fetch(input, { ...init, headers });
  } });
  const show = (state: DocumentVisibilityState) => act(async () => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event('visibilitychange'));
  });
  function check(expected: string[]) {
    assert.deepEqual(requests.toSorted(), expected.toSorted());
    assert.deepEqual(mutations, []);
    assert.deepEqual(diagnostics, []);
  }
  return { client, show, check };
}

it.each(['palette', 'run'])('keeps Assistant idle and waits for visibility in the served %s picker', async consumer => {
  const relay = await world.open();
  const file = await relay.importSpreadsheet({ name, sheet: 'People', fields: ['eid', 'fullName'], rows: [['10800001', 'Example, Robin']] });
  await relay.client.readProfileSession();
  const before = await relay.client.workbookOpen(file.libraryId);
  const net = observe(relay.origin);
  await screen.mountSurface(net.client, createElement(DashboardApp));
  await loadLazyPages();
  const panel = () => document.querySelector('#hub-shell-assistant:not([hidden])');
  await relay.press(() => document.querySelector('[data-startup-loading]') ? null : document, /^Assistant$/u);
  assert.ok(!document.querySelector('[data-startup-loading]'));
  assert.ok(panel(), 'the revealed launcher opened the Assistant');
  const signIn = await relay.waitFor(() => {
    const button = panel()?.querySelector<HTMLButtonElement>('[role="region"][aria-label="Relay assistant"] [data-notice][role="alert"] button:enabled');
    if (!button || button.closest('[hidden], [inert], [aria-hidden="true"]')) return undefined;
    return (button.getAttribute('aria-label') ?? button.textContent) === 'Sign in' ? button : undefined;
  }, 'signed-out Assistant');
  assert.equal(signIn.textContent, 'Sign in');
  assert.match(signIn.closest('[role="alert"]')?.textContent ?? '', /Connect ChatGPT to use the assistant/u);
  assert.ok(!panel()?.querySelector('#hub-model-trigger'));
  await relay.press(panel, /^Close assistant$/u);
  assert.ok(!panel());
  assert.ok(document.activeElement?.matches('[data-assistant-launcher]'));
  net.check([]);
  const dialog = () => document.querySelector('[role="dialog"]');
  if (consumer === 'palette') {
    await net.show('hidden');
    await relay.press(() => document, /^Search$/u);
    await relay.waitFor(() => document.querySelector('input[aria-label="Search Relay"]'), 'search palette');
    await relay.type(dialog, 'Search Relay', 'Journey');
    net.check([]);
    await net.show('visible');
    await relay.waitFor(() => [...document.querySelectorAll('.search-palette-row-label')].find(row => row.textContent === name), 'matching workbook');
  } else {
    await relay.press(() => document, /^Start run$/u);
    await net.show('hidden');
    await relay.press(dialog, /^Oath Upload$/u);
    await relay.waitFor(() => dialog()?.querySelector('input[type="file"]'), 'Oath Upload input');
    net.check([]);
    await net.show('visible');
    await relay.press(dialog, /^Add spreadsheet$/u);
    await relay.type(() => document, 'Find a spreadsheet', 'Journey');
    await relay.waitFor(() => [...document.querySelectorAll('[role="menuitem"]')].find(row => row.textContent?.includes(name)), 'reference workbook');
  }
  await screen.dispose();
  await net.show('hidden');
  await net.show('visible');
  net.check(consumer === 'palette' ? ['catalog'] : full);
  assert.deepEqual(relay.stored.runs(), []);
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
  assert.deepEqual(await relay.client.workbookOpen(file.libraryId), before);
}, 180_000);

it('reports every seeded store difference by change and category without revealing entry names or bytes', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'relay-seeded-diff-'));
  try {
    const database = join(directory, 'synthetic.db');
    const sidecar = database + '-wal';
    writeFileSync(database, 'first');
    writeFileSync(sidecar, 'removed');
    const before = fingerprint(directory);
    writeFileSync(database, 'other');
    rmSync(sidecar);
    writeFileSync(database + '-shm', 'added');
    const compare = () => assertUnchanged(before, fingerprint(directory));
    const detail = 'Seeded store changed (added SQLite shared memory, bytes changed SQLite database, removed SQLite WAL) ' +
      '[before WAL=1 SHM=0 journal=0, after WAL=0 SHM=1 journal=0]';
    assert.throws(compare, { message: detail });
    const fail = () => { throw new Error('synthetic private output'); };
    await assert.rejects(steps([
      ['journey', fail],
      ['stop', () => steps([['release', fail], ['compare', compare], ['remove', fail]])],
    ]), { message: `journey failed, stop failed (release failed, compare failed (${detail}), remove failed)` });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('keeps journey and cleanup failures in order without exposing their output', async () => {
  const fail = () => { throw new Error('synthetic private output'); };
  await assert.rejects(steps([
    ['journey', () => Promise.reject(new Error('synthetic private response'))],
    ['dispose', fail],
    ['stop', () => steps([['release', fail], ['compare', fail], ['remove', fail]])],
    ['world cleanup', fail],
    ['restore mocks', fail],
  ]), {
    message: 'journey failed, dispose failed, stop failed (release failed, compare failed, remove failed), world cleanup failed, restore mocks failed',
  });
});

it('reports readiness and confirmed release failures together without child output', async () => {
  const failure = new Error('synthetic private output');
  const fail = () => { throw failure; };
  await assert.rejects(steps([['readiness', () => startOwnedChild({
    command: process.execPath, args: ['-e', 'process.once("message", () => process.disconnect()); process.send("ready")'], stdio: 'ipc',
    env: workerBootstrapEnvironment(), readyMs: 30_000, stopMs: 5_000,
    async ready(child, signal) {
      await once(child, 'message', { signal });
      throw failure;
    },
    release: () => steps([['release', fail], ['compare', fail], ['remove', fail]]),
  })]]), {
    message: 'readiness failed, readiness failed (release failed, compare failed, remove failed)',
  });
});

function fileCategory(entry: string) {
  if (entry.endsWith('-shm')) return 'SQLite shared memory';
  if (entry.endsWith('-wal')) return 'SQLite WAL';
  if (entry.endsWith('-journal')) return 'SQLite journal';
  if (entry.endsWith('.db') || entry.endsWith('.sqlite')) return 'SQLite database';
  if (entry.endsWith('.lock')) return 'lock';
  if (entry.endsWith('.json')) return 'JSON document';
  if (entry === SEEDED_FOLDER_MARKERS.store) return 'seed marker';
  return 'other file';
}

function fingerprint(directory: string) {
  const digest = createHash('sha256');
  const entries = new Map<string, { category: string; hash: string }>();
  for (const entry of readdirSync(directory, { recursive: true }).map(String).sort()) {
    const path = join(directory, entry);
    digest.update(entry);
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      entries.set(entry, { category: 'directory', hash: '' });
      continue;
    }
    assert.ok(stat.isFile(), 'Unexpected seeded store entry type');
    const bytes = readFileSync(path);
    digest.update(bytes);
    entries.set(entry, { category: fileCategory(entry), hash: createHash('sha256').update(bytes).digest('hex') });
  }
  return { digest: digest.digest('hex'), entries };
}

type Fingerprint = ReturnType<typeof fingerprint>;

class SheetsFailure extends Error {}

function sidecars(snapshot: Fingerprint) {
  const categories = [...snapshot.entries.values()].map(entry => entry.category);
  const count = (category: string) => categories.filter(value => value === category).length;
  return `WAL=${count('SQLite WAL')} SHM=${count('SQLite shared memory')} journal=${count('SQLite journal')}`;
}

function assertUnchanged(before: Fingerprint, after: Fingerprint) {
  const changes: string[] = [];
  for (const [entry, original] of before.entries) {
    const current = after.entries.get(entry);
    if (!current) changes.push('removed ' + original.category);
    else if (current.category !== original.category) changes.push('replaced ' + original.category + ' with ' + current.category);
    else if (current.hash !== original.hash) changes.push('bytes changed ' + original.category);
  }
  for (const [entry, current] of after.entries) {
    if (!before.entries.has(entry)) changes.push('added ' + current.category);
  }
  if (changes.length || before.digest !== after.digest) {
    const detail = changes.length ? changes.sort().join(', ') : 'digest mismatch';
    throw new SheetsFailure(`Seeded store changed (${detail}) [before ${sidecars(before)}, after ${sidecars(after)}]`);
  }
}

async function seeded(directory: string) {
  const env = { ...workerBootstrapEnvironment(), [RUNTIME_PROFILE_ENV]: 'development', [DISPOSABLE_PROFILE_WORKSPACE_ENV]: undefined,
    ...(process.platform === 'win32' ? { LOCALAPPDATA: windowsLocalApplicationData() } : {}) };
  const flags = ['--conditions=development', '--import', 'tsx'];
  const remove = () => rmSync(directory, { recursive: true, force: true });
  let before: Fingerprint;
  let release: () => void;
  try {
    await captureNode([...flags, 'scripts/seeds/scenarios.ts', 'everyday', directory], { env, timeoutMs: 30_000 });
    before = fingerprint(directory);
    release = reserveSeededFolders({ storeDirectory: directory, backendPort: 0, frontendPort: 0, lockPort: 0 }, randomUUID());
  } catch (error) {
    remove();
    throw error;
  }
  const entry = 'import { runEphemeralSeeded } from "./src/backend/app/bootstrap/seeded-dashboard.ts"; await runEphemeralSeeded(process.argv[1]);';
  let origin = '';
  const server = await startOwnedChild({
    command: process.execPath, args: [...flags, '--input-type=module', '-e', entry, directory],
    env, stdio: 'ipc', readyMs: 30_000, stopMs: 5_000, skipTerm: true, reportForcedStop: true,
    release() {
      release();
      try { assertUnchanged(before, fingerprint(directory)); }
      finally { remove(); }
    },
    async ready(child, signal) {
      child.stderr.pipe(process.stderr, { end: false });
      const message = z.strictObject({ type: z.literal('hrauto-dashboard-ready'), backendPort: z.number().int().positive(), lockPort: z.number().int().positive() });
      const ports = message.parse((await once(child, 'message', { signal }))[0]);
      origin = 'http://127.0.0.1:' + ports.backendPort;
    },
  });
  return { origin, stop: server.stop };
}

it('loads only the four visible Sheets reads on the read-only everyday server and leaves its store unchanged', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'relay-seeded-reads-'));
  const server = await seeded(directory);
  const failures: unknown[] = [];
  try {
    const net = observe(server.origin);
    const { client } = net;
    await client.readProfileSession();
    await net.show('hidden');
    const sheet = createElement(ToastProvider, null, createElement(TooltipProvider, null, createElement(SheetsV2)));
    await screen.mountSurface(client, createElement(EnvironmentLabel, null, sheet));
    await vi.waitFor(() => assert.ok(document.querySelector('[aria-label="Runtime profile"]')));
    net.check([]);
    await net.show('visible');
    await vi.waitFor(() => assert.ok(document.querySelector('[data-sheet][aria-label="Sample Work Study Roster.xlsx"]')));
    assert.ok(!document.querySelector('button[aria-label^="Pin "], button[aria-label^="Unpin "], input[type="file"]'));
    await screen.dispose();
    await net.show('hidden');
    await net.show('visible');
    net.check(['list', ...full]);
  } catch (error) {
    failures.push(error);
  }
  try { await server.stop(); }
  catch (error) { failures.push(error); }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Sheets journey and seeded shutdown failed', { cause: failures[0] });
}, 180_000);
