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
import { captureNode, ownedChildFailures, startOwnedChild } from '../../../../support/helpers/owned-child.js';

const world = createRunJourneyWorld();
const screen = createDashboardAppMount();
const name = 'Journey roster';
const full = ['catalog', 'compatibility', 'types'];

class SheetsFailure extends Error {}

const childErrors = new Set([
  'ChildExitError', 'ChildGroupUnconfirmedError', 'ChildStopTimeoutError',
  'ChildReleaseTimeoutError', 'ChildReadinessTimeoutError', 'ChildCloseTimeoutError',
]);

function describeFailure(stage: string, error: unknown): string {
  const nested = ownedChildFailures(error);
  if (nested.length > 1) return nested.map(item => describeFailure(stage, item)).join(', ');
  if (error instanceof AggregateError && error.errors.length) {
    return error.errors.map((item: unknown) => describeFailure(stage, item)).join(', ');
  }
  if (error instanceof SheetsFailure) return stage + ' failed (' + error.message + ')';
  if (error instanceof Error && childErrors.has(error.name)) return stage + ' failed (' + error.name + ')';
  if (error instanceof Error && 'killed' in error && error.killed === true) return stage + ' failed (child killed)';
  if (error instanceof assert.AssertionError) return stage + ' failed (assertion)';
  return stage + ' failed';
}

async function steps(actions: [string, () => unknown][]) {
  const failures: string[] = [];
  for (const [stage, action] of actions) {
    try { await action(); }
    catch (error) { failures.push(describeFailure(stage, error)); }
  }
  if (failures.length) throw new SheetsFailure(failures.join(', '));
}

function finishStore(release: () => void, compare: () => void, remove: () => void) {
  return steps([['release', release], ['compare', compare], ['remove', remove]]);
}

afterEach(() => steps([
  ['dispose', screen.dispose],
  ['world cleanup', world.cleanup],
  ['restore mocks', () => vi.restoreAllMocks()],
]), 60_000);

type Stage = (name: string) => void;

async function checkpoint(stage: string, action: (at: Stage) => Promise<void>) {
  try { await action(name => { stage = name; }); }
  catch (error) {
    if (stage === 'picker startup' && error instanceof Error && error.message.startsWith('the dashboard did not start\n') && error.cause instanceof AggregateError) {
      throw new SheetsFailure(describeFailure(stage, error.cause));
    }
    throw new SheetsFailure(describeFailure(stage, error));
  }
}

function checkReads(at: Stage, phase: string, requests: string[], expected: string[]) {
  const known = [...full, 'list'];
  const kinds = known.filter(kind => requests.includes(kind));
  if (requests.some(request => !known.includes(request))) kinds.push('other');
  at(phase + ' reads' + (kinds.length ? ' [' + kinds.join(', ') + ']' : ''));
  assert.deepEqual(requests.toSorted(), expected.toSorted());
}

function checkWrites(at: Stage, phase: string, mutations: string[]) {
  let history = 0;
  for (const mutation of mutations) if (mutation === 'POST /api/v1/assistant/history') history++;
  const counts = mutations.length ? ` [history POST=${history} other=${mutations.length - history}]` : '';
  at(phase + ' writes' + counts);
  assert.deepEqual(mutations, []);
}

function observe(origin: string, responses?: Promise<Response>[]) {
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
    const response = fetch(input, { ...init, headers });
    responses?.push(response);
    return response;
  } });
  const show = (state: DocumentVisibilityState) => act(async () => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event('visibilitychange'));
  });
  function check(at: Stage, phase: string, expected: string[]) {
    checkReads(at, phase, requests, expected);
    checkWrites(at, phase, mutations);
    at(phase + ' debug posts');
    assert.deepEqual(diagnostics, []);
  }
  return { client, show, check };
}

it.each(['palette', 'run'] as const)('keeps Assistant idle and waits for visibility in the served %s picker',
  async consumer => checkpoint('picker startup', at => servedPicker(consumer, at)), 180_000);

it('loads Person Lookup while visible and reuses its workbook reads for hidden Oath Upload through disposal',
  async () => checkpoint('picker startup', at => servedPicker('visible run', at)), 180_000);

