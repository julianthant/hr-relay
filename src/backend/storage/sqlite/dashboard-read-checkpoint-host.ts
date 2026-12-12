import { watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import type { Clock } from "../../../rules/time/clock.js";
import { fileStatus } from "../file-identity.js";
import type { AuthorityDatabase } from "./authority-database.js";
import type { LaneReadCheckpoint } from "./dashboard-read-protocol.js";

export const WAL_CHECKPOINT_DEFAULTS: Readonly<{ thresholdBytes: number; minRetryMs: number; maxRetryMs: number }> = Object.freeze({ thresholdBytes: 4 * 1024 * 1024, minRetryMs: 250, maxRetryMs: 2_000 });
export interface WalCheckpointAttempt extends LaneReadCheckpoint {
  readonly atMs: number;
  readonly walBytesAfter: number;
}
interface CheckpointHostInput {
  readonly path: string;
  readonly database: AuthorityDatabase;
  readonly clock: Clock;
  readonly checkpoint?: Partial<typeof WAL_CHECKPOINT_DEFAULTS>;
  readonly reserve: () => (() => void) | undefined;
  readonly onWal: () => void;
}

export class DashboardCheckpointHost {
  readonly #input: CheckpointHostInput;
  readonly #policy: typeof WAL_CHECKPOINT_DEFAULTS;
  readonly #walPath: string;
  readonly #checkpoints: WalCheckpointAttempt[] = [];
  #walPeakBytes = 0;
  #closed = false;
  #checkpointing = false;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #retryDelayMs: number;
  #releaseCustody: (() => void) | undefined;
  #walWatch: FSWatcher | undefined;

  constructor(input: CheckpointHostInput) {
    this.#input = input;
    this.#policy = { ...WAL_CHECKPOINT_DEFAULTS, ...input.checkpoint };
    this.#walPath = `${input.path}-wal`;
    this.#retryDelayMs = this.#policy.minRetryMs;
  }

  #walBytes(): number {
    const size = Number(fileStatus(this.#walPath, true)?.size ?? 0);
    this.#walPeakBytes = Math.max(this.#walPeakBytes, size);
    return size;
  }

  #beginCheckpoint(): void {
    if (this.#checkpointing || this.#closed) return;
    const reservation = this.#input.reserve();
    if (reservation === undefined) { this.#scheduleRetry(); return; }
    this.#checkpointing = true;
    try { reservation(); }
    catch { this.finish(undefined); }
  }

  #scheduleRetry(): void {
    if (this.#closed || this.#retryTimer !== undefined) return;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      if (this.#closed) return;
      if (this.#walBytes() === 0) { this.#retryDelayMs = this.#policy.minRetryMs; return; }
      this.#beginCheckpoint();
    }, this.#retryDelayMs);
    this.#retryTimer.unref();
    this.#retryDelayMs = Math.min(this.#retryDelayMs * 2, this.#policy.maxRetryMs);
  }

  finish(row: LaneReadCheckpoint | undefined): void {
    this.#checkpointing = false;
    const after = this.#walBytes();
    if (row !== undefined) this.#checkpoints.push(Object.freeze({ atMs: this.#input.clock.nowMs(), ...row, walBytesAfter: after }));
    if (row === undefined || row.busy !== 0 || after > 0) this.#scheduleRetry();
    else this.#retryDelayMs = this.#policy.minRetryMs;
  }

  #observeWal(): void {
    if (!this.#checkpointing && this.#retryTimer === undefined && this.#walBytes() > this.#policy.thresholdBytes) this.#beginCheckpoint();
  }

  take(fail: (error: unknown) => void): void {
    if (this.#releaseCustody !== undefined || this.#closed) return;
    this.#releaseCustody = this.#input.database.history.holdCheckpointCustody();
    const walName = basename(this.#walPath);
    this.#walWatch = watch(dirname(this.#walPath), { persistent: false }, (_event, name) => {
      if (name !== walName && name !== null) return;
      try { this.#input.onWal(); this.#observeWal(); } catch (error) { fail(error); }
    });
    this.#walWatch.on("error", fail);
    this.#observeWal();
  }

  release(): void {
    this.#walWatch?.close();
    this.#walWatch = undefined;
    this.#releaseCustody?.();
    this.#releaseCustody = undefined;
  }

  status() {
    return { walPeakBytes: this.#walPeakBytes, checkpoints: Object.freeze([...this.#checkpoints]), retryPending: this.#retryTimer !== undefined };
  }

  close(): void {
    this.#closed = true;
    this.release();
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
  }
}
