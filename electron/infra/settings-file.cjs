// Local JSON settings are replaced atomically. A failed write/rename leaves the
// previous file intact; an exclusive temporary file is removed only if we opened it.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function writeSettingsFile(file, value, { io = fs, nonce = randomUUID } = {}) {
  io.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + nonce() + '.tmp';
  let created = false;
  try {
    const fd = io.openSync(tmp, 'wx');
    created = true;
    try { io.writeFileSync(fd, JSON.stringify(value, null, 2), 'utf8'); }
    finally { io.closeSync(fd); }
    io.renameSync(tmp, file);
    created = false;
  } finally {
    if (created) { try { io.rmSync(tmp, { force: true }); } catch { /* preserve original error */ } }
  }
}

module.exports = { writeSettingsFile };