async function servedPicker(consumer: 'palette' | 'run' | 'visible run', at: Stage) {
  const relay = await world.open();
  at('picker import');
  const file = await relay.importSpreadsheet({ name, sheet: 'People', fields: ['eid', 'fullName'], rows: [['10800001', 'Example, Robin']] });
  at('picker profile');
  await relay.client.readProfileSession();
  at('initial workbook');
  const before = await relay.client.workbookOpen(file.libraryId);
  at('empty Assistant history');
  const { client } = relay;
  assert.ok(typeof client.assistantHistory === 'function');
  assert.ok(typeof client.assistantHistoryWrite === 'function');
  assert.ok(typeof client.assistantConversation === 'function');
  const empty = await client.assistantHistory();
  assert.deepEqual(empty.chats, []);
  assert.equal(empty.selectedId, null);
  at('blank Assistant chat');
  const conversationId = randomUUID();
  const title = 'New chat';
  const saved = await client.assistantHistoryWrite({ operation: 'create', conversationId, title });
  assert.deepEqual(saved, { state: 'saved', conversationId, revision: 1 });
  const history = await client.assistantHistory();
  assert.equal(history.selectedId, conversationId);
  assert.deepEqual(history.chats.map(({ id, title, revision }) => [id, title, revision]), [[conversationId, title, 1]]);
  const chat = await client.assistantConversation(conversationId);
  assert.partialDeepStrictEqual(chat, { id: conversationId, title, revision: 1, draft: '', composer: '', importTotal: 0, importNotice: null });
  assert.deepEqual(chat.messages, []);
  assert.deepEqual(chat.sessions, []);
  assert.deepEqual(chat.turnQueue, { revision: 0, activeId: null, items: [] });
  at('picker mount');
  const net = observe(relay.origin);
  await screen.mountSurface(net.client, createElement(DashboardApp));
  await loadLazyPages();
  const panel = () => document.querySelector('#hub-shell-assistant:not([hidden])');
  at('Assistant reveal');
  await relay.press(() => document.querySelector('[data-startup-loading]') ? null : document, /^Assistant$/u);
  assert.ok(!document.querySelector('[data-startup-loading]'));
  assert.ok(panel(), 'the revealed launcher opened the Assistant');
  at('signed-out Assistant');
  const signIn = await relay.waitFor(() => {
    const button = panel()?.querySelector<HTMLButtonElement>('[role="region"][aria-label="Relay assistant"] [data-notice][role="alert"] button:enabled');
    if (!button || button.closest('[hidden], [inert], [aria-hidden="true"]')) return undefined;
    return (button.getAttribute('aria-label') ?? button.textContent) === 'Sign in' ? button : undefined;
  }, 'signed-out Assistant');
  assert.equal(signIn.textContent, 'Sign in');
  at('Assistant refusal');
  assert.match(signIn.closest('[role="alert"]')?.textContent ?? '', /Connect ChatGPT to use the assistant/u);
  const refusalAtComposer = signIn.matches('.hub-composer-wrap > [data-notice][role="alert"] button');
  at('model control');
  assert.ok(!panel()?.querySelector('#hub-model-trigger'));
  at('Assistant close');
  await relay.press(panel, /^Close assistant$/u);
  assert.ok(!panel());
  at('launcher focus');
  assert.ok(document.activeElement?.matches('[data-assistant-launcher]'));
  net.check(at, 'Assistant idle', []);
  const expected = consumer === 'palette' ? ['catalog'] : full;
  const dialog = () => document.querySelector('[role="dialog"]');
  if (consumer === 'palette') {
    at('hidden palette UI');
    await net.show('hidden');
    await relay.press(() => document, /^Search$/u);
    await relay.waitFor(() => document.querySelector('input[aria-label="Search Relay"]'), 'search palette');
    at('palette query');
    await relay.type(dialog, 'Search Relay', 'Journey');
    net.check(at, 'hidden', []);
    at('visible picker UI');
    await net.show('visible');
    await relay.waitFor(() => [...document.querySelectorAll('.search-palette-row-label')].find(row => row.textContent === name), 'matching workbook');
  } else {
    at('run launcher');
    if (consumer === 'run') await net.show('hidden');
    await relay.press(() => document, /^Start run$/u);
    at('initial Run workflow');
    const selected = () => dialog()?.querySelector('button[aria-current="page"]:enabled')?.getAttribute('aria-label');
    const spreadsheetPicker = () => [...dialog()?.querySelectorAll('button:enabled') ?? []].find(button => button.textContent === 'Add spreadsheet');
    await relay.waitFor(selected, 'initial Run workflow');
    assert.equal(selected(), 'Person Lookup');
    const hiddenReads = consumer === 'visible run' ? full : [];
    if (consumer === 'visible run') {
      at('visible Person Lookup references');
      await relay.waitFor(spreadsheetPicker, 'Person Lookup spreadsheet picker');
      assert.equal(selected(), 'Person Lookup');
      net.check(at, 'visible Person Lookup', full);
      await net.show('hidden');
    }
    net.check(at, 'hidden Run launcher', hiddenReads);
    at('hidden run UI');
    await relay.press(dialog, /^Oath Upload$/u);
    await relay.waitFor(() => dialog()?.querySelector('input[type="file"]'), 'Oath Upload input');
    assert.equal(selected(), 'Oath Upload');
    if (consumer === 'visible run') assert.ok(spreadsheetPicker());
    net.check(at, 'hidden', hiddenReads);
    at('visible picker UI');
    await net.show('visible');
    if (consumer === 'visible run') net.check(at, 'resumed cached picker', full);
    await relay.press(dialog, /^Add spreadsheet$/u);
    assert.equal(selected(), 'Oath Upload');
    at('spreadsheet query');
    await relay.type(() => document, 'Find a spreadsheet', 'Journey');
    at('visible reference workbook');
    await relay.waitFor(() => [...document.querySelectorAll('[role="menuitem"]')].find(row => row.textContent?.includes(name)), 'reference workbook');
  }
  net.check(at, 'visible picker', expected);
  at('picker disposal');
  await screen.dispose();
  at('disposed picker visibility');
  await net.show('hidden');
  net.check(at, 'disposed hidden picker', expected);
  await net.show('visible');
  net.check(at, 'disposed picker', expected);
  at('stored runs');
  assert.deepEqual(relay.stored.runs(), []);
  at('write intents');
  assert.equal(relay.stored.writeIntents(), 0);
  at('write attempts');
  assert.deepEqual(relay.stored.writeAttempts(), []);
  at('Assistant history readback');
  assert.deepEqual(await client.assistantHistory(), history);
  assert.deepEqual(await client.assistantConversation(conversationId), chat);
  at('workbook readback');
  assert.deepEqual(await relay.client.workbookOpen(file.libraryId), before);
  net.check(at, 'after readback', expected);
  at('Assistant refusal at composer');
  assert.ok(refusalAtComposer);
}

