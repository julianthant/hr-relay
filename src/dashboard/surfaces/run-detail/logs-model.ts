import type { z } from "zod";
import {
  LogPageCursorSchema,
  type LogRowWire,
  type NotePageSchema,
} from "../../../models/dashboard/run-detail.js";

export type NotePage = z.infer<typeof NotePageSchema>;

function requireLiveLogRows(page: NotePage, requestedCursor: string): readonly LogRowWire[] {
  if (page.rows === undefined) {
    throw new Error(
      `live log page for run ${String(page.runId)} at cursor ${requestedCursor} is missing rows`,
    );
  }
  return page.rows;
}

export function logRowsOf(page: NotePage | undefined, requestedCursor: string): readonly LogRowWire[] {
  if (page === undefined) return [];
  return requireLiveLogRows(page, requestedCursor).toSorted((left, right) => left.sequence - right.sequence);
}

interface LogCursorIdentity {
  readonly digest: string;
  readonly offset: number;
}

function logCursorIdentity(cursor: string, runId: NotePage["runId"]): LogCursorIdentity {
  const parsed = LogPageCursorSchema.safeParse(cursor);
  if (!parsed.success) {
    throw new Error(`log continuation for run ${String(runId)} has invalid live cursor ${cursor}`);
  }
  const [, digest, offsetText] = parsed.data.split(":");
  if (digest === undefined || offsetText === undefined) {
    throw new Error(`log continuation for run ${String(runId)} has incomplete live cursor ${cursor}`);
  }
  return { digest, offset: Number(offsetText) };
}

function lastSequence(pages: readonly NotePage[]): number {
  return Math.max(...(pages.findLast(page => page.rows?.length)?.rows ?? []).map(row => row.sequence));
}

export function addLogPage(pages: NotePage[], requestedCursor: string, next: NotePage): void {
  const page = pages[pages.length - 1];
  if (page.nextCursor.state !== "present" || page.nextCursor.value !== requestedCursor) {
    const ownedCursor = page.nextCursor.state === "present" ? page.nextCursor.value : page.nextCursor.reason;
    throw new Error(
      `cannot append cursor ${requestedCursor}: current run ${String(page.runId)} owns ${ownedCursor}`,
    );
  }
  if (page.runId !== next.runId) throw new Error(`cannot append logs for ${String(next.runId)} to ${String(page.runId)}`);
  const requested = logCursorIdentity(requestedCursor, page.runId);
  if (next.nextCursor.state === "present") {
    const returned = logCursorIdentity(next.nextCursor.value, page.runId);
    if (returned.digest !== requested.digest) {
      throw new Error(
        `log continuation for run ${String(page.runId)} at cursor ${requestedCursor} returned snapshot digest `
        + `${returned.digest}; expected ${requested.digest}`,
      );
    }
  }
  let previousSequence = Math.max(requested.offset - 1, lastSequence(pages));
  for (const row of requireLiveLogRows(next, requestedCursor)) {
    if (row.sequence === previousSequence) throw new Error(`duplicate log sequence ${String(row.sequence)} in append page`);
    if (row.sequence < previousSequence) {
      throw new Error(
        `log continuation for run ${String(page.runId)} at cursor ${requestedCursor} must strictly increase `
        + `after sequence ${String(previousSequence)}; received ${String(row.sequence)}`,
      );
    }
    previousSequence = row.sequence;
  }
  pages.push(next);
}

export function joinLogPages(pages: readonly NotePage[]): NotePage {
  const last = pages[pages.length - 1];
  if (pages.length === 1) return last;
  const rows = pages.flatMap((page, index) => logRowsOf(page, `page-${String(index)}`));
  const dryRunPreview = pages.findLast(page => page.dryRunPreview !== undefined)?.dryRunPreview;
  return {
    runId: last.runId,
    ...(dryRunPreview === undefined ? {} : { dryRunPreview }),
    rows,
    notes: rows.flatMap(row => row.kind === "note" ? [row.note] : []),
    nextCursor: last.nextCursor,
  };
}
