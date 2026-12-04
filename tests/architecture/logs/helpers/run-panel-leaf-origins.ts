import type { SurfaceLeaf } from "./redaction-surface-audit/schema-leaves.js";
import type { SurfaceLeafOrigin } from "./redaction-surface-audit/surface-contract.js";

/** Streamed panel values, committed notes and settings keep the origins of their route fields. */
function streamedPanelLeafOrigins(routeLeafOrigins: readonly SurfaceLeafOrigin[], streamLeaves: readonly SurfaceLeaf[]) {
  const carried = new Set(streamLeaves.map(({ path }) => path));
  const prefixes: readonly (readonly [string, string, string])[] = [
    ["wire/run-detail", "", "rows[].value.detail."],
    ["wire/run-detail-section", "", "rows[].value.sections[]."],
    ["wire/run-detail-section", "payload.", "rows[].value.logs."],
    ["wire/run-detail-section", "payload.notes[].", "notes[]."],
    ["wire/editable-settings", "", "rows[].value.value."],
  ];
  const derived = new Map<string, SurfaceLeafOrigin>();
  for (const entry of routeLeafOrigins) {
    for (const [surface, strip, prefix] of prefixes) {
      if (entry.surface !== surface || !entry.path.startsWith(strip)) continue;
      const path = `${prefix}${entry.path.slice(strip.length)}`;
      if (carried.has(path)) derived.set(path, { ...entry, surface: "wire/stream-envelope", path });
    }
  }
  return [...derived.values()];
}

function batchedPanelLeafOrigins(streamOrigins: readonly SurfaceLeafOrigin[], batchLeaves: readonly SurfaceLeaf[]) {
  const carried = new Set(batchLeaves.map(({ path }) => path));
  const prefix = "rows[].value.";
  return streamOrigins.flatMap(entry => {
    if (!entry.path.startsWith(prefix)) return [];
    const path = `[].${entry.path.slice(prefix.length)}`;
    return carried.has(path) ? [{ ...entry, surface: "wire/run-panel-batch", path }] : [];
  });
}

export function runPanelLeafOrigins(routeLeafOrigins: readonly SurfaceLeafOrigin[], streamLeaves: readonly SurfaceLeaf[],
  batchLeaves: readonly SurfaceLeaf[]): readonly SurfaceLeafOrigin[] {
  const streamOrigins = streamedPanelLeafOrigins(routeLeafOrigins, streamLeaves);
  return [...streamOrigins, ...batchedPanelLeafOrigins(streamOrigins, batchLeaves)];
}
