import { freshLive } from './live-freshness.mjs';

// Both diagnostics and gauges show the hottest current adapter. Prefer live
// readings for a known adapter, retain fresh Windows-only adapters as well.
function hottestGpu(live, snapshot) {
  const valid = g => Number.isFinite(g?.tempC) && g.tempC >= 1 && g.tempC <= 149;
  const key = g => String(g.name || '').trim().replace(/\s+/g, ' ').toLowerCase();
  const readings = [].concat(live?.gpuTemps || []).filter(valid);
  const fallback = [].concat(snapshot?.gpuTemps || []).filter(valid);
  const extra = fallback.filter(g => !key(g) || readings.filter(x => key(x) === key(g)).length !== 1
    || fallback.filter(x => key(x) === key(g)).length !== 1);
  return [...readings, ...extra].reduce((top, g) => !top || g.tempC > top.tempC ? g : top, null);
}

// Process lists are snapshots; top-level gauges must stop looking live once a read is too old.
export function performanceReadings(live, perf, now = Date.now()) {
  const age = now - Date.parse(perf?.refreshedAt || '');
  const fresh = Number.isFinite(age) && age >= -1000 && age <= 10000;
  const current = freshLive(live, now);
  const valid = v => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  const ramTotalGB = current ? (valid(current.ramTotalBytes) ? current.ramTotalBytes / 1024 ** 3 : null) : fresh && valid(perf?.ramTotalGB) ? perf.ramTotalGB : null;
  const ramUsedGB = current ? (valid(current.ramUsedBytes) ? current.ramUsedBytes / 1024 ** 3 : null) : fresh && valid(perf?.ramFreeGB) && ramTotalGB != null ? ramTotalGB - perf.ramFreeGB : null;
  return {
    cpuLoad: current ? current.cpuLoad : fresh ? perf.cpuLoad : null,
    ramUsedGB, ramFreeGB: ramTotalGB != null && ramUsedGB != null ? ramTotalGB - ramUsedGB : null,
    gpu: hottestGpu(current, fresh ? perf : null),
    live: current || (fresh ? perf : null),
  };
}
