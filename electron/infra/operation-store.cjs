// Main-owned IDs survive an app restart. Recovery only asks for status; no executable request is stored.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPS = new Set(['drivers', 'enable', 'clean', 'startup', 'hags', 'restore']);
const STATES = new Set(['running', 'completed', 'failed', 'unknown', 'interrupted']);
const UNRESOLVED = new Set(['running', 'unknown', 'interrupted']);
const CAP = 500, WINDOW = 16;
const uncertain = r => !r || r.code === 'noAnswer' || r.stopped === false;
// Malformed attempt counters never lose a record: anything that is not a
// non-negative safe integer counts as never attempted.
const attemptsOf = r => (Number.isSafeInteger(r.recoveryAttempts) && r.recoveryAttempts > 0 ? Math.min(r.recoveryAttempts, 1e6) : 0);

function createOperationStore({ file, now = () => new Date().toISOString(), uuid = () => crypto.randomUUID() }) {
  let recoverChain = Promise.resolve();
  function read() {
    try {
      if (fs.statSync(file).size > 8 * 1024 * 1024) throw new Error('operation index is too large');
      const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(rows) || rows.length > CAP || rows.some(r => !r || !ID.test(r.id) || !OPS.has(r.op) || !STATES.has(r.state) || !Number.isFinite(Date.parse(r.startedAt)))) throw new Error('invalid operation index');
      if (new Set(rows.map(r => r.id)).size !== rows.length) throw new Error('invalid operation index: duplicate operation id');
      return rows;
    } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  }
  function write(rows) {
    const data = JSON.stringify(rows, null, 2);
    if (Buffer.byteLength(data) > 8 * 1024 * 1024) throw new Error('operation index is too large');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp', fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  }
  function update(id, changes) {
    const rows = read(), found = rows.find(r => r.id === id);
    if (!found) throw new Error('operation is not in the local index');
    Object.assign(found, changes); write(rows);
    return found;
  }
  async function recoverOnce(query) {
    // Rotate the window: least-attempted pending rows first (never-attempted
    // before retried, stable order otherwise), so unanswerable rows cannot
    // block later ones forever. Attempts persist before querying, so
    // rotation survives a restart mid-recovery.
    const rows = read();
    const allPending = rows.filter(r => UNRESOLVED.has(r.state));
    // Normalize counters by the minimum before choosing the window: relative
    // order is preserved, counters cannot saturate at the cap and starve
    // later rows behind an equally-saturated first window.
    const minAttempts = allPending.length ? Math.min(...allPending.map(attemptsOf)) : 0;
    if (minAttempts > 0) for (const row of allPending) row.recoveryAttempts = attemptsOf(row) - minAttempts;
    const pending = [...allPending]
      .sort((a, b) => attemptsOf(a) - attemptsOf(b)).slice(0, WINDOW);
    if (pending.length) {
      const at = now();
      for (const row of pending) { row.recoveryAttempts = attemptsOf(row) + 1; row.lastRecoveryAt = at; }
      write(rows);
    } else if (minAttempts > 0) write(rows);
    for (let i = 0; i < pending.length; i += 4) await Promise.all(pending.slice(i, i + 4).map(async row => {
      let answer;
      try { answer = await query(row.id); } catch { return; }
      const d = answer?.ok && answer.data;
      if (!d || d.id !== row.id || d.op !== row.op || !STATES.has(d.state)) return;
      const current = read().find(r => r.id === row.id);
      if (!current || !UNRESOLVED.has(current.state)) return;
      if (['completed', 'failed'].includes(d.state) && (!d.result || typeof d.result.ok !== 'boolean')) return;
      update(row.id, { state: d.state, ...(d.result ? { result: d.result } : {}), ...(d.finishedAt ? { finishedAt: d.finishedAt } : {}) });
    }));
    return read();
  }
  return {
    begin(req) {
      if (!OPS.has(req.op)) throw new Error('unknown operation');
      const rows = read(), unresolved = rows.filter(r => UNRESOLVED.has(r.state));
      // Existing cap policy (unchanged from #8): resolved rows evict first;
      // unresolved rows are never evicted, and a cap full of unresolved rows
      // fails closed. There is no operator-resolution flow yet, so unknown
      // rows keep their slot until recovery confirms an outcome — this is
      // not recovery closure.
      if (unresolved.length >= CAP) throw new Error('too many operations without a confirmed result');
      let id = uuid();
      if (!ID.test(id) || rows.some(r => r.id === id)) throw new Error('operation id collision');
      const record = { id, op: req.op, state: 'running', startedAt: now() };
      const resolved = rows.filter(r => !UNRESOLVED.has(r.state));
      write([record, ...unresolved, ...resolved].slice(0, CAP));
      return record.id;
    },
    settle(id, result) { update(id, { state: uncertain(result) ? 'unknown' : result.ok ? 'completed' : 'failed', result, finishedAt: now() }); },
    // Serialized: parallel recover() calls queue instead of racing the
    // attempts write and double-querying the same window.
    recover(query) {
      const run = recoverChain.then(() => recoverOnce(query));
      recoverChain = run.catch(() => {});
      return run;
    },
    read,
  };
}
module.exports = { createOperationStore };
