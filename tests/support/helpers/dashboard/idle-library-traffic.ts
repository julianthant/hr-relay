import assert from 'node:assert/strict';
import { WorkbookLibraryActionResultSchema } from '../../../../src/models/dashboard/workbook-library.js';
import { DashboardErrorReportSchema } from '../../../../src/models/events/debug-report.js';
import { createDashboardClient } from '../../../../src/dashboard/client/index.js';
import { WorkbookListWireSchema } from '../../../../src/models/dashboard/workbooks.js';

const paths = ['list', 'catalog', 'compatibility', 'types'] as const;
export type Path = typeof paths[number];

export function libraryTraffic(origin: string) {
  const counts = { list: 0, catalog: 0, compatibility: 0, types: 0 };
  const busy = new Set<Path>();
  const signals: AbortSignal[] = [];
  const writes: string[] = [];
  const other: string[] = [];
  const diagnostics: ReturnType<typeof DashboardErrorReportSchema.parse>[] = [];
  const pending: Promise<Response>[] = [];
  const hold = Promise.withResolvers<void>();
  let held = false;
  const mapping = { list: 'current', reply: 'known' };
  const action = { lose: false, id: '' };
  async function serve(url: string, init: RequestInit | undefined, wait: boolean) {
    const headers = new Headers(init?.headers);
    headers.set('origin', origin);
    const response = await fetch(url, { ...init, headers, signal: wait ? null : init?.signal });
    await response.clone().arrayBuffer();
    return response;
  }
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
    const saving = method === 'POST' && pathname.endsWith('/save');
    if (saving && mapping.reply === 'ambiguous') throw new TypeError('save interrupted');
    if (saving && mapping.reply === 'refused') {
      return Response.json({ state: 'error', code: 'WORKBOOK_VERSION_CONFLICT', message: 'Conflict', retryable: false }, { status: 409 });
    }
    const wait = held && name !== undefined;
    const served = serve(url, init, wait);
    pending.push(served);
    if (method === 'POST' && pathname.endsWith('/library-actions')) {
      const record = WorkbookLibraryActionResultSchema.parse(await (await served).clone().json());
      action.id = record.action.operationId;
      if (action.lose) throw new TypeError('lost action reply');
    }
    if (wait) await hold.promise;
    if (saving && mapping.reply === 'lost') {
      await served;
      throw new TypeError('lost save reply');
    }
    if (name === 'list' && mapping.list !== 'current') {
      const records = WorkbookListWireSchema.parse(await (await served).json());
      return Response.json(mapping.list === 'missing' ? [] : records.map(record => ({ ...record, createdAt: '2000-01-01T00:00:00Z' })));
    }
    return served;
  } });
  function check(list: number, catalog: number, compatibility = catalog, types = compatibility) {
    assert.deepEqual(counts, { list, catalog, compatibility, types });
  }
  return { client, mapping, action, check, busy, signals, writes, other, diagnostics, pending, hold, delay(value: boolean) { held = value; } };
}
