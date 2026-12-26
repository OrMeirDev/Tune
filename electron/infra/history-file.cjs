// Quarantine malformed history before the next append. Unreadable files (EACCES,
// disk errors etc.) must not be treated as a new profile or overwritten.
const fs = require('node:fs');
const crypto = require('node:crypto');
const { writeSettingsFile } = require('./settings-file.cjs');

function historyFileStore(file, io = fs) {
  function load() {
    let bytes;
    try { bytes = io.readFileSync(file); }
    catch (error) { if (error.code === 'ENOENT') return { rows: [] }; throw error; }
    try {
      const rows = JSON.parse(bytes.toString('utf8'));
      if (Array.isArray(rows)) return { rows };
    } catch { /* preserve the original bytes, even invalid UTF-8 */ }
    return { rows: [{ action: 'historyDamaged', detail: {} }], damaged: bytes };
  }
  return {
    read: () => load().rows,
    add(action, detail) {
      const { rows, damaged } = load();
      if (damaged) io.writeFileSync(file + '.' + crypto.randomUUID() + '.bak', damaged, { flag: 'wx', mode: 0o600 });
      const id = crypto.randomUUID();
      writeSettingsFile(file, [{ id, action, detail, at: new Date().toISOString() }, ...rows].slice(0, 500), { io });
      return id;
    },
  };
}
module.exports = { historyFileStore };
