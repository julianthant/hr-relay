import { bindG4LogPush } from "./read-lanes-log-push.js";

function insert(source: string, anchor: string, code: string): string {
  if (source.split(anchor).length !== 2) throw new Error(`speed-profile-probe-seam-changed: ${anchor}`);
  return source.replace(anchor, () => code);
}

function wrap(source: string, expression: string, metric: string) {
  return insert(source, expression, `globalThis.relaySpeed.time("${metric}", () => ${expression})`);
}

function streamProbe(source: string) {
  const start = 'app.get("/events/v1", async (c) => {';
  const body = "dashboardEventStreamBody(connection, lifecycle)";
  return insert(insert(source, start, start + " const requestAt = performance.now();"), body,
    "dashboardEventStreamBody(connection, lifecycle, query.deferMonthCounts === undefined ? undefined : globalThis.relaySpeed.request(requestAt))");
}

function frameProbe(source: string) {
  const signature = "lifecycle?: Parameters<typeof streamBody>[2]";
  return insert(insert(source, signature, signature + ", requestAt?: number"), "return streamBody(connection, sseSerialize, lifecycle);", `
    let framed;
    return streamBody(connection, envelope => {
      const text = sseSerialize(envelope);
      if (requestAt !== undefined && envelope.type === "snapshot" && framed === undefined) {
        if (!envelope.monthCountsPending) throw new Error("speed-profile-month-counts-not-deferred");
        framed = performance.now() - requestAt;
      }
      if (requestAt !== undefined && envelope.monthCountResult !== undefined) {
        if (framed === undefined || envelope.monthCountResult.state !== "available") throw new Error("speed-profile-month-counts-order");
        globalThis.relaySpeed.day(requestAt, framed);
        requestAt = undefined;
      }
      return text;
    }, lifecycle);`);
}

export function speedPatch(url: string, source: string): string {
  if (url.endsWith("/dashboard/dashboard-wiring.ts")) return bindG4LogPush(source, "globalThis.relaySpeed");
  if (url.endsWith("/routes/shell-reads.ts")) return streamProbe(source);
  if (url.endsWith("/subscriptions/sse-response.ts")) return frameProbe(source);
  if (url.endsWith("/composition/runtime-composition.ts")) {
    const prefix = "write(`dashboard BFF listening";
    return insert(source, prefix, "globalThis.relaySpeed.listening(); " + prefix);
  }
  if (url.endsWith("/queries/canonical-runs.ts")) {
    const first = wrap(source, 'reader.list({ disposition: "live", limit: pageSize })', "list-turn");
    return wrap(first, 'reader.list({ disposition: "live", limit: pageSize, cursor })', "list-turn");
  }
  if (url.endsWith("/profiles/profile-runtime-storage.ts"))
    return wrap(source, "AuthorityDatabase.open(admission, selectedAuthorityOptions(stateRoot), input.clock, undefined, undefined, undefined, input.credentials, slowOperations.hook)", "authority-open");
  if (url.endsWith("/profiles/selected-context-preparation.ts")) {
    const start = "const database = await AuthorityDatabase.openObserved";
    return insert(insert(source, start, "const cpu = process.threadCpuUsage(); " + start), "return { database, slowOperations };",
      'globalThis.relaySpeed.cpu("authority-open", cpu); return { database, slowOperations };');
  }
  return source;
}
