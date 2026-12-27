import assert from 'node:assert/strict';
import { WorkbookLibraryCatalogSchema, WorkbookLibraryActionResultSchema } from '../../../../src/models/dashboard/workbook-library.js';
import { DashboardErrorReportSchema } from '../../../../src/models/events/debug-report.js';
import { createDashboardClient } from '../../../../src/dashboard/client/index.js';
import { WorkbookListWireSchema } from '../../../../src/models/dashboard/workbooks.js';

const paths = ['list', 'catalog', 'compatibility', 'types'] as const;
export type Path = typeof paths[number];

async function serve(origin: string, url: string, init: RequestInit | undefined, wait: boolean) {
  const headers = new Headers(init?.headers);
  headers.set('origin', origin);
  const response = await fetch(url, { ...init, headers, signal: wait ? null : init?.signal });
  await response.clone().arrayBuffer();
  return response;
}

async function changedList(response: Response, mapping: { list: string; target: string }) {
  const records = WorkbookListWireSchema.parse(await response.json());
  const changed = records.flatMap(record => {
    if (record.libraryId !== mapping.target) return [record];
    return mapping.list === 'missing' ? [] : [{ ...record, createdAt: '2000-01-01T00:00:00Z' }];
  });
  return Response.json(changed);
}

function replies(origin: string) {
  const pending: Promise<Response>[] = [];
  const hold = Promise.withResolvers<void>();
  let held = false;
  const mapping = { list: 'current', reply: 'known', target: '' };
  const save = Promise.withResolvers<void>();
  const refresh = { pauseSave: false, remove: '', fail: false };
  const action = { lose: false, id: '' };
  async function respond(url: string, init: RequestInit | undefined, name?: Path) {
    const { pathname } = new URL(url);
    const method = init?.method ?? 'GET';
    const reply = pathname.endsWith('/save') ? mapping.reply : undefined;
    if (reply && refresh.pauseSave) await save.promise;
    if (name === 'catalog' && refresh.fail) throw new TypeError('catalogue interrupted');
    if (reply === 'ambiguous') throw new TypeError('save interrupted');
    if (reply === 'refused') {
      return Response.json({ state: 'error', code: 'WORKBOOK_VERSION_CONFLICT', message: 'Conflict', retryable: false }, { status: 409 });
    }
    const wait = held && name !== undefined;
    const served = serve(origin, url, init, wait);
    pending.push(served);
    if (method === 'POST' && pathname.endsWith('/library-actions')) {
      const record = WorkbookLibraryActionResultSchema.parse(await (await served).clone().json());
      action.id = record.action.operationId;
      if (action.lose) throw new TypeError('lost action reply');
    }
    if (wait) await hold.promise;
    if (reply === 'lost') {
      await served;
      throw new TypeError('lost save reply');
    }
    if (name === 'catalog' && refresh.remove) {
      const catalog = WorkbookLibraryCatalogSchema.parse(await (await served).json());
      return Response.json(catalog.filter(entry => entry.libraryId !== refresh.remove));
    }
    if (name === 'list' && mapping.list !== 'current') return changedList(await served, mapping);
    return served;
  }
  function queueMapping(target: string, change: string) {
    mapping.target = target;
    mapping.reply = change;
    mapping.list = change === 'missing' || change === 'replacement' ? change : 'current';
    held = true;
  }
  return { respond, save, refresh, queueMapping, action, pending, hold, delay(value: boolean) { held = value; } };
}

export function libraryTraffic(origin: string) {
  const { respond, ...controls } = replies(origin);
  const counts = { list: 0, catalog: 0, compatibility: 0, types: 0 };
  const busy = new Set<Path>();
  const signals: AbortSignal[] = [];
  const writes: string[] = [];
  const other: string[] = [];
  const diagnostics: ReturnType<typeof DashboardErrorReportSchema.parse>[] = [];
  const client = createDashboardClient({ baseUrl: origin, surface: () => 'settings', fetchImpl: async (url, init) => {
    const { pathname, search } = new URL(url);
    const method = init?.method ?? 'GET';
    const name = paths.find(key => pathname + search === '/api/v1/workbooks/' + key);
    if (pathname === '/api/v1/debug/errors') diagnostics.push(DashboardErrorReportSchema.parse(JSON.parse(String(init?.body))));
    else if (method !== 'GET') writes.push(method + ' ' + pathname + search);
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
  return { client, ...controls, check, busy, signals, writes, other, diagnostics };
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
