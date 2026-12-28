import assert from 'node:assert/strict';
import { WorkbookLibraryCatalogSchema, WorkbookLibraryActionResultSchema } from '../../../../src/models/dashboard/workbook-library.js';
import { DashboardErrorReportSchema } from '../../../../src/models/events/debug-report.js';
import { createDashboardClient } from '../../../../src/dashboard/client/index.js';
import { WorkbookCopyMappingRequestSchema, WorkbookListWireSchema } from '../../../../src/models/dashboard/workbooks.js';
import { IsoInstantSchema } from '../../../../src/rules/identity/ids.js';

const paths = ['list', 'catalog', 'compatibility', 'types'] as const;
export type Path = typeof paths[number];

async function serve(origin: string, url: string, init: RequestInit | undefined, wait: boolean) {
  const headers = new Headers(init?.headers);
  headers.set('origin', origin);
  const response = await fetch(url, { ...init, headers, signal: wait ? null : init?.signal });
  await response.clone().arrayBuffer();
  return response;
}

function requestBody(init: RequestInit | undefined): unknown {
  assert.ok(typeof init?.body === 'string');
  return JSON.parse(init.body);
}

export function workbookReports(origin: string, pending: Promise<Response>[] = []) {
  const diagnostics: ReturnType<typeof DashboardErrorReportSchema.parse>[] = [];
  function send(url: string, init: RequestInit | undefined) {
    const report = DashboardErrorReportSchema.parse(requestBody(init));
    diagnostics.push(report);
    const receipt = serve(origin, url, init, false).then(async response => {
      assert.equal(response.status, 201);
      assert.deepEqual(await response.clone().json(), { state: 'recorded', reportId: report.reportId });
      return response;
    });
    pending.push(receipt);
    return receipt;
  }
  return { diagnostics, pending, send };
}

async function changedList(response: Response, mapping: { list: string; target: string }) {
  const records = WorkbookListWireSchema.parse(await response.json());
  const changed = records.flatMap(record => {
    if (record.libraryId !== mapping.target) return [record];
    if (mapping.list === 'newer') return [{ ...record, version: record.version + 1 }];
    if (mapping.list === 'savedAt') return [{ ...record, savedAt: IsoInstantSchema.parse('2099-01-01T00:00:00Z') }];
    return mapping.list === 'missing' ? [] : [{ ...record, createdAt: IsoInstantSchema.parse('2000-01-01T00:00:00Z') }];
  });
  return Response.json(changed);
}

async function saveReply(reply: string, pause: Promise<void> | undefined, send: () => Promise<Response>) {
  if (pause) await pause;
  if (reply === 'ambiguous') throw new TypeError('save interrupted');
  if (reply === 'refused') {
    return Response.json({ state: 'error', code: 'WORKBOOK_VERSION_CONFLICT', message: 'Conflict', retryable: false }, { status: 409 });
  }
  const served = await send();
  if (reply === 'lost') throw new TypeError('lost save reply');
  return served;
}

async function actionReply(served: Promise<Response>, action: { lose: boolean; id: string }) {
  const record = WorkbookLibraryActionResultSchema.parse(await (await served).clone().json());
  action.id = record.action.operationId;
  if (action.lose) throw new TypeError('lost action reply');
}

function discovery(name: Path, refresh: { failList: boolean; fail: boolean; failFull: boolean }) {
  if (name === 'list' && refresh.failList) {
    return Response.json({ state: 'error', code: 'DASHBOARD_READ_FAILED', message: 'List failed', retryable: false }, { status: 503 });
  }
  if (name === 'catalog' && refresh.fail) throw new TypeError('catalogue interrupted');
  if (name === 'compatibility' && refresh.failFull) throw new TypeError('compatibility interrupted');
}

