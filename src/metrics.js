const instances = new WeakMap();
const buckets = [0.05, 0.1, 0.5, 1, 5, 15, 60, 180, 600];
export function metricsFor(config) {
  let value = instances.get(config);
  if (!value) { value = new ProxyMetrics(); instances.set(config, value); }
  return value;
}
export class RecentRingBuffer {
  constructor(capacity = 10_000) {
    const cap = Math.max(1, Math.floor(Number(capacity) || 10_000));
    this._capacity = cap;
    this._buf = new Array(cap);
    this._head = 0;
    this._size = 0;
  }

  get length() {
    return this._size;
  }

  push(item) {
    if (this._size === this._capacity) {
      this._buf[this._head] = item;
      this._head = (this._head + 1) % this._capacity;
    } else {
      this._buf[(this._head + this._size) % this._capacity] = item;
      this._size++;
    }
    return this._size;
  }

  shift() {
    if (this._size === 0) return undefined;
    const item = this._buf[this._head];
    this._buf[this._head] = undefined;
    this._head = (this._head + 1) % this._capacity;
    this._size--;
    return item;
  }

  pruneBefore(cutoff) {
    let removed = 0;
    while (this._size > 0 && this._buf[this._head].at < cutoff) {
      this._buf[this._head] = undefined;
      this._head = (this._head + 1) % this._capacity;
      this._size--;
      removed++;
    }
    return removed;
  }

  clear() {
    for (let i = 0; i < this._size; i++) {
      this._buf[(this._head + i) % this._capacity] = undefined;
    }
    this._head = 0;
    this._size = 0;
  }

  *[Symbol.iterator]() {
    for (let i = 0; i < this._size; i++) {
      yield this._buf[(this._head + i) % this._capacity];
    }
  }
}

