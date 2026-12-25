// Recovery review (History): the unresolved operation records, shown safely,
// and a way to ask again for their recorded status. This module never runs a
// change and never decides an outcome itself: `reconcile` is injected by
// privilege/service.cjs and is the existing read-only operationStatus query
// (store.recover / store.recoverOne). If that query cannot establish an
// outcome, the record stays unresolved. There is deliberately no
// mark-success, delete, evict or override path here.
//
// The window never sees an operation ID, a result, a raw error or a path.
// Each listed record carries only its category, state, age and attempt
// count, plus an ephemeral token this process issued for that listing; the
// token is the only thing a per-item request may carry back, and it is
// checked against what this process found itself. Issuing a new listing
// retires every earlier token.
const crypto = require('node:crypto');
const { OPERATION_CAP, RECOVERY_WINDOW, UNRESOLVED_STATES, OPERATION_CATEGORIES, recoveryAttemptsOf } = require('./operation-store.cjs');

const UNRESOLVED = new Set(UNRESOLVED_STATES);
const CATEGORIES = new Set(OPERATION_CATEGORIES);
const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const unavailableView = () => ({
  ok: false, unavailable: true, items: [], truncated: false,
  cap: { used: null, limit: OPERATION_CAP, full: false, known: false },
  checkBatch: RECOVERY_WINDOW,
});

// store: the operation store (read only, from here).
// reconcile: async (operationId | null) => void; null asks for the bounded
//   rotating window, an ID asks for that one record. It resolves outcomes
//   only through the existing status-query path, or leaves them unresolved.
// now/token are injected for tests (synthetic values only).
function createRecoveryReview({ store, reconcile, now = () => Date.now(), token = () => crypto.randomUUID() } = {}) {
  let tokens = new Map(); // token -> operation id (main process only)
  let inFlight = null; // one check total; identical requests coalesce, others must retry

  function view() {
    let rows;
    try { rows = store.read(); } catch { tokens = new Map(); return unavailableView(); }
    if (!Array.isArray(rows)) { tokens = new Map(); return unavailableView(); }
    const at = now();
    const pending = rows.filter((r) => r && UNRESOLVED.has(r.state));
    // Oldest first: the longest-unconfirmed records are reviewed first.
    const ageOf = (r) => {
      const started = Date.parse(r.startedAt);
      return Number.isFinite(started) ? Math.max(0, at - started) : null;
    };
    pending.sort((a, b) => (ageOf(b) ?? -1) - (ageOf(a) ?? -1));
    const issued = new Map();
    const ids = new Set(rows.filter(Boolean).map(r => r.id));
    const validToken = t => typeof t === 'string' && TOKEN.test(t) && !ids.has(t) && !tokens.has(t) && !issued.has(t);
    const items = [];
    for (const row of pending.slice(0, OPERATION_CAP)) {
      let t = token();
      for (let tries = 0; !validToken(t) && tries < 8; tries += 1) t = token();
      if (!validToken(t)) continue; // cannot issue safely: omit, never guess
      issued.set(t, row.id);
      items.push({
        token: t,
        // Evidence is the operation category only. Anything unrecognized is
        // shown as an unknown category, never echoed back raw.
        op: CATEGORIES.has(row.op) ? row.op : 'unknown',
        state: row.state,
        ageMs: ageOf(row),
        attempts: recoveryAttemptsOf(row),
      });
    }
    tokens = issued;
    return {
      ok: true, unavailable: false, items,
      truncated: pending.length > items.length,
      cap: { used: pending.length, limit: OPERATION_CAP, full: pending.length >= OPERATION_CAP, known: true },
      checkBatch: RECOVERY_WINDOW,
    };
  }

  const recordStatus = (row) => {
    if (!row) return null;
    if (UNRESOLVED.has(row.state)) return true;
    if (['completed', 'failed'].includes(row.state) && row.result?.ok === (row.state === 'completed')
      && row.result.code !== 'noAnswer' && row.result.stopped !== false) return false;
    return null;
  };
  const stillUnresolved = (id) => {
    try { return recordStatus(store.read().find((r) => r && r.id === id)); }
    catch { return null; }
  };

  function enqueue(key, work, batch = false) {
    if (inFlight?.key === key) return inFlight.run;
    if (inFlight) return Promise.resolve({ ok: false, outcome: 'unavailable', ...(batch ? { resolved: 0 } : {}), view: unavailableView() });
    const run = Promise.resolve().then(work);
    inFlight = { key, run };
    run.catch(() => {}).finally(() => { if (inFlight?.run === run) inFlight = null; });
    return run;
  }

  async function attempt(id) {
    if (typeof reconcile !== 'function') return 'unavailable';
    try { await reconcile(id); } catch { return 'unavailable'; }
    return null;
  }

  return {
    view,
    // One record, by the token this process issued for it. An unknown,
    // stale or malformed token runs nothing.
    reconcileOne(t) {
      if (typeof t !== 'string' || !TOKEN.test(t) || !tokens.has(t)) {
        return Promise.resolve({ ok: false, outcome: 'unknownItem', view: view() });
      }
      const id = tokens.get(t);
      return enqueue(`one:${t}`, async () => {
        if (tokens.get(t) !== id) return { ok: false, outcome: 'unknownItem', view: view() };
        const before = stillUnresolved(id);
        if (before !== true) return { ok: false, outcome: before === null ? 'unavailable' : 'unknownItem', view: before === null ? unavailableView() : view() };
        const failed = await attempt(id);
        const still = stillUnresolved(id);
        const outcome = failed || still === null ? 'unavailable' : still ? 'stillUnresolved' : 'resolved';
        return { ok: outcome !== 'unavailable', outcome, view: still === null ? unavailableView() : view() };
      });
    },
    // Bounded: exactly one pass of the existing rotating window
    // (RECOVERY_WINDOW records), however many are unresolved.
    reconcileAll() {
      return enqueue('all', async () => {
        let before = null;
        try { before = new Set(store.read().filter((r) => r && UNRESOLVED.has(r.state)).map((r) => r.id)); }
        catch { return { ok: false, outcome: 'unavailable', resolved: 0, view: view() }; }
        if (!before.size) return { ok: true, outcome: 'none', resolved: 0, view: view() };
        const failed = await attempt(null);
        let resolved = 0;
        if (!failed) {
          try {
            const after = new Map(store.read().filter(Boolean).map((r) => [r.id, r]));
            const statuses = [...before].map((id) => recordStatus(after.get(id)));
            if (statuses.some((s) => s === null)) return { ok: false, outcome: 'unavailable', resolved: 0, view: unavailableView() };
            resolved = statuses.filter((s) => s === false).length;
            if (resolved > RECOVERY_WINDOW) return { ok: false, outcome: 'unavailable', resolved: 0, view: view() };
          } catch { return { ok: false, outcome: 'unavailable', resolved: 0, view: view() }; }
        }
        const outcome = failed ? 'unavailable' : resolved ? 'resolvedSome' : 'stillUnresolved';
        return { ok: !failed, outcome, resolved, view: view() };
      }, true);
    },
  };
}

module.exports = { createRecoveryReview, unavailableView };
