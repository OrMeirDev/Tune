// One request per resource for this scan, even when two adapters need the
// same page. Only share decoded data, never a Response stream or credentials.
function shareReads(read) {
  const pending = new Map();
  return key => {
    if (!pending.has(key)) pending.set(key, Promise.resolve().then(() => read(key)));
    return pending.get(key);
  };
}

async function mapCatalog(items, visit, limit = 4) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      try { out[i] = await visit(items[i]); }
      catch (error) {
        // An incomplete OEM catalog cannot authorize any installer.
        next = items.length;
        throw error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

module.exports = { shareReads, mapCatalog };