it('reports every seeded store difference by change and category without revealing entry names or bytes', async () => {
  const directory = temporaryStore('relay-seeded-diff-');
  async function comparison() {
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
      ['stop', () => finishStore(fail, compare, fail)],
    ]), { message: `journey failed, stop failed (release failed, compare failed (${detail}), remove failed)` });
  }
  await steps([['synthetic comparison', comparison], ['remove', () => rmSync(directory, { recursive: true, force: true })]]);
});

it('keeps journey and cleanup failures in order without exposing their output', async () => {
  const fail = () => { throw new Error('synthetic private output'); };
  await assert.rejects(checkpoint('picker startup', fail), { message: 'picker startup failed' });
  await assert.rejects(checkpoint('picker startup', async () => {
    throw new Error('the dashboard did not start\nsynthetic private output', {
      cause: new AggregateError([
        Object.assign(new Error('synthetic private readiness'), { name: 'ChildReadinessTimeoutError' }),
        Object.assign(new Error('synthetic private close'), { name: 'ChildCloseTimeoutError' }),
      ], 'synthetic private aggregate'),
    });
  }), (error: unknown) => {
    assert.ok(error instanceof SheetsFailure);
    assert.equal(error.message, 'picker startup failed (ChildReadinessTimeoutError), picker startup failed (ChildCloseTimeoutError)');
    assert.doesNotMatch(error.stack ?? '', /synthetic private|the dashboard did not start/u);
    assert.equal(error.cause, undefined);
    return true;
  });
  await assert.rejects(checkpoint('run launcher', async at => {
    checkReads(at, 'hidden Run launcher', ['types', 'catalog', 'catalog', 'synthetic-private?value=secret', 'compatibility', 'list'], []);
  }), { message: 'hidden Run launcher reads [catalog, compatibility, types, list, other] failed (assertion)' });
  await assert.rejects(checkpoint('picker mount', async at => {
    checkWrites(at, 'Assistant idle', ['POST /api/v1/assistant/history', 'DELETE /synthetic-private', 'POST /synthetic-private']);
  }), { message: 'Assistant idle writes [history POST=1 other=2] failed (assertion)' });
  await assert.rejects(checkpoint('signed-out Assistant', fail), { message: 'signed-out Assistant failed' });
  await assert.rejects(steps([
    ['journey', () => Promise.reject(new Error('synthetic private response'))],
    ['dispose', fail],
    ['stop', () => finishStore(fail, fail, fail)],
    ['world cleanup', fail],
    ['restore mocks', fail],
  ]), {
    message: 'journey failed, dispose failed, stop failed (release failed, compare failed, remove failed), world cleanup failed, restore mocks failed',
  });
});

