// A damaged nested value must never reach a React child, .join or .map.
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string';
const strings = value => value == null || (Array.isArray(value) && value.every(text));
const results = value => value == null || (Array.isArray(value) && value.every(r => object(r)
  && (r.title == null || text(r.title)) && (r.id == null || text(r.id))
  && (r.code == null || Number.isInteger(r.code))));

export function validHistoryEntry(h) {
  if (!object(h) || !text(h.action) || !h.action || h.action === 'historyDamaged'
    || !object(h.detail) || (h.id != null && !text(h.id))
    || !text(h.at) || !Number.isFinite(Date.parse(h.at))) return false;
  const d = h.detail;
  if (!strings(d.items) || !strings(d.cats) || !strings(d.completed) || !strings(d.busy)
    || !results(d.results) || !results(d.result?.data?.results)) return false;
  if (d.result != null && (!object(d.result) || (d.result.error != null && !text(d.result.error)))) return false;
  if (h.action === 'serviceOperation' && d.op === 'clean' && d.result?.data != null) {
    const clean = d.result.data;
    if (!object(clean) || !strings(clean.busy)
      || (clean.skipped != null && (!Number.isSafeInteger(clean.skipped) || clean.skipped < 0))) return false;
  }
  if (d.freed != null && (!Number.isFinite(d.freed) || d.freed < 0)) return false;
  if (d.skipped != null && (!Number.isSafeInteger(d.skipped) || d.skipped < 0)) return false;
  for (const key of ['file', 'name', 'title', 'op', 'operationState', 'key', 'operationId']) {
    if (d[key] != null && !text(d[key])) return false;
  }
  if (d.version != null && !text(d.version) && !Number.isFinite(d.version)) return false;
  return true;
}
