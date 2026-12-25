// Pure rules for the recovery-review section (History). The main process
// already strips everything sensitive; this is the renderer's second line:
// whatever arrives, only a token, an operation category, an unresolved
// state, an age and an attempt count can reach the page. Malformed input is
// "unavailable", never an empty list that would claim nothing is pending.

export const RECOVERY_OPS = ['drivers', 'enable', 'clean', 'startup', 'hags', 'restore', 'unknown'];
export const RECOVERY_STATES = ['running', 'unknown', 'interrupted'];
const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CAP_LIMIT = 500;

const unavailable = () => ({
  unavailable: true, items: [], truncated: false,
  cap: { used: null, limit: CAP_LIMIT, full: false, known: false }, checkBatch: 16,
});

export function normalizeRecoveryView(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.ok !== true || raw.unavailable === true || !Array.isArray(raw.items)) {
    return unavailable();
  }
  const seen = new Set();
  const items = [];
  for (const item of raw.items) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.token !== 'string' || !TOKEN.test(item.token) || seen.has(item.token)) continue;
    if (!RECOVERY_STATES.includes(item.state)) continue;
    seen.add(item.token);
    items.push({
      token: item.token,
      op: RECOVERY_OPS.includes(item.op) ? item.op : 'unknown',
      state: item.state,
      ageMs: Number.isFinite(item.ageMs) && item.ageMs >= 0 ? item.ageMs : null,
      attempts: Number.isSafeInteger(item.attempts) && item.attempts > 0 ? Math.min(item.attempts, 1e6) : 0,
    });
    if (items.length >= CAP_LIMIT) break;
  }
  const capRaw = raw.cap && typeof raw.cap === 'object' ? raw.cap : {};
  const used = Number.isSafeInteger(capRaw.used) && capRaw.used >= 0 && capRaw.used <= CAP_LIMIT ? capRaw.used : null;
  if (used === null || items.length > used || (!items.length && (used !== 0 || raw.items.length !== 0))) return unavailable();
  return {
    unavailable: false,
    items,
    truncated: raw.truncated === true || (used !== null && used > items.length),
    cap: {
      used,
      limit: CAP_LIMIT,
      full: used !== null && used >= CAP_LIMIT,
      known: used !== null,
    },
    checkBatch: 16,
  };
}

// Age as a translation key + count, so English and Hebrew share the logic.
export function ageBucket(ageMs) {
  if (!Number.isFinite(ageMs) || ageMs < 0) return { key: 'rr.ageUnknown', n: 0 };
  const minutes = Math.floor(ageMs / 60000);
  if (minutes < 1) return { key: 'rr.ageNow', n: 0 };
  if (minutes < 60) return { key: 'rr.ageMinutes', n: minutes };
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return { key: 'rr.ageHours', n: hours };
  return { key: 'rr.ageDays', n: Math.floor(hours / 24) };
}

// The announcement for a reconcile result. Only an outcome the existing
// status query established may say "resolved"; everything else is honest
// about still not knowing.
export function announcementKey(result) {
  const outcome = result && typeof result === 'object' ? result.outcome : null;
  if (outcome === 'unknownItem' && result.ok === false) return 'rr.annUnknownItem';
  if (result?.ok !== true) return 'rr.annUnavailable';
  if (outcome === 'resolvedSome' && (!Number.isSafeInteger(result.resolved) || result.resolved < 1 || result.resolved > 16)) return 'rr.annUnavailable';
  switch (outcome) {
    case 'resolved': return 'rr.annResolved';
    case 'resolvedSome': return 'rr.annResolvedSome';
    case 'stillUnresolved': return 'rr.annStill';
    case 'none': return 'rr.annNone';
    case 'unknownItem': return 'rr.annUnknownItem';
    default: return 'rr.annUnavailable';
  }
}

// Keyboard flow for the per-item buttons (native Tab still reaches every
// button; arrows move within the list, Escape returns to the heading).
export function nextItemIndex(current, count, key) {
  if (!Number.isSafeInteger(count) || count <= 0) return -1;
  const at = Number.isSafeInteger(current) && current >= 0 && current < count ? current : 0;
  switch (key) {
    case 'ArrowDown': return (at + 1) % count;
    case 'ArrowUp': return (at - 1 + count) % count;
    case 'Home': return 0;
    case 'End': return count - 1;
    default: return at;
  }
}

export function escapeTarget(key) {
  return key === 'Escape' ? 'heading' : null;
}