it('reports readiness and confirmed release failures together without child output', async () => {
  const fail = () => { throw new Error('synthetic private output'); };
  const release = () => finishStore(fail, fail, fail);
  const env = workerBootstrapEnvironment();
  const ready = 'process.send({ type: "hrauto-dashboard-ready", backendPort: 1, lockPort: 2 })';
  const sentinel = 'process.stderr.write("synthetic private stderr")';
  const early = ['-e', `process.once("message", () => process.disconnect()); ${sentinel}; process.send("private invalid readiness")`];
  const shutdown = ['-e', `process.once("message", () => { ${sentinel}; process.disconnect() }); ${ready}`];
  const exited = ['-e', `process.once("message", () => { ${sentinel}; process.exitCode = 1; process.disconnect() }); ${ready}`];
  const cleanup = 'release failed, compare failed, remove failed';
  await assert.rejects(serve({ args: early, env, release }, fail), {
    message: `readiness failed, readiness failed (${cleanup}) [stderr present]`,
  });
  await assert.rejects(serve({ args: exited, env, release }, () => checkpoint('hidden UI', fail)), {
    message: `journey failed (hidden UI failed), stop failed (ChildExitError), stop failed (${cleanup}) [stderr present]`,
  });
  const normal = { args: shutdown, env, release: () => Promise.resolve() };
  assert.equal(await serve(normal, () => Promise.resolve()), 'stderr present');
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('synthetic private response', { status: 503 }));
  await assert.rejects(serve(normal, async net => {
    await assert.rejects(net.client.readProfileSession());
  }), { message: 'seeded responses failed (HTTP 5xx) [stderr present]' });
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
    if (!stat.isFile()) throw new SheetsFailure('Unexpected seeded store entry type');
    const bytes = readFileSync(path);
    digest.update(bytes);
    entries.set(entry, { category: fileCategory(entry), hash: createHash('sha256').update(bytes).digest('hex') });
  }
  return { digest: digest.digest('hex'), entries };
}

type Fingerprint = ReturnType<typeof fingerprint>;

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

function temporaryStore(prefix: string) {
  try { return mkdtempSync(join(realpathSync(tmpdir()), prefix)); }
  catch (error) { throw new SheetsFailure(describeFailure('temporary directory', error)); }
}

type Network = ReturnType<typeof observe>;

