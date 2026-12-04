import { saveState } from './config.js';

export const DEFAULT_STATE_DEBOUNCE_MS = 5_000;
export const DEFAULT_STATE_MAX_DELAY_MS = 30_000;

/**
 * Coalesced single-flight async writer for runtime state (`state.json`).
 *
 * - Performs zero disk writes when clean (`dirty === false`).
 * - Debounces bursts of `markDirty()` calls while bounding staleness with `maxDelayMs`.
 * - Enforces single-flight execution: never runs overlapping writes; a dirty mark arriving
 *   mid-write schedules exactly one follow-up pass after the active write completes.
 * - Preserves `dirty = true` on transient write errors so data is not silently lost.
 * - Provides deterministic, idempotent `flush()` for graceful shutdown and explicit saves.
 */
export class StateWriter {
  constructor({
    snapshotFn,
    writeFn = (state) => saveState(state, { compact: true }),
    debounceMs = DEFAULT_STATE_DEBOUNCE_MS,
    maxDelayMs = DEFAULT_STATE_MAX_DELAY_MS,
    onError = null,
    now = () => Date.now(),
  } = {}) {
    if (typeof snapshotFn !== 'function') {
      throw new TypeError('StateWriter requires a snapshotFn function');
    }
    if (typeof writeFn !== 'function') {
      throw new TypeError('StateWriter requires a writeFn function');
    }
    this._snapshotFn = snapshotFn;
    this._writeFn = writeFn;
    const parsedDebounce = Number(debounceMs);
    this._debounceMs = Number.isFinite(parsedDebounce) && parsedDebounce >= 0 ? parsedDebounce : DEFAULT_STATE_DEBOUNCE_MS;
    const parsedMax = Number(maxDelayMs);
    this._maxDelayMs = Number.isFinite(parsedMax) && parsedMax >= 0 ? parsedMax : DEFAULT_STATE_MAX_DELAY_MS;
    this._onError = typeof onError === 'function' ? onError : null;
    this._now = typeof now === 'function' ? now : () => Date.now();
    this._dirty = false;
    this._firstDirtyAt = 0;
    this._timer = null;
    this._inFlight = null;
    this._writes = 0;
    this._coalesced = 0;
    this._lastWrittenAt = 0;
    this._stopped = false;
  }

  markDirty() {
    if (this._dirty) {
      this._coalesced += 1;
    } else {
      this._dirty = true;
      this._firstDirtyAt = this._now();
    }
    if (this._stopped || this._inFlight) return;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    const elapsed = Math.max(0, this._now() - this._firstDirtyAt);
    const delay = Math.max(0, Math.min(this._debounceMs, this._maxDelayMs - elapsed));
    if (delay === 0 && this._maxDelayMs > 0 && elapsed >= this._maxDelayMs) {
      this._runLoop({ swallowError: true }).catch(() => {});
      return;
    }
    this._timer = setTimeout(() => {
      this._timer = null;
      this._runLoop({ swallowError: true }).catch(() => {});
    }, delay);
    this._timer.unref?.();
  }

  _runLoop({ swallowError = false } = {}) {
    if (this._inFlight) return this._inFlight;
    const run = (async () => {
      while (this._dirty) {
        this._dirty = false;
        this._firstDirtyAt = 0;
        try {
          const snapshot = this._snapshotFn();
          await this._writeFn(snapshot);
          this._writes += 1;
          this._lastWrittenAt = this._now();
        } catch (err) {
          this._dirty = true;
          if (!this._firstDirtyAt) this._firstDirtyAt = this._now();
          if (this._onError) this._onError(err);
          if (!swallowError && !this._onError) throw err;
          break;
        }
      }
    })();
    this._inFlight = run;
    return run.finally(() => {
      if (this._inFlight === run) this._inFlight = null;
    });
  }

  async flush({ force = false } = {}) {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    if (force && !this._dirty && this._writes === 0) {
      this._dirty = true;
      if (!this._firstDirtyAt) this._firstDirtyAt = this._now();
    }
    if (this._inFlight) {
      try {
        await this._inFlight;
      } catch {
        // Any error from the in-flight write has already been surfaced to its caller.
      }
    }
    if (this._dirty) {
      await this._runLoop({ swallowError: false });
    }
  }

  stop() {
    this._stopped = true;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  stats() {
    return {
      writes: this._writes,
      coalesced: this._coalesced,
      dirty: this._dirty,
      inFlight: Boolean(this._inFlight),
      lastWrittenAt: this._lastWrittenAt,
    };
  }
}
