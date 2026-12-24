import { formatDuration, formatInstantDate } from "../../../lib/date-format.js";

export function elapsedSecondsBetween(fromIso: string, toIso: string): number {
  const from = Date.parse(fromIso);
  const to = Date.parse(toIso);
  if (Number.isNaN(from)) throw new Error(`elapsedSecondsBetween: not an ISO instant: ${fromIso}`);
  if (Number.isNaN(to)) throw new Error(`elapsedSecondsBetween: not an ISO instant: ${toIso}`);
  return Math.round((to - from) / 1000);
}

export function runTiming(
  surface: {
    readonly status: string;
    readonly startedAt: string;
    readonly endedAt: { readonly state: "present"; readonly value: string }
    | { readonly state: "absent"; readonly reason: string };
  },
  nowIso: string,
  isTerminalStatus: (status: string) => boolean,
): { text: string; title?: string } | undefined {
  if (surface.status === "queued") return undefined;
  if (surface.endedAt.state === "present") {
    return { text: formatDuration(elapsedSecondsBetween(surface.startedAt, surface.endedAt.value)) };
  }
  if (isTerminalStatus(surface.status)) {
    return { text: "duration unknown", title: surface.endedAt.reason };
  }
  return { text: formatDuration(elapsedSecondsBetween(surface.startedAt, nowIso)) };
}

export function fmtInstantDay(iso: string): string { return formatInstantDate(iso); }

export function pluralize(n: number, noun: string, pluralNoun?: string): string {
  return n === 1 ? noun : pluralNoun ?? `${noun}s`;
}

export function plural(n: number, noun: string, pluralNoun?: string): string {
  return `${n} ${pluralize(n, noun, pluralNoun)}`;
}

export const SHORT_HASH_PREFIX = 8;

export function shortHash(value: string): string {
  return value.slice(0, SHORT_HASH_PREFIX);
}

export function versionTag(version: number): string {
  return `v${String(version)}`;
}

export function fmtAppVersion(appVersion: string): string {
  const parts = appVersion.split(".");
  const [major, minor] = parts;
  if (
    parts.length < 2
    || major === undefined
    || minor === undefined
    || !/^\d+$/u.test(major)
    || !/^\d+$/u.test(minor)
  ) {
    throw new Error(
      `app version "${appVersion}" is not MAJOR.MINOR[.PATCH]; the shell's version tag prints the `
      + "first two components and will not guess at a shape it does not recognise",
    );
  }
  return `${major}.${minor}`;
}

export function appVersionTag(appVersion: string): string {
  return `app ${fmtAppVersion(appVersion)}`;
}