async function seeded(journey: (net: Network) => Promise<void>) {
  const env = { ...workerBootstrapEnvironment(), [RUNTIME_PROFILE_ENV]: 'development', [DISPOSABLE_PROFILE_WORKSPACE_ENV]: undefined,
    ...(process.platform === 'win32' ? { LOCALAPPDATA: windowsLocalApplicationData() } : {}) };
  const flags = ['--conditions=development', '--import', 'tsx'];
  const directory = temporaryStore('relay-seeded-reads-');
  const remove = () => rmSync(directory, { recursive: true, force: true });
  let before: Fingerprint;
  let release: () => void;
  let stage = 'seed';
  try {
    await captureNode([...flags, 'scripts/seeds/scenarios.ts', 'everyday', directory], { env, timeoutMs: 30_000 });
    stage = 'baseline';
    before = fingerprint(directory);
    stage = 'reservation';
    release = reserveSeededFolders({ storeDirectory: directory, backendPort: 0, frontendPort: 0, lockPort: 0 }, randomUUID());
  } catch (error) {
    const primary = describeFailure(stage, error);
    try { remove(); }
    catch (cleanup) { throw new SheetsFailure(primary + ', ' + describeFailure('remove', cleanup)); }
    throw new SheetsFailure(primary);
  }
  const entry = 'import { runEphemeralSeeded } from "./src/backend/app/bootstrap/seeded-dashboard.ts"; await runEphemeralSeeded(process.argv[1]);';
  const signal = await serve({
    args: [...flags, '--input-type=module', '-e', entry, directory], env,
    release: () => finishStore(release, () => assertUnchanged(before, fingerprint(directory)), remove),
  }, journey);
  if (signal) process.stderr.write('Seeded dashboard ' + signal + '\n');
}

async function serve(options: { args: string[]; env: NodeJS.ProcessEnv; release: () => Promise<void> }, journey: (net: Network) => Promise<void>) {
  let origin = '';
  let stderr = false;
  const responses: Promise<Response>[] = [];
  const report = (message: string) => new SheetsFailure(message + (stderr ? ' [stderr present]' : ' [stderr absent]'));
  const server = await startOwnedChild({
    ...options, command: process.execPath, stdio: 'ipc', readyMs: 30_000, stopMs: 5_000, skipTerm: true, reportForcedStop: true,
    async ready(child, signal) {
      child.stderr.on('data', () => { stderr = true; });
      child.stdout.resume();
      const message = z.strictObject({ type: z.literal('hrauto-dashboard-ready'), backendPort: z.number().int().positive(), lockPort: z.number().int().positive() });
      const ports = message.parse((await once(child, 'message', { signal }))[0]);
      origin = 'http://127.0.0.1:' + ports.backendPort;
    },
  }).catch((error: unknown) => { throw report(describeFailure('readiness', error)); });
  await steps([
    ['journey', () => journey(observe(origin, responses))],
    ['dispose', screen.dispose],
    ['stop', server.stop],
    ['seeded responses', async () => {
      const results = await Promise.allSettled(responses);
      if (results.some(result => result.status === 'fulfilled' && result.value.status >= 500)) throw new SheetsFailure('HTTP 5xx');
    }],
  ]).catch((error: unknown) => {
    throw report(error instanceof SheetsFailure ? error.message : describeFailure('seeded journey', error));
  });
  return stderr ? 'stderr present' : undefined;
}

it('loads only the four visible Sheets reads on the read-only everyday server and leaves its store unchanged', async () => {
  await seeded(net => checkpoint('profile read', async at => {
    const { client } = net;
    await client.readProfileSession();
    at('hidden mount');
    await net.show('hidden');
    const sheet = createElement(ToastProvider, null, createElement(TooltipProvider, null, createElement(SheetsV2)));
    await screen.mountSurface(client, createElement(EnvironmentLabel, null, sheet));
    at('hidden UI');
    await vi.waitFor(() => assert.ok(document.querySelector('[aria-label="Runtime profile"]')));
    net.check(at, 'hidden', []);
    at('visible UI');
    await net.show('visible');
    await vi.waitFor(() => assert.ok(document.querySelector('[data-sheet][aria-label="Sample Work Study Roster.xlsx"]')));
    at('write control refusal');
    assert.ok(!document.querySelector('button[aria-label^="Pin "], button[aria-label^="Unpin "], input[type="file"]'));
    at('Sheets disposal');
    await screen.dispose();
    at('disposed visibility');
    await net.show('hidden');
    await net.show('visible');
    net.check(at, 'disposed Sheets', ['list', ...full]);
  }));
}, 180_000);