function replies(origin: string) {
  const pending: Promise<Response>[] = [];
  const hold = Promise.withResolvers<void>();
  const list = Promise.withResolvers<void>();
  let held = false;
  const mapping = { list: 'current', reply: 'known', target: '' };
  const save = Promise.withResolvers<void>();
  const refresh = { pauseSave: false, remove: '', fail: false, failFull: false, failList: false, pauseList: false, pausePath: '' };
  const action = { lose: false, id: '' };
  function fetchReply(url: string, init: RequestInit | undefined, wait: boolean) {
    const served = serve(origin, url, init, wait);
    pending.push(served);
    return served;
  }
  async function overlay(served: Promise<Response>, name?: Path) {
    if (name === 'catalog' && refresh.remove) {
      const catalog = WorkbookLibraryCatalogSchema.parse(await (await served).json());
      return Response.json(catalog.filter(entry => entry.libraryId !== refresh.remove));
    }
    if (name === 'list' && mapping.list !== 'current') return changedList(await served, mapping);
    return served;
  }
  function shouldHold(pathname: string, name?: Path) {
    return held && name !== undefined || pathname === refresh.pausePath;
  }
  async function respond(url: string, init: RequestInit | undefined, name?: Path) {
    const { pathname } = new URL(url);
    if (pathname.endsWith('/save')) return saveReply(mapping.reply, refresh.pauseSave ? save.promise : undefined, () => fetchReply(url, init, false));
    if (name === 'list' && refresh.pauseList) await list.promise;
    const failed = name && discovery(name, refresh);
    if (failed) return failed;
    const wait = shouldHold(pathname, name);
    const served = fetchReply(url, init, wait);
    if (init?.method === 'POST' && pathname.endsWith('/library-actions')) await actionReply(served, action);
    if (wait) await hold.promise;
    return overlay(served, name);
  }
  function queueMapping(target: string, change: string) {
    mapping.target = target;
    mapping.reply = change;
    mapping.list = ['missing', 'replacement', 'savedAt', 'newer'].includes(change) ? change : 'current';
    held = true;
  }
  return { respond, save, list, refresh, queueMapping, action, pending, hold, delay(value: boolean) { held = value; } };
}

export function libraryTraffic(origin: string) {
  const { respond, ...controls } = replies(origin);
  const counts = { list: 0, catalog: 0, compatibility: 0, types: 0 };
  const busy = new Set<Path>();
  const signals: AbortSignal[] = [];
  const writes: string[] = [];
  const copies: ReturnType<typeof WorkbookCopyMappingRequestSchema.parse>[] = [];
  const other: string[] = [];
  const reports = workbookReports(origin, controls.pending);
  const client = createDashboardClient({ baseUrl: origin, surface: () => 'settings', fetchImpl: async (url, init) => {
    const { pathname, search } = new URL(url);
    const method = init?.method ?? 'GET';
    const name = paths.find(key => pathname + search === '/api/v1/workbooks/' + key);
    if (method === 'POST' && pathname.endsWith('/copy-mapping')) copies.push(WorkbookCopyMappingRequestSchema.parse(requestBody(init)));
    if (method === 'POST' && pathname + search === '/api/v1/debug/errors') return reports.send(url, init);
    if (method !== 'GET') writes.push(method + ' ' + pathname + search);
    else if (name) {
      counts[name]++;
      assert.ok(init?.signal);
      signals.push(init.signal);
      if (busy.has(name)) return Response.json({ state: 'error', code: 'DASHBOARD_READ_FAILED', message: 'busy', retryable: true }, { status: 503 });
    } else if (pathname.startsWith('/api/v1/workbooks/')) other.push(pathname + search);
    return respond(url, init, name);
  } });
  function check(list: number, catalog: number, compatibility = catalog, types = compatibility) {
    assert.deepEqual(counts, { list, catalog, compatibility, types });
  }
  return { client, ...controls, check, busy, signals, writes, copies, other, diagnostics: reports.diagnostics };
}

export function mappingOutcome(change: string) {
  const confirmed = change === 'known' || change === 'lost';
  const refused = change === 'refused';
  const ambiguous = change === 'ambiguous';
  const sent = confirmed || refused || ambiguous;
  const phase = confirmed ? 'saved' : ambiguous ? 'unconfirmed' : 'edited';
  const opens = ambiguous ? 3 : confirmed ? 2 : 1;
  const errors = refused ? ['operation-failed'] : ambiguous || change === 'lost' ? ['network-failed'] : [];
  return { confirmed, sent, phase, opens, errors };
}
