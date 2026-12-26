// Race guards for scans and post-action reloads (pure; no React/Electron).
//
// Generation guard: every scan of a source takes the next generation number
// for that source. Only the latest generation may publish its result. A whole
// scan allocates ALL its generations synchronously at start, before any
// awaited step, so a later scan can never be overtaken by an earlier scan's
// late-allocated sub-generation, and cached data can never override a fresh
// result that was published (or a scan that started) after it was requested.
export function createGenerationGuard() {
  const current = {};
  const freshAt = {}; // key -> generation that last published a fresh result
  return {
    begin(key) {
      current[key] = (current[key] || 0) + 1;
      return current[key];
    },
    // Allocate generations for a whole scan atomically (synchronously).
    beginAll(keys) {
      const gens = {};
      for (const key of keys) gens[key] = this.begin(key);
      return gens;
    },
    isCurrent(key, generation) {
      return current[key] === generation;
    },
    generationOf(key) { return current[key] || 0; },
    // Record that `generation` published a fresh result for key.
    publishFresh(key, generation) {
      if (this.isCurrent(key, generation)) freshAt[key] = generation;
    },
    hasFresh(key) { return freshAt[key] != null; },
    // Cached data requested when generations were `atRequest` may be shown
    // only if no fresh result has been published since and no newer scan of
    // that source has started since the request.
    canApplyCached(key, atRequest) {
      // Any published fresh result is newer than cached data; any scan
      // started since the request will supersede it.
      return freshAt[key] == null && (current[key] || 0) === (atRequest?.[key] || 0);
    },
    snapshot(keys) {
      const snap = {};
      for (const key of keys) snap[key] = current[key] || 0;
      return snap;
    },
  };
}

// Testable scan controller used by useScanResults: tracks pending (refresh
// in flight) synchronously from the moment a scan starts, so destructive
// actions disable immediately — not only once cached data is marked stale.
export function createScanController({ onPendingChange } = {}) {
  const guard = createGenerationGuard();
  const pending = new Set();
  let scanEpoch = 0;
  const notify = () => onPendingChange?.(new Set(pending));
  return {
    guard,
    begin(key) {
      const g = guard.begin(key);
      pending.add(key); notify();
      return g;
    },
    beginAll(keys) {
      const gens = guard.beginAll(keys); // allocate all before any await
      for (const key of keys) pending.add(key);
      notify();
      return gens;
    },
    // Adopt a pre-allocated generation (whole-scan allocation) as pending.
    adopt(key, generation) {
      if (guard.isCurrent(key, generation)) { pending.add(key); notify(); }
      return generation;
    },
    settle(key, generation, { fresh = false } = {}) {
      const current = guard.isCurrent(key, generation);
      if (current) {
        pending.delete(key); notify();
        if (fresh) guard.publishFresh(key, generation);
      }
      return current;
    },
    // Whole-scan epoch: progress/end/cache writes belong to one scan run;
    // an older overlapping scan must never overwrite a newer run's flags.
    beginScan() { scanEpoch += 1; return scanEpoch; },
    isCurrentScan: (epoch) => epoch === scanEpoch,
    isPending: (key) => pending.has(key),
    pendingKeys: () => new Set(pending),
  };
}

// A rejected IPC promise is a failed check, never an exception escaping the
// loader and never a success: fail closed as { ok:false }.
function checkedResult(r) {
  return r && !Array.isArray(r) && typeof r === 'object' && typeof r.ok === 'boolean'
    ? r : { ok: false, error: 'no valid answer' };
}
export function combineCheckResults(...results) {
  return results.map(checkedResult).find((r) => r.ok !== true) || { ok: true };
}
export async function safeCall(fn) {
  try {
    const r = await fn();
    return checkedResult(r);
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}

export async function runActionWithReload(fn, done, onReload) {
  let r;
  try {
    r = checkedResult(await fn());
  } catch {
    r = { ok: false, error: 'no answer in time', code: 'noAnswer' };
  }
  if (!r?.ok || r.cancelled || !done) return { r, text: null, reloadError: null };
  let out;
  try {
    out = done(r.data);
  } catch (e) {
    // Building the success message/reload failed: action succeeded, reload
    // did not run. Surface distinctly, never as action failure.
    return { r, text: null, reloadError: e };
  }
  const text = typeof out === 'string' ? out : out?.text ?? null;
  let reloadError = null;
  if (out && typeof out === 'object' && out.reload) {
    onReload?.(text);
    try {
      const settled = await Promise.allSettled([].concat(out.reload));
      const bad = settled.find((s) => s.status === 'rejected');
      if (bad) reloadError = bad.reason;
      // A reload that resolves to a failed result object is also a reload
      // error, distinct from the action result.
      const failed = settled.filter((s) => s.status === 'fulfilled').flatMap((s) => [s.value].flat(Infinity))
        .find((v) => v && typeof v === 'object' && 'ok' in v && v.ok !== true);
      if (!reloadError && failed) reloadError = new Error(failed.error || 'reload failed');
    } catch (e) {
      reloadError = e;
    }
  }
  return { r, text, reloadError };
}

export const refreshDisabled = (busy) => !!busy && busy !== 'stale';
// Destructive actions disable while busy, failed, stale, OR refresh pending.
export const actionDisabled = (busy, failed, pending = false) => !!busy || !!failed || !!pending;

// No stale/failed/pending/unchecked source may authorize a destructive or
// privileged action: every dependency must have answered ok and be unlocked.
export const actionGuardDisabled = (sources, locked, keys) =>
  keys.some((k) => sources?.[k] !== 'ok' || locked(k));
