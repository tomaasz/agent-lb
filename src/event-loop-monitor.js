import { performance } from 'node:perf_hooks';

const DEFAULT_INTERVAL_MS = 1_000;
const DEFAULT_WARN_LAG_MS = 500;
const DEFAULT_WARN_COOLDOWN_MS = 30_000;
const WINDOW_SIZE = 60;

// A deliberately small watchdog for a failure an HTTP health endpoint cannot
// report: if the event loop is wedged, the endpoint itself cannot run. The
// delayed timer writes one bounded warning after JavaScript becomes schedulable
// again, leaving evidence in the service log without emitting request content.
export function startEventLoopMonitor({
  intervalMs = DEFAULT_INTERVAL_MS,
  warnLagMs = DEFAULT_WARN_LAG_MS,
  warnCooldownMs = DEFAULT_WARN_COOLDOWN_MS,
  now = () => performance.now(),
  schedule = setInterval,
  cancel = clearInterval,
  log = (message) => console.error(message),
} = {}) {
  let expectedAt = now() + intervalMs;
  let lastLagMs = 0;
  let maxLagMs = 0;
  let stallCount = 0;
  let lastStallAt = null;
  let lastWarningClock = -Infinity;

  const lagRing = new Float64Array(WINDOW_SIZE);
  const scratch = new Float64Array(WINDOW_SIZE);
  let lagHead = 0;
  let lagCount = 0;

  function computeWindowPercentiles() {
    if (lagCount === 0) return { p95LagMs: 0, p99LagMs: 0 };
    const view = scratch.subarray(0, lagCount);
    for (let i = 0; i < lagCount; i += 1) {
      view[i] = lagRing[i];
    }
    view.sort();
    const p95Idx = Math.min(lagCount - 1, Math.ceil(lagCount * 0.95) - 1);
    const p99Idx = Math.min(lagCount - 1, Math.ceil(lagCount * 0.99) - 1);
    return {
      p95LagMs: view[p95Idx],
      p99LagMs: view[p99Idx],
    };
  }

  const timer = schedule(() => {
    const current = now();
    const lag = Math.max(0, current - expectedAt);
    expectedAt = current + intervalMs;
    lastLagMs = Math.round(lag);
    maxLagMs = Math.max(maxLagMs, lastLagMs);
    lagRing[lagHead] = lastLagMs;
    lagHead = (lagHead + 1) % WINDOW_SIZE;
    if (lagCount < WINDOW_SIZE) lagCount += 1;
    if (lag < warnLagMs) return;

    stallCount += 1;
    lastStallAt = new Date().toISOString();
    if (current - lastWarningClock < warnCooldownMs) return;
    lastWarningClock = current;
    log(`[AgentLB] Event loop stalled: lag=${Math.round(lag)}ms (threshold=${warnLagMs}ms, stalls=${stallCount})`);
  }, intervalMs);
  timer.unref?.();

  return {
    status: () => {
      const { p95LagMs, p99LagMs } = computeWindowPercentiles();
      return { lastLagMs, maxLagMs, stallCount, lastStallAt, warnLagMs, p95LagMs, p99LagMs, windowSamples: lagCount };
    },
    stop: () => cancel(timer),
  };
}
