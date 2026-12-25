// Restore-point outcome stored on a history entry, shown honestly in History:
// a fresh point, a verified recent one, none, or not recorded — never merged.
// Producer shapes at #8: drivers detail.restore / detail.result.data.restore;
// manual restore detail.result.data === 'created'|'recent'|'unavailable'
// (string); serviceOperation entries carry detail.op + detail.result.data.
const KNOWN = ['created', 'recent', 'unavailable'];
export function restoreOutcome(entry) {
  const d = entry && entry.detail;
  if (!d || typeof d !== 'object') return null;
  const relevant = entry.action === 'drivers' || entry.action === 'restore'
    || (entry.action === 'serviceOperation' && (d.op === 'drivers' || d.op === 'restore'));
  const data = d.result && typeof d.result === 'object' ? d.result.data : undefined;
  const candidates = [d.restore, typeof data === 'string' ? data : data && typeof data === 'object' ? data.restore : undefined]
    .filter((v) => v !== undefined);
  const known = [...new Set(candidates.filter((v) => KNOWN.includes(v)))];
  if (known.length === 1 && candidates.every((v) => KNOWN.includes(v))) return known[0];
  // Conflicting, garbage ('skipped', exception text), or missing on a
  // restore-relevant entry: unknown — never implied protection, never raw text.
  if (candidates.length > 0 || relevant) return 'unknown';
  return null;
}
