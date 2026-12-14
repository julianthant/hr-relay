import { readWithDeadline } from "../read-deadline.js";
import { ERROR_CATALOG, createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { PreflightRerunCommandRequestSchema, type PreflightReadinessWire, type PreflightSelection } from "../../../models/preflight/preflight-contract.js";
import type { PreflightQueries } from "./preflight-queries.js";

type Report = Extract<PreflightReadinessWire, { state: "present" }>["report"];
type PreflightReadinessState = PreflightReadinessWire | Readonly<{ state: "idle" }>
  | Readonly<{ state: "running"; lastCompleted?: Report; previous?: PreflightReadinessWire }>;
export type PreflightReadinessIdentity = Readonly<{
  configFingerprint: string; descriptorFingerprint: string; selection?: PreflightSelection;
  settingsRevision?: string;
  actorId?: string;
  selectedScope?: string;
}>;
type PreflightRead = (isCurrent: () => boolean) => Promise<PreflightReadinessWire>;

function unavailable(reason: string, lastCompleted: Report | undefined): PreflightReadinessWire {
  return { state: "unavailable", reason, ...(lastCompleted === undefined ? {} : { lastCompleted }) };
}

function runningState(state: PreflightReadinessState, lastCompleted: Report | undefined): PreflightReadinessState {
  const previous = state.state === "running" ? state.previous : state.state === "idle" ? undefined : state;
  return { state: "running", ...(lastCompleted === undefined ? {} : { lastCompleted }), ...(previous === undefined ? {} : { previous }) };
}

function identifiesReport(identity: PreflightReadinessIdentity, report: Report): boolean {
  return report.configFingerprint === identity.configFingerprint && report.descriptorFingerprint === identity.descriptorFingerprint;
}

function createPreflightObserver(identity: PreflightReadinessIdentity) {
  let state: PreflightReadinessState = { state: "idle" };
  let lastCompleted: Report | undefined;
  let epoch = 0;
  const listeners = new Set<() => void>();
  const publish = (next: PreflightReadinessState): void => { state = next; for (const listener of listeners) listener(); };
  const settle = (result: PreflightReadinessWire): void => {
    if (result.state === "present" && !identifiesReport(identity, result.report)) {
      publish(unavailable(ERROR_CATALOG.PREFLIGHT_IDENTITY_CHANGED.text, lastCompleted));
      return;
    }
    lastCompleted = result.state === "present" ? result.report : result.lastCompleted ?? lastCompleted;
    publish(result.state === "unavailable" ? { ...result, ...(lastCompleted === undefined ? {} : { lastCompleted }) } : result);
  };
  return {
    snapshot: (): PreflightReadinessState => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    invalidate: (): void => {
      epoch += 1;
      publish(unavailable(ERROR_CATALOG.PREFLIGHT_RUNTIME_CHANGED.text, lastCompleted));
    },
    observe: async (read: PreflightRead): Promise<void> => {
      const started = ++epoch;
      publish(runningState(state, lastCompleted));
      try {
        const result = await read(() => started === epoch);
        if (started === epoch) settle(result);
      } catch (error) {
        if (started === epoch) publish(unavailable(error instanceof Error ? error.message : ERROR_CATALOG.PREFLIGHT_READ_FAILED.text, lastCompleted));
      }
    },
  };
}

async function rerunThenRead(client: PreflightQueries, identity: PreflightReadinessIdentity, request: unknown, isCurrent: () => boolean): Promise<PreflightReadinessWire> {
  const command = PreflightRerunCommandRequestSchema.parse(request);
  if (command.target.expectedConfigFingerprint !== identity.configFingerprint
    || command.target.expectedDescriptorFingerprint !== identity.descriptorFingerprint
    || canonicalJsonStringify(command.target.selection ?? null) !== canonicalJsonStringify(identity.selection ?? null)
    || identity.actorId !== undefined && command.requestedBy !== identity.actorId) throw new Error(formatErrorCatalogFailure(createErrorCatalogFailure("COMMAND_RESULT_IDENTITY_MISMATCH", {})).text);
  await client.rerunPreflight(command);
  if (!isCurrent()) return { state: "unavailable", reason: ERROR_CATALOG.PREFLIGHT_RUNTIME_CHANGED.text };
  return readWithDeadline(() => client.readPreflight(identity.selection), "PREFLIGHT_READ_UNAVAILABLE");
}

export function createPreflightReadinessResource(client: PreflightQueries, identity: PreflightReadinessIdentity) {
  const observer = createPreflightObserver(identity);
  let pending: Promise<void> | undefined;
  const start = (read: PreflightRead): Promise<void> => {
    const observing = observer.observe(read).finally(() => { if (pending === observing) pending = undefined; });
    pending = observing;
    return observing;
  };
  return Object.freeze({
    snapshot: observer.snapshot,
    subscribe: observer.subscribe,
    invalidate() {
      pending = undefined;
      observer.invalidate();
    },
    read: () => pending ?? start(() => readWithDeadline(() => client.readPreflight(identity.selection), "PREFLIGHT_READ_UNAVAILABLE")),
    rerun: (request: unknown) => {
      pending = undefined;
      return start(isCurrent => rerunThenRead(client, identity, request, isCurrent));
    },
  });
}
export type PreflightReadinessResource = ReturnType<typeof createPreflightReadinessResource>;
const resources = new WeakMap<PreflightQueries, { authority: object; coordinate: string; key: string; resource: PreflightReadinessResource }>();
export function preflightReadinessResource(client: PreflightQueries, identity: PreflightReadinessIdentity, authority: object = client, provisional = false): PreflightReadinessResource {
  const coordinate = canonicalJsonStringify([identity.actorId ?? null, identity.selectedScope ?? identity.selection ?? null]);
  const current = resources.get(client);
  if (current !== undefined && (current.authority !== authority || current.coordinate !== coordinate)) resources.delete(client);
  if (provisional) return createPreflightReadinessResource(client, identity);
  const key = canonicalJsonStringify(identity);
  if (current?.authority === authority && current.coordinate === coordinate && current.key === key) return current.resource;
  const resource = createPreflightReadinessResource(client, identity);
  resources.set(client, { authority, coordinate, key, resource });
  return resource;
}
export function invalidatePreflightReadiness(client: PreflightQueries): void {
  resources.get(client)?.resource.invalidate();
}