export class ProxyMetrics {
  constructor() {
    this.active = 0;
    this.recent = new RecentRingBuffer(10_000);
    this.firstToken = { count: 0, sum: 0, buckets: buckets.map(() => 0) };
    this.responses = new Map();
    this.rpmLimited = new Map();
    this.duration = { count: 0, sum: 0, buckets: buckets.map(() => 0) };
    this.headers = { count: 0, sum: 0, buckets: buckets.map(() => 0) };
  }
  recordRpmLimit(client = 'anonymous') {
    const key = String(client || 'anonymous');
    if (!this.rpmLimited.has(key) && this.rpmLimited.size >= 1000) {
      const oldest = this.rpmLimited.keys().next().value;
      if (oldest !== undefined) this.rpmLimited.delete(oldest);
    }
    this.rpmLimited.set(key, (this.rpmLimited.get(key) || 0) + 1);
  }
  start(res) {
    const started = performance.now(); this.active++;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true; this.active--;
      const status = res.writableFinished ? String(res.statusCode) : '499';
      this.recent.push({ at: Date.now(), failed: /^5/.test(status) || status === '499' });
      this.prune();
      this.responses.set(status, (this.responses.get(status) || 0) + 1);
      observe(this.duration, (performance.now() - started) / 1000);
      res.off('finish', finish); res.off('close', finish);
    };
    res.once('finish', finish); res.once('close', finish);
    let tokenObserved = false;
    return () => {
      if (tokenObserved) return;
      tokenObserved = true;
      observe(this.firstToken, (performance.now() - started) / 1000);
    };
  }
  observeHeaders(seconds) { observe(this.headers, seconds); }
  prune() {
    this.recent.pruneBefore(Date.now() - 5 * 60_000);
  }
  alerts() {
    this.prune();
    let failures = 0;
    for (const r of this.recent) if (r.failed) failures++;
    return [{ name: 'high_error_rate', firing: this.recent.length >= 20 && failures / this.recent.length > 0.1,
      requests: this.recent.length, failures, windowSeconds: 300 }];
  }
  render(extra = null) {
    const lines = ['# TYPE agentlb_active_requests gauge', `agentlb_active_requests ${this.active}`, '# TYPE agentlb_responses_total counter'];
    for (const [status, count] of this.responses) lines.push(`agentlb_responses_total{status="${status}"} ${count}`);
    for (const [name, hist] of [['request_duration_seconds', this.duration], ['upstream_headers_seconds', this.headers], ['time_to_first_token_seconds', this.firstToken]]) {
      const metric = `agentlb_${name}`;
      lines.push(`# TYPE ${metric} histogram`);
      buckets.forEach((boundary, i) => lines.push(`${metric}_bucket{le="${boundary}"} ${hist.buckets[i]}`));
      lines.push(`${metric}_bucket{le="+Inf"} ${hist.count}`, `${metric}_count ${hist.count}`, `${metric}_sum ${hist.sum}`);
    }
    if (this.rpmLimited.size > 0) {
      lines.push('# TYPE agentlb_rpm_limited_total counter');
      for (const [client, count] of this.rpmLimited) {
        lines.push(`agentlb_rpm_limited_total{client="${escapeLabel(client)}"} ${count}`);
      }
    }
    if (extra && typeof extra.openCircuitBreakers === 'number' && Number.isFinite(extra.openCircuitBreakers)) {
      lines.push('# TYPE agentlb_circuit_breakers_open gauge', `agentlb_circuit_breakers_open ${extra.openCircuitBreakers}`);
    }
    if (extra && typeof extra.drainingAccounts === 'number' && Number.isFinite(extra.drainingAccounts)) {
      lines.push('# TYPE agentlb_accounts_draining gauge', `agentlb_accounts_draining ${extra.drainingAccounts}`);
    }
    if (extra?.promptCache && typeof extra.promptCache === 'object') {
      const pc = extra.promptCache;
      if (typeof pc.cacheHitRatio === 'number' && Number.isFinite(pc.cacheHitRatio)) {
        lines.push('# TYPE agentlb_prompt_cache_hit_ratio gauge', `agentlb_prompt_cache_hit_ratio ${pc.cacheHitRatio}`);
      }
      if (typeof pc.estimatedSavingsUsd === 'number' && Number.isFinite(pc.estimatedSavingsUsd)) {
        lines.push('# TYPE agentlb_prompt_cache_savings_usd gauge', `agentlb_prompt_cache_savings_usd ${pc.estimatedSavingsUsd}`);
      }
      if (typeof pc.cacheBreaks === 'number' && Number.isFinite(pc.cacheBreaks)) {
        lines.push('# TYPE agentlb_prompt_cache_breaks_total gauge', `agentlb_prompt_cache_breaks_total ${pc.cacheBreaks}`);
      }
    }
    if (extra?.fleetCapacity?.overall && typeof extra.fleetCapacity.overall === 'object') {
      const ov = extra.fleetCapacity.overall;
      const r5 = Number.isFinite(ov.remaining5hRatio) ? ov.remaining5hRatio : 0;
      const r24 = Number.isFinite(ov.remaining24hRatio) ? ov.remaining24hRatio : 0;
      lines.push(
        '# TYPE agentlb_fleet_capacity_ratio gauge',
        `agentlb_fleet_capacity_ratio{window="5h"} ${r5}`,
        `agentlb_fleet_capacity_ratio{window="24h"} ${r24}`,
      );
      if (extra.fleetCapacity.tiers && typeof extra.fleetCapacity.tiers === 'object') {
        lines.push('# TYPE agentlb_fleet_tier_capacity_ratio gauge');
        for (const [tier, info] of Object.entries(extra.fleetCapacity.tiers)) {
          if (!info || typeof info !== 'object') continue;
          const t5 = Number.isFinite(info.remaining5hRatio) ? info.remaining5hRatio : 0;
          const t24 = Number.isFinite(info.remaining24hRatio) ? info.remaining24hRatio : 0;
          lines.push(
            `agentlb_fleet_tier_capacity_ratio{tier="${escapeLabel(tier)}",window="5h"} ${t5}`,
            `agentlb_fleet_tier_capacity_ratio{tier="${escapeLabel(tier)}",window="24h"} ${t24}`,
          );
        }
      }
    }
    const alertList = Array.isArray(extra?.alerts) ? extra.alerts : this.alerts();
    lines.push('# TYPE agentlb_alert gauge');
    for (const alert of alertList) {
      lines.push(`agentlb_alert{name="${escapeLabel(alert.name)}"} ${Number(Boolean(alert.firing))}`);
    }
    return lines.join('\n') + '\n';
  }
}
function escapeLabel(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}
function observe(hist, seconds) {
  hist.count++; hist.sum += seconds;
  buckets.forEach((boundary, i) => { if (seconds <= boundary) hist.buckets[i]++; });
}
