// Cleanup consent defaults: only plain temp/cache categories start checked.
// Crash reports (support may want them), browser caches and Windows Update
// setup files start unchecked — inaction must not mean broadest deletion.
// Unknown categories (future/malformed scan data) never start checked.
export const SAFE_DEFAULT_KEYS = ['userTemp', 'winTemp', 'thumbs'];
const validCat = (c) => c && typeof c.key === 'string' && c.key.length > 0
  && Number.isFinite(c.bytes) && c.bytes > 0;
export const defaultSelection = (junk) => Object.fromEntries(
  (Array.isArray(junk) ? junk : []).filter((c) => c && typeof c.key === 'string')
    .map((c) => [c.key, validCat(c) && SAFE_DEFAULT_KEYS.includes(c.key)]));
// A rescan must not silently reset choices the user already made: keep explicit
// toggles for categories still present, default only newly-seen ones.
export function mergeSelection(prev, junk) {
  const next = defaultSelection(junk);
  for (const k of Object.keys(next)) if (prev && typeof prev[k] === 'boolean') next[k] = prev[k];
  // A category that became empty can never stay checked.
  for (const c of (Array.isArray(junk) ? junk : [])) if (c && !validCat(c)) next[c.key] = false;
  return next;
}
// What the confirmation must name: categories, file count, size, admin scope.
// Unknown-but-checked categories are named too — understating deletion is worse.
export function confirmSummary(chosen) {
  const seen = new Set(); const list = [];
  for (const c of (Array.isArray(chosen) ? chosen : [])) {
    if (!validCat(c) || seen.has(c.key)) continue;
    seen.add(c.key); list.push(c);
  }
  return {
    keys: list.map((c) => c.key),
    categories: list.length,
    files: list.reduce((s, c) => s + (Number.isFinite(c.files) && c.files > 0 ? Math.floor(c.files) : 0), 0),
    bytes: list.reduce((s, c) => s + c.bytes, 0),
    needsAdmin: list.some((c) => c.admin === true),
  };
}
// The confirm gate itself: empty selection never asks, cancel never deletes.
export function requestCleanup(chosen, confirm) {
  const selected = new Map();
  for (const c of (Array.isArray(chosen) ? chosen : [])) {
    if (!validCat(c)) continue;
    const previous = selected.get(c.key);
    // Conflicting counts or elevation scope cannot be accurately disclosed.
    if (previous && (previous.bytes !== c.bytes || previous.files !== c.files || previous.admin !== c.admin)) return null;
    if (!previous) selected.set(c.key, c);
  }
  const exact = [...selected.values()];
  const sum = confirmSummary(exact);
  if (sum.categories === 0 || sum.bytes <= 0) return null;
  return confirm(sum) === true ? exact : null;
}
