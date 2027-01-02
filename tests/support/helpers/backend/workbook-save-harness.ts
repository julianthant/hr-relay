import type { DashboardApp } from '../../../../src/backend/transports/http/routes/api-types.js';
import { createWorkbookLibraryQueries } from '../../../../src/dashboard/client/queries/workbook-library-queries.js';
import { createDashboardTransport } from '../../../../src/dashboard/client/transport.js';

export const workbook = { name: "Dates.xlsx", themes: [], hasFormulas: false, sheets: [{ id: "sheet", name: "Dates", width: 1, hidden: [], rows: [{ id: "row", cells: [{ value: new Date("2026-01-01T00:00:00.000Z") }] }] }] };
export function workbookClient(app: DashboardApp, send: (request: Request) => Promise<Response> = async request => app.request(request)) {
  return createWorkbookLibraryQueries(createDashboardTransport({ baseUrl: 'http://localhost', fetchImpl: async (url, init) => {
    const request = new Request(url, init);
    request.headers.set('host', new URL(url).host);
    return send(request);
  } }));
}
