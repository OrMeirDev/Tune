'use strict';
// Velopack's waitExitThenApplyUpdate may kill an app that has not quit after its deadline.
// Start it only after Electron has closed all windows and reached final will-quit, not when
// app.quit() was merely requested. A canceled/blocked quit leaves the update ready to retry.
function createQuitCoordinator(app, { timeoutMs = 15000 } = {}) {
  return apply => new Promise(resolve => {
    let done = false, timer;
    const finish = ok => {
      if (done) return;
      done = true; clearTimeout(timer); app.removeListener('will-quit', finalQuit); resolve(ok);
    };
    function finalQuit(event) {
      if (event.defaultPrevented) return finish(false);
      // All windows have closed. Hold this terminal quit event so the approved updater is
      // scheduled once, then explicitly exit; no later beforeunload listener can veto it.
      event.preventDefault();
      try { apply(); finish(true); app.exit(0); }
      catch { finish(false); app.exit(1); }
    }
    app.once('will-quit', finalQuit);
    timer = setTimeout(() => finish(false), timeoutMs);
    try { app.quit(); } catch { finish(false); }
  });
}
module.exports = { createQuitCoordinator };
