import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const objectId = z.string().regex(/^[a-f0-9]{40}$/u);
const observations = z.array(z.strictObject({
  file: z.string().regex(/^tests\/(?:[a-z0-9_-]+\/)*[a-z0-9_.-]+\.integration\.test\.ts$/u),
  blob: objectId,
  sessions: z.number().int().positive(),
  source: z.string().regex(/^https:\/\/github\.com\/julianthant\/hr-relay\/actions\/runs\/[1-9]\d*\/job\/[1-9]\d*$/u),
  commit: objectId,
})).max(31).refine(rows => new Set(rows.map(row => row.file)).size === rows.length, "Duplicate landing session file");

export function readLandingSessions(root: string, tree: ReadonlyMap<string, string>): Readonly<Record<string, number>> {
  const rows = observations.parse(JSON.parse(readFileSync(join(root, "scripts/test/landing-sessions.json"), "utf8")));
  return Object.fromEntries(rows.filter(row => tree.get(row.file) === row.blob).map(row => [row.file, row.sessions]));
}

export function balanceLandingSessions(files: readonly string[], jobs: number, weight: (file: string) => number,
  options: { durations: Readonly<Record<string, number>>; sessions: Readonly<Record<string, number>> }) {
  const { durations, sessions } = options;
  const maximum = Math.ceil(files.filter(file => durations[file] === undefined).length / jobs);
  const bins = Array.from({ length: jobs }, () => ({ files: [] as string[], load: 0, peak: 0, sessions: 0, unknown: 0 }));
  const byWeight = (a: string, b: string) => weight(b) - weight(a) || a.localeCompare(b);
  const observed = files.filter(file => sessions[file] !== undefined)
    .sort((a, b) => weight(b) - weight(a) || sessions[b] - sessions[a] || a.localeCompare(b));
  const remaining = files.filter(file => sessions[file] === undefined).sort(byWeight);
  for (const file of [...observed, ...remaining]) {
    const unmeasured = durations[file] === undefined;
    const eligible = bins.filter(bin => !unmeasured || bin.unknown < maximum);
    const preferPeak = jobs === 6 && file === remaining[0];
    const bin = eligible.reduce((least, next) => {
      if (preferPeak && next.peak !== least.peak) return next.peak < least.peak ? next : least;
      const load = next.load - least.load;
      const counts = sessions[file] === undefined ? 0 : next.sessions - least.sessions;
      return (load || counts) < 0 ? next : least;
    });
    const duration = weight(file);
    bin.files.push(file);
    bin.load += duration;
    bin.peak = Math.max(bin.peak, duration);
    if (sessions[file] !== undefined) bin.sessions += sessions[file];
    bin.unknown += Number(unmeasured);
  }
  return bins.map(bin => bin.files.sort());
}
