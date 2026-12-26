'use strict';
// Keep the original IPC sender/argument guard authoritative. The extra interlock tracks only
// active machine mutations and an explicit application update; no change may begin as we quit.
function createUpdateInterlock({ dispatch, mutationNames }) {
  const changes = new Set(mutationNames);
  const active = new Set();
  let applying = false;
  async function handle(name, channel, event, args, trusted) {
    const mutation = changes.has(name), installing = name === 'update:install';
    if (!trusted(event)) return dispatch(channel, event, args, trusted);
    if ((mutation && applying) || (installing && (applying || active.size))) return { ok: false, error: 'busy' };
    const request = mutation ? Symbol(name) : null;
    if (request) active.add(request);
    if (installing) applying = true;
    let result;
    try { result = await dispatch(channel, event, args, trusted); return result; }
    finally {
      if (request) active.delete(request);
      // A successful apply schedules quit; hold the lock until process exit.
      if (installing && result !== true) applying = false;
    }
  }
  return { handle, canApply: () => active.size === 0 };
}
module.exports = { createUpdateInterlock };
